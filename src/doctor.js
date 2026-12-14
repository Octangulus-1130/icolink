/**
 * 运行时体检（`icolink doctor`）。
 *
 * 与 `scripts/doctor.mjs` 分工不同：那个查「安装目录是不是当前源码」，
 * 这个查「这台机器现在能不能正常用」——数据目录、配置、运行记录、Harness、
 * 审计、备份、磁盘与触发器常驻限制。
 *
 * 只读：除了写一个探针文件再删掉，不改任何数据。失败项返回 fail 并以非零
 * 退出码结束；提醒项只是提醒，不阻断。
 */

import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { RECOVERY_STATES, inspectTransaction } from './transaction.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_NODE = [20, 11, 0];
const MIN_FREE_BYTES = 1024 * 1024 * 1024;

function check(id, level, title, detail = '', hint = '') {
  return { id, level, title, detail, hint };
}

function ver(value) {
  return String(value)
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
}

function nodeTooOld(current = process.versions.node) {
  const now = ver(current);
  for (let index = 0; index < MIN_NODE.length; index += 1) {
    if (now[index] > MIN_NODE[index]) return false;
    if (now[index] < MIN_NODE[index]) return true;
  }
  return false;
}

async function readJson(file) {
  try {
    return { ok: true, value: JSON.parse(await fs.readFile(file, 'utf8')) };
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, value: null };
    return { ok: false, error: error?.message || String(error) };
  }
}

function countOf(value, key) {
  if (!value) return 0;
  if (Array.isArray(value)) return value.length;
  if (Array.isArray(value[key])) return value[key].length;
  return 0;
}

async function newestBackup(root) {
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }
  let best = null;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    const manifest = await readJson(path.join(dir, 'manifest.json'));
    const at = Date.parse(manifest.value?.createdAt || '');
    if (!Number.isFinite(at)) continue;
    if (!best || at > best.at) best = { dir, at, files: manifest.value?.totals?.files || 0 };
  }
  return best;
}

function checkNode() {
  return nodeTooOld()
    ? check(
        'node',
        'fail',
        `Node ${process.versions.node} 太旧`,
        `需要 ≥ ${MIN_NODE.join('.')}`,
        '升级 Node 后重新安装依赖。',
      )
    : check('node', 'ok', `Node ${process.versions.node}`, `要求 ≥ ${MIN_NODE.join('.')}`);
}

async function checkDataDir(dataDir) {
  let writable = false;
  try {
    const probe = path.join(dataDir, `.doctor-probe-${process.pid}-${Date.now()}`);
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(probe, 'ok', { mode: 0o600 });
    await fs.unlink(probe);
    writable = true;
  } catch {
    writable = false;
  }
  return writable
    ? check('data', 'ok', '数据目录可写', dataDir)
    : check(
        'data',
        'fail',
        '数据目录不可写',
        dataDir,
        '检查目录权限，或设置 ICOLINK_HOME 指向一个可写目录。',
      );
}

async function checkJsonFiles(dataDir) {
  const checks = [];
  const config = await readJson(path.join(dataDir, 'config.json'));
  checks.push(
    !config.ok
      ? check('config', 'fail', 'config.json 无法解析', config.error, '从备份恢复，或先移走再重启。')
      : config.value
        ? check('config', 'ok', '配置可读', `Harness 覆盖 ${countOf(config.value, 'harnesses')} 条`)
        : check('config', 'warn', '配置尚未生成', '首次启动后会创建'),
  );

  const sessions = await readJson(path.join(dataDir, 'sessions.json'));
  checks.push(
    !sessions.ok
      ? check(
          'sessions',
          'fail',
          'sessions.json 无法解析',
          sessions.error,
          '从备份恢复；不要手工编辑这个文件。',
        )
      : check('sessions', 'ok', '运行记录可读', `共 ${countOf(sessions.value, 'runs')} 条`),
  );

  for (const [file, label] of [
    ['workflows.json', '工作流'],
    ['triggers.json', '触发器'],
    ['projects.json', '项目'],
  ]) {
    const data = await readJson(path.join(dataDir, file));
    checks.push(
      !data.ok
        ? check(file, 'fail', `${file} 无法解析`, data.error, '从备份恢复；不要手工编辑这个文件。')
        : check(file, 'ok', `${label}可读`, `共 ${countOf(data.value, 'items')} 条`),
    );
  }
  return checks;
}

function checkHarnesses(harnesses) {
  const detected = (Array.isArray(harnesses) ? harnesses : []).filter((item) => item?.detected);
  return detected.length
    ? check(
        'harnesses',
        'ok',
        `检测到 ${detected.length} 个 Harness`,
        detected.map((item) => item.name || item.id).join('、'),
      )
    : check(
        'harnesses',
        'warn',
        '没有检测到已安装的 Harness',
        '应用能启动，但还不能执行任务',
        '先安装至少一个 CLI，或在设置里配置启动命令后点「重新检测」。',
      );
}

function checkAudit(audit) {
  return audit.writable === false
    ? check(
        'audit',
        'fail',
        '审计不可写',
        audit.lastError || '未知原因',
        '检查数据目录权限与磁盘空间；审计写不进去时运行记录仍会继续。',
      )
    : check('audit', 'ok', '审计可写', audit.lastError ? `最近一次错误：${audit.lastError}` : '');
}

async function checkBackup(backupRoot, now) {
  const backup = await newestBackup(backupRoot);
  if (!backup) {
    return check('backup', 'warn', '还没有备份', backupRoot, '运行 `icolink backup` 生成第一份。');
  }
  const days = Math.floor((now - backup.at) / DAY_MS);
  return days > 14
    ? check(
        'backup',
        'warn',
        `最近备份在 ${days} 天前`,
        `${backup.files} 个文件 · ${backup.dir}`,
        '建议每周备份一次；备份含凭据，放在仓库之外。',
      )
    : check('backup', 'ok', '最近备份', `${days === 0 ? '今天' : `${days} 天前`} · ${backup.files} 个文件`);
}

async function checkTriggers(dataDir) {
  const triggers = await readJson(path.join(dataDir, 'triggers.json'));
  const items = Array.isArray(triggers.value)
    ? triggers.value
    : Array.isArray(triggers.value?.items)
      ? triggers.value.items
      : [];
  const enabled = items.filter((item) => item && item.enabled !== false).length;
  if (!enabled) return null;
  return check(
    'triggers',
    'warn',
    `${enabled} 个触发器已启用`,
    '只在应用运行时生效',
    '关闭应用后定时与文件监听都会停；需要常驻请保持应用运行。',
  );
}

async function checkDisk(dataDir, statfs) {
  try {
    const info = await statfs(dataDir);
    const free = Number(info.bavail) * Number(info.bsize);
    if (free < MIN_FREE_BYTES) {
      return check(
        'disk',
        'warn',
        '磁盘余量偏低',
        `${(free / 1024 / 1024 / 1024).toFixed(1)} GB 可用`,
        '清理旧运行或备份；磁盘写满会让审计与运行记录失败。',
      );
    }
    return check('disk', 'ok', '磁盘余量', `${(free / 1024 / 1024 / 1024).toFixed(1)} GB 可用`);
  } catch {
    return check('disk', 'warn', '无法读取磁盘余量', '');
  }
}

/**
 * @param {{
 *   dataDir: string,
 *   version?: string,
 *   harnesses?: Array<{id: string, name?: string, detected?: boolean, version?: string}>,
 *   audit?: {writable?: boolean, lastError?: string} | null,
 *   backupRoot?: string,
 *   now?: number,
 *   statfs?: Function,
 *   loadError?: string,
 * }} options
 */
/**
 * 上次恢复/构建有没有留下没走完的目录替换事务。
 *
 * 三种情况要分开报：日志损坏（无法识别，必须人工看）、现场还在（会自动收尾，
 * 但目标目录没了就是 fail）、有待清理项（旧目录删不掉，不影响数据可用）。
 */
function checkTransaction(dataDir) {
  const seen = inspectTransaction(dataDir);
  if (seen.state === RECOVERY_STATES.NONE) return check('transaction', 'ok', '没有未完成的目录替换');
  if (seen.state === RECOVERY_STATES.INVALID) {
    return check(
      'transaction',
      'fail',
      '事务日志损坏或与目标不匹配',
      `${seen.file}：${seen.problems.join('；')}`,
      '不要删日志，按 docs/operations.md「事务恢复」确认正式目录与旧目录后手工处理。',
    );
  }
  const journal = seen.journal;
  const targetGone = !existsSync(journal.target);
  const pending = Array.isArray(journal.pendingCleanup) ? journal.pendingCleanup : [];
  return check(
    'transaction',
    targetGone ? 'fail' : 'warn',
    `上次目录替换没有收尾（${journal.state}）`,
    [`目标 ${journal.target}`, `旧目录 ${journal.old}`, pending.length ? `待清理 ${pending.join('、')}` : '']
      .filter(Boolean)
      .join(' · '),
    '再运行一次恢复（或重新构建/更新）会按日志自动收尾；步骤见 docs/operations.md「事务恢复」。',
  );
}

export async function collectDoctor({
  dataDir,
  version = '',
  harnesses = [],
  audit = null,
  backupRoot = path.join(path.dirname(path.resolve(dataDir)), 'icolink-backups'),
  now = Date.now(),
  statfs = fs.statfs,
  loadError = '',
}) {
  const checks = [
    checkNode(),
    await checkDataDir(dataDir),
    ...(await checkJsonFiles(dataDir)),
    ...(loadError
      ? [check('core', 'fail', '核心配置加载失败', loadError, '先修配置文件，再运行命令。')]
      : []),
    checkHarnesses(harnesses),
    ...(audit ? [checkAudit(audit)] : []),
    await checkBackup(backupRoot, now),
    checkTransaction(dataDir),
    await checkTriggers(dataDir),
    await checkDisk(dataDir, statfs),
  ].filter(Boolean);

  const failures = checks.filter((item) => item.level === 'fail').length;
  const warnings = checks.filter((item) => item.level === 'warn').length;
  return {
    ok: failures === 0,
    version,
    dataDir,
    generatedAt: new Date(now).toISOString(),
    failures,
    warnings,
    checks,
  };
}
