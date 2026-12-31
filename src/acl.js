import { execFile, execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';

/**
 * Windows 上的目录权限收紧。
 *
 * 为什么单独一个模块：Windows 的权限模型是 DACL，不是 POSIX mode。`chmod`
 * 在 NTFS 上只能改「只读」这一个属性位，拿它当收紧手段等于什么都没做——
 * 所以这里不碰 chmod，也不再假装 `0o700` 在 Windows 上有什么含义。
 *
 * 做法是把 DACL 固定下来：
 *   1. `/inheritance:d` 断开继承，并把现有的继承项**复制成显式项**。只改
 *      「从哪来」，不改「谁能访问」，所以不会把自己锁在门外。
 *   2. 去掉 Everyone / Authenticated Users / Users 这些宽主体。正常用户目录
 *      本来就没有它们，这一步在多数机器上是空操作，只在用户把数据目录挪到
 *      共享盘、或父目录被放宽时才会真正起作用。
 *
 * 失败只记原因、不抛：ACL 是纵深防御，不是业务前置条件，不能让黑板或配置
 * 因为一次 icacls 调用失败就起不来。但失败必须能被看见（返回 reason）。
 */

export const ACL_SUPPORTED = process.platform === 'win32';

/** 允许「本机所有用户」读取的主体，出现在敏感目录上都算不合规。 */
const BROAD_PRINCIPALS = new Map([
  ['S-1-1-0', 'Everyone'],
  ['WD', 'Everyone'],
  ['S-1-5-11', 'Authenticated Users'],
  ['AU', 'Authenticated Users'],
  ['S-1-5-32-545', 'Users'],
  ['BU', 'Users'],
  ['S-1-5-7', 'Anonymous Logon'],
  ['AN', 'Anonymous Logon'],
  ['S-1-5-4', 'Interactive Users'],
  ['IU', 'Interactive Users'],
  ['S-1-15-2-1', 'All Application Packages'],
]);

/** 需要从 DACL 里清掉的宽主体，用 SID 而不是名字：与系统语言无关。 */
const BROAD_SIDS = ['*S-1-1-0', '*S-1-5-11', '*S-1-5-32-545'];

const pinned = new Set();
/** G4.3：记录最近一次目录权限收紧的结果（成功/失败原因），便于诊断与如实说明降级，不阻断写入。 */
const pinResults = new Map();
let lastFailure = '';

function rememberPin(key, result) {
  if (!key) return result;
  pinResults.set(key, { ...result, at: new Date().toISOString() });
  if (result?.ok === false) lastFailure = `${key}: ${result.reason || '未知原因'}`;
  return result;
}

export function aclPinStatus(dir) {
  if (typeof dir !== 'string' || !dir) return { ok: null, reason: '' };
  const key = path.resolve(dir).toLowerCase();
  const hit = pinResults.get(key);
  if (hit) return hit;
  for (const [stored, value] of pinResults) {
    if (stored.endsWith(`\\${key}`) || stored.endsWith(`/${key}`)) return value;
  }
  return { ok: null, reason: '' };
}

export function lastAclPinFailure() {
  return lastFailure;
}

/**
 * 读 ACL 的超时。
 *
 * 15 秒对 `icacls` 够用，对**起一个 PowerShell 再 Get-Acl** 不够：CI 的 Windows
 * runner 在负载高时实测超过 15 秒，于是回读为空 → 备份按「无法证明安全」失败
 * （run #223 上真实发生过）。读 ACL 是安全前置条件，宁可多等一会儿，也不要因为
 * 一次慢调用把备份判死。
 */
const ACL_READ_TIMEOUT_MS = 60_000;

function run(command, args, timeout = 15_000) {
  return execFileSync(command, args, {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout,
  });
}

function firstLine(text) {
  return (
    String(text || '')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)[0] || '未知原因'
  );
}

/**
 * 读一个路径的 DACL（SDDL 形式）。
 *
 * 只用于诊断与测试：运行时判断「要不要收紧」不靠解析文本（icacls 的输出随
 * 系统语言变化），而是直接做幂等的固定动作。SDDL 里的主体是 SID 或标准
 * 别名（SY/BA/BU…），不受语言影响，可以稳定断言。
 */
export function readAclSddl(target) {
  if (!ACL_SUPPORTED) return '';
  // 慢机器上第一次可能超时/被拦：读不到就再试一次。两次都空才算「无法证明」。
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const text = readAclSddlOnce(target);
    if (text) return text;
  }
  return '';
}

function readAclSddlOnce(target) {
  const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
  // 显式钉住输出编码。SDDL 是纯 ASCII，但 PowerShell 的 stdout 编码随环境走：
  // CI 上曾出现按 UTF-16 落出来的情况，Node 按 utf8 解码后每个字符都夹一个
  // \0，于是 `split(';')[5]` 永远不等于 `S-1-1-0`，宽主体解析结果成了空数组
  // ——看起来像「ACL 没生效」，其实只是读串了。
  const script = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; (Get-Acl -LiteralPath ${quote(target)}).Sddl`;
  try {
    // 再把非可打印 ASCII 全部滤掉：SDDL 的定义域里没有它们，换行、BOM、
    // 遗留的 \0 一律是传输噪声，留着只会让解析在下游莫名其妙地失败。
    return String(
      run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], ACL_READ_TIMEOUT_MS),
    )
      .replace(/[^\x20-\x7e]/g, '')
      .trim();
  } catch {
    return '';
  }
}

/**
 * 一次读多个路径的 DACL（SDDL）。返回与入参等长的数组，读不到的项是空串。
 *
 * 为什么要批量：`Get-Acl` 每次都要起一个 PowerShell，实测单次 1.5 秒上下。
 * 备份收尾要同时证明「目录被钉住」和「子文件继承了它」，逐个读会把一次备份
 * 拖成十几秒；打包成一次调用后，开销与文件数量无关。
 *
 * 输出用 `<序号>\t<SDDL>` 逐行给出：路径本身可能含奇怪字符，不能拿它当分隔符；
 * 某个路径读失败时只让那一行 SDDL 为空，不影响其它行。
 */
export function readAclSddlMany(targets) {
  const list = [...targets];
  if (!ACL_SUPPORTED || !list.length) return list.map(() => '');
  // 全都没读到时重试一次：那通常意味着这一次 PowerShell 调用本身出了问题
  // （超时、被安全软件拦），而不是这些路径真的都没有 ACL。
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const out = readAclSddlManyOnce(list);
    if (out.some(Boolean)) return out;
  }
  return list.map(() => '');
}

function readAclSddlManyOnce(list) {
  const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
  const script = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
    '$i = 0;',
    `foreach ($p in @(${list.map(quote).join(',')})) {`,
    "  try { $s = (Get-Acl -LiteralPath $p).Sddl } catch { $s = '' }",
    '  Write-Output ($i.ToString() + [char]9 + $s);',
    '  $i++',
    '}',
  ].join(' ');
  let text = '';
  try {
    // 保留制表符与换行，其余控制字符（含 BOM、遗留 \0）一律滤掉。
    text = String(
      run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], ACL_READ_TIMEOUT_MS),
    ).replace(/[^\x09\x20-\x7e\r\n]/g, '');
  } catch {
    return list.map(() => '');
  }
  const out = list.map(() => '');
  for (const line of text.split(/\r?\n/)) {
    const match = /^(\d+)\t(.*)$/.exec(line.trim());
    if (!match) continue;
    const index = Number(match[1]);
    if (Number.isInteger(index) && index >= 0 && index < out.length) out[index] = match[2].trim();
  }
  return out;
}

/**
 * SDDL 里是否存在「允许 Everyone / Authenticated Users / Users」的 ACE。
 * 返回命中的主体名（去重），空数组表示这部分合规。
 */
export function broadAclEntries(sddl) {
  const hits = new Set();
  for (const ace of String(sddl || '').match(/\([^)]*\)/g) || []) {
    const fields = ace.slice(1, -1).split(';');
    // 只看 allow（A）；deny（D）留着反而是好事。
    if (fields[0] !== 'A') continue;
    const who = fields[5];
    const label = BROAD_PRINCIPALS.get(who);
    if (label) hits.add(label);
  }
  return [...hits];
}

/**
 * 把目录的 DACL 固定下来（幂等，同一路径每个进程只做一次）。
 *
 * `force` 只给测试用：同一次进程里改完 ACL 后需要重新验算时，缓存会挡住。
 */
export function pinWindowsAcl(dir, { force = false } = {}) {
  if (!ACL_SUPPORTED) return { ok: true, reason: 'not-windows' };
  let real;
  try {
    real = realpathSync.native(dir);
  } catch {
    return { ok: false, reason: '目录不存在，无法设置 ACL' };
  }
  const key = real.toLowerCase();
  if (!force && pinned.has(key)) return { ok: true, reason: 'cached' };
  try {
    run('icacls', [real, '/inheritance:d']);
    // 宽主体不存在时 icacls 也算成功；真出错（路径没了、权限不够）会抛。
    run('icacls', [real, '/remove:g', ...BROAD_SIDS, '/Q']);
  } catch (error) {
    return rememberPin(real.toLowerCase(), {
      ok: false,
      reason: firstLine(error?.stderr || error?.message),
    });
  }
  pinned.add(key);
  return rememberPin(real.toLowerCase(), { ok: true, reason: 'pinned' });
}

/** 测试之间清掉缓存，避免「同路径第二次调用直接 cached」掩盖真实行为。 */
export function resetAclCacheForTest() {
  pinned.clear();
  pinResults.clear();
  lastFailure = '';
}

/* ── 异步收紧（写入热路径用这一个） ───────────────────────────────
 *
 * 同步 spawn icacls 会卡住事件循环：正常机器上约几十毫秒，但目录很大、
 * 被安全软件扫描、或进程被沙箱拦截时，一次调用可能十几秒才返回。把
 * 它放进 atomicWriteJson 等于每次落盘都赌一次。这里改成排队后台执行，
 * 写文件不等它；同一目录仍只做一次。
 */

const pendingPins = new Map();

function execAcl(command, args) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        windowsHide: true,
        timeout: 15_000,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        resolve({ error, stdout, stderr });
      },
    );
  });
}

async function pinRealDir(real) {
  const inheritance = await execAcl('icacls', [real, '/inheritance:d']);
  if (inheritance.error) {
    return rememberPin(real.toLowerCase(), {
      ok: false,
      reason: firstLine(inheritance.error.stderr || inheritance.error.message),
    });
  }
  const removal = await execAcl('icacls', [real, '/remove:g', ...BROAD_SIDS, '/Q']);
  if (removal.error) {
    return rememberPin(real.toLowerCase(), {
      ok: false,
      reason: firstLine(removal.error.stderr || removal.error.message),
    });
  }
  pinned.add(real.toLowerCase());
  return rememberPin(real.toLowerCase(), { ok: true, reason: 'pinned' });
}

/**
 * 后台固定目录 DACL。返回的 Promise 只给测试和显式调用方等待，
 * 业务写入路径不 await —— 权限收紧失败也不该阻断写入。
 */
export function scheduleAclPin(dir) {
  if (!ACL_SUPPORTED) return Promise.resolve({ ok: true, reason: 'not-windows' });
  let real;
  try {
    real = realpathSync.native(dir);
  } catch {
    return Promise.resolve({ ok: false, reason: '目录不存在，无法设置 ACL' });
  }
  const key = real.toLowerCase();
  if (pinned.has(key)) return Promise.resolve({ ok: true, reason: 'cached' });
  if (pendingPins.has(key)) return pendingPins.get(key);
  const task = pinRealDir(real).finally(() => {
    pendingPins.delete(key);
  });
  pendingPins.set(key, task);
  return task;
}

/** 测试用：等当前排队中的后台收紧全部结束。 */
export function waitForAclPins() {
  return Promise.all([...pendingPins.values()]);
}
