/* eslint-disable max-lines -- 环境体检项集中一处，便于逐项核对与中英文案同步 */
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

import { constants as fsConstants, existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { RECOVERY_STATES, inspectTransaction } from './transaction.js';
import { compatibilityStatus } from './compatibility.js';
import { baselineSummary } from './safety-baseline.js';
import { ocrProbeSummary } from './ocr.js';
import { redactBoundedText } from './redact-value.js';
import { redact } from './util.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_NODE = [20, 11, 0];
const MIN_FREE_BYTES = 1024 * 1024 * 1024;

function check(id, level, title, detail = '', hint = '', extra = {}) {
  return { id, level, title, detail, hint, ...extra };
}

function safeText(value, max = 300) {
  return redact(typeof value === 'string' ? value : String(value ?? ''))
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .slice(0, max);
}

function detectedHarnesses(harnesses) {
  return (Array.isArray(harnesses) ? harnesses : []).filter((item) => item && item.detected);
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
        {
          en: {
            title: `Node ${process.versions.node} is too old`,
            detail: `requires ≥ ${MIN_NODE.join('.')}`,
            hint: 'Upgrade Node and reinstall dependencies.',
          },
        },
      )
    : check('node', 'ok', `Node ${process.versions.node}`, `要求 ≥ ${MIN_NODE.join('.')}`, '', {
        en: {
          title: `Node ${process.versions.node}`,
          detail: `requires ≥ ${MIN_NODE.join('.')}`,
          hint: '',
        },
      });
}

async function checkDataDir(dataDir, writeProbe = true) {
  let writable = false;
  try {
    if (writeProbe) {
      const probe = path.join(
        dataDir,
        `.doctor-probe-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      );
      await fs.mkdir(dataDir, { recursive: true });
      await fs.writeFile(probe, 'ok', { mode: 0o600 });
      await fs.unlink(probe);
    } else {
      // GUI 的 GET /api/doctor 声明只读：不发写探针，只检查目录存在且可写。
      const info = await fs.stat(dataDir);
      if (!info.isDirectory()) throw new Error('not a directory');
      await fs.access(dataDir, fsConstants.W_OK);
    }
    writable = true;
  } catch {
    writable = false;
  }
  return writable
    ? check('data', 'ok', '数据目录可写', dataDir, '', {
        en: { title: 'Data directory is writable', detail: dataDir, hint: '' },
      })
    : check(
        'data',
        'fail',
        '数据目录不可写',
        dataDir,
        '检查目录权限，或设置 ICOLINK_HOME 指向一个可写目录。',
        {
          en: {
            title: 'Data directory is not writable',
            detail: dataDir,
            hint: 'Check directory permissions, or point ICOLINK_HOME to a writable directory.',
          },
        },
      );
}

async function checkJsonFiles(dataDir) {
  const checks = [];
  const config = await readJson(path.join(dataDir, 'config.json'));
  const en = {
    title: 'config.json cannot be parsed',
    detail: config.error,
    hint: 'Restore from backup, or move it aside and restart.',
  };
  checks.push(
    !config.ok
      ? check('config', 'fail', 'config.json 无法解析', config.error, '从备份恢复，或先移走再重启。', { en })
      : config.value
        ? check('config', 'ok', '配置可读', `Harness 覆盖 ${countOf(config.value, 'harnesses')} 条`, '', {
            en: {
              title: 'Configuration is readable',
              detail: `Harness overrides: ${countOf(config.value, 'harnesses')}`,
              hint: '',
            },
          })
        : check('config', 'warn', '配置尚未生成', '首次启动后会创建', '', {
            en: { title: 'Configuration not created yet', detail: 'Created on first launch', hint: '' },
          }),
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
          {
            en: {
              title: 'sessions.json cannot be parsed',
              detail: sessions.error,
              hint: 'Restore from backup; do not edit this file by hand.',
            },
          },
        )
      : check('sessions', 'ok', '运行记录可读', `共 ${countOf(sessions.value, 'runs')} 条`, '', {
          en: {
            title: 'Run history is readable',
            detail: `${countOf(sessions.value, 'runs')} record(s)`,
            hint: '',
          },
        }),
  );

  for (const [file, label] of [
    ['workflows.json', '工作流'],
    ['triggers.json', '触发器'],
    ['projects.json', '项目'],
  ]) {
    const enLabels = {
      'workflows.json': 'workflows',
      'triggers.json': 'triggers',
      'projects.json': 'projects',
    };
    const data = await readJson(path.join(dataDir, file));
    checks.push(
      !data.ok
        ? check(file, 'fail', `${file} 无法解析`, data.error, '从备份恢复；不要手工编辑这个文件。', {
            en: {
              title: `${file} cannot be parsed`,
              detail: data.error,
              hint: 'Restore from backup; do not edit this file by hand.',
            },
          })
        : check(file, 'ok', `${label}可读`, `共 ${countOf(data.value, 'items')} 条`, '', {
            en: {
              title: `${enLabels[file]} readable`,
              detail: `${countOf(data.value, 'items')} item(s)`,
              hint: '',
            },
          }),
    );
  }
  return checks;
}

function checkHarnesses(harnesses) {
  const all = (Array.isArray(harnesses) ? harnesses : []).filter((item) => item && item.id);
  const detected = all.filter((item) => item?.detected);
  const missing = all.filter((item) => !item?.detected);
  const items = missing.slice(0, 12).map((item) => ({
    harnessId: safeText(item.id, 40),
    name: safeText(item.name || item.id, 80),
    level: 'warn',
    detail: `${safeText(item.name || item.id, 80)}: 未检测到安装`,
    detailEn: `${safeText(item.name || item.id, 80)}: installation not detected`,
    actions: [
      { type: 'open-install-dir', harnessId: safeText(item.id, 40), label: '重选安装目录' },
      { type: 'open-harness', harnessId: safeText(item.id, 40), label: '打开 Harness 详情' },
    ],
  }));
  const actions = [
    { type: 'open-settings', label: '打开设置' },
    ...(missing.length
      ? [{ type: 'open-install-dir', harnessId: safeText(missing[0].id, 40), label: '重选安装目录' }]
      : []),
  ];
  return detected.length
    ? check(
        'harnesses',
        'ok',
        `检测到 ${detected.length} 个 Harness`,
        detected.map((item) => item.name || item.id).join('、'),
        '点「重新检测」刷新；未检测到的 Harness 可在详情里重选安装目录。',
        {
          items: items.length ? items : undefined,
          actions,
          en: {
            title: `${detected.length} harness(es) detected`,
            detail: detected.map((item) => item.name || item.id).join(', '),
            hint: 'Click Check again to refresh; choose an installation directory in harness details for undetected ones.',
          },
        },
      )
    : check(
        'harnesses',
        'warn',
        '没有检测到已安装的 Harness',
        '应用能启动，但还不能执行任务',
        '先安装至少一个 CLI，或在设置里配置启动命令后点「重新检测」；也可在 Harness 详情重选安装目录。',
        {
          items: items.length ? items : undefined,
          actions,
          en: {
            title: 'No installed harness detected',
            detail: 'The app starts, but cannot run tasks yet',
            hint: 'Install at least one CLI, or configure a command in settings and click Check again; you can also choose an installation directory in harness details.',
          },
        },
      );
}

/**
 * P2-1：每个已检测 Harness 的凭据来源 / 登录状态摘要。
 * 只读本地探测结果（authStatus/authSource/authMode），不读取也不打印任何秘密，
 * 不发起真实模型调用；ready 只代表发现了来源，不代表登录仍有效或模型可调用。
 */
function checkHarnessAuth(harnesses) {
  const detected = detectedHarnesses(harnesses);
  const items = detected.map((item) => {
    const status = safeText(item.authStatus || 'none', 20);
    const source = safeText(item.authSource || '', 20);
    const mode = safeText(item.authMode || '', 20);
    const ok = status === 'ready';
    const actions = [
      { type: 'open-harness', harnessId: safeText(item.id, 40), label: '打开 Harness 详情' },
      ...(mode === 'login' || item.loginAvailable
        ? [{ type: 'open-login', harnessId: safeText(item.id, 40), label: '打开登录终端' }]
        : []),
      { type: 'self-check', harnessId: safeText(item.id, 40), label: '运行能力自检（会真实调用模型）' },
    ];
    return {
      harnessId: safeText(item.id, 40),
      name: safeText(item.name || item.id, 80),
      level: ok ? 'ok' : 'warn',
      authStatus: status,
      authSource: source,
      authMode: mode,
      detail: `${safeText(item.name || item.id, 80)}: ${status}${source ? ` (${source})` : ''}${
        mode ? ` [${mode}]` : ''
      }`,
      detailEn: `${safeText(item.name || item.id, 80)}: ${status}${source ? ` (${source})` : ''}${
        mode ? ` [${mode}]` : ''
      }`,
      actions,
    };
  });
  if (!items.length) {
    return check(
      'harness-auth',
      'ok',
      '凭据与登录状态',
      '没有已检测的 Harness',
      '先安装至少一个 CLI 并点「重新检测」。',
      {
        items: [],
        en: {
          title: 'Credentials and login status',
          detail: 'No detected harness',
          hint: 'Install at least one CLI and click Check again.',
        },
      },
    );
  }
  const notReady = items.filter((item) => item.level !== 'ok');
  return check(
    'harness-auth',
    notReady.length ? 'warn' : 'ok',
    notReady.length
      ? `${notReady.length} 个 Harness 未检测到可用凭据/登录记录`
      : `${items.length} 个 Harness 均已发现凭据或登录来源`,
    items.map((item) => item.detail).join('；'),
    'ready 只表示找到了配置或登录记录，不代表登录仍有效或模型可调用；请打开 Harness 详情补配置或打开登录终端，完成后重新检测。',
    {
      items,
      en: {
        title: notReady.length
          ? `${notReady.length} harness(es) have no usable credential/login source detected`
          : `${items.length} harness(es) have a credential or login source`,
        detail: items.map((item) => item.detailEn).join('; '),
        hint: 'ready only means a config or login record was found; it does not prove the login is still valid or the model is callable. Open harness details or the login terminal, then check again.',
      },
    },
  );
}

function compatOf(item) {
  const given = item?.compatibility;
  if (given && typeof given === 'object' && typeof given.code === 'string') return given;
  return compatibilityStatus({
    version: item?.version || '',
    profile: item?.profile || item?.capabilitySummary || null,
  });
}

function compatText(item, code, en = false) {
  const name = safeText(item.name || item.id, 80);
  const current = safeText(item.version || code.currentVersion || (en ? 'unknown' : '未知版本'), 60);
  const profileVersion = safeText(code.profileVersion || '', 60);
  if (code.code === 'changed' || code.stale === true) {
    return en
      ? `${name}: version ${current} differs from capability profile ${profileVersion || 'old record'}`
      : `${name}: 版本 ${current} 与能力画像 ${profileVersion || '旧记录'} 不一致`;
  }
  if (code.code === 'verified')
    return en ? `${name}: version ${current} verified` : `${name}: 版本 ${current} 已验证`;
  if (code.code === 'local') {
    return en
      ? `${name}: local version ${current} (runtime self-check not run)`
      : `${name}: 本地版本 ${current}（未做运行时自检）`;
  }
  return en ? `${name}: unknown version` : `${name}: 未知版本`;
}

/** P2-1：版本兼容状态（复用 P1-5 compatibilityStatus 的口径，不编造已验证表）。 */
function checkHarnessCompat(harnesses) {
  const detected = detectedHarnesses(harnesses);
  const items = detected.map((item) => {
    const compat = compatOf(item);
    const level = compat.code === 'changed' || compat.stale === true ? 'warn' : 'ok';
    return {
      harnessId: safeText(item.id, 40),
      name: safeText(item.name || item.id, 80),
      level,
      code: safeText(compat.code, 20),
      detail: compatText(item, compat),
      detailEn: compatText(item, compat, true),
      actions: [
        { type: 'open-harness', harnessId: safeText(item.id, 40), label: '打开 Harness 详情' },
        { type: 'self-check', harnessId: safeText(item.id, 40), label: '运行能力自检（会真实调用模型）' },
      ],
    };
  });
  if (!items.length) {
    return check('harness-compat', 'ok', '版本兼容', '没有已检测的 Harness', '', {
      items: [],
      en: { title: 'Version compatibility', detail: 'No detected harness', hint: '' },
    });
  }
  const changed = items.filter((item) => item.level !== 'ok');
  return check(
    'harness-compat',
    changed.length ? 'warn' : 'ok',
    changed.length ? `${changed.length} 个 Harness 的 CLI 版本与能力画像不一致` : 'Harness 版本兼容状态',
    items.map((item) => item.detail).join('；'),
    '检测到 CLI 版本变化或未做运行时自检时，到 Harness 详情重新检测或运行能力自检（会真实调用一次模型）；未验证版本解析器可能变化，建议先自检。',
    {
      items,
      en: {
        title: changed.length
          ? `${changed.length} harness(es) have a CLI version different from their capability profile`
          : 'Harness version compatibility',
        detail: items.map((item) => item.detailEn).join('; '),
        hint: 'When the CLI version changed or runtime self-check has not run, re-detect or run the capability self-check in harness details (makes one real model call); parser behavior may change in unverified versions.',
      },
    },
  );
}

/** P2-1：模型可用性信息——只报本地配置与既有自检结论，不自动调用模型。 */
function checkHarnessModels(harnesses) {
  const detected = detectedHarnesses(harnesses);
  const items = detected.map((item) => {
    const runtime = item?.capabilitySummary?.runtime || item?.runtime || null;
    const runtimeStatus = safeText(runtime?.status || '', 20);
    const modelZh = safeText(item.model || '由 Harness 决定', 80);
    const modelEn = safeText(item.model || 'decided by the harness', 80);
    const verified = runtimeStatus === 'verified';
    const runtimeZh = verified ? '已通过' : runtimeStatus ? runtimeStatus : '未做';
    const runtimeEn = verified ? 'passed' : runtimeStatus ? runtimeStatus : 'not run';
    return {
      harnessId: safeText(item.id, 40),
      name: safeText(item.name || item.id, 80),
      level: verified ? 'ok' : 'warn',
      detail: `${safeText(item.name || item.id, 80)}: 模型 ${modelZh} · 运行时自检 ${runtimeZh}`,
      detailEn: `${safeText(item.name || item.id, 80)}: model ${modelEn} · runtime self-check ${runtimeEn}`,
      actions: [
        { type: 'self-check', harnessId: safeText(item.id, 40), label: '运行能力自检（会真实调用模型）' },
        { type: 'open-harness', harnessId: safeText(item.id, 40), label: '打开 Harness 详情' },
      ],
    };
  });
  if (!items.length) {
    return check('harness-models', 'ok', '模型可用性', '没有已检测的 Harness', '', {
      items: [],
      en: { title: 'Model availability', detail: 'No detected harness', hint: '' },
    });
  }
  const verified = items.filter((item) => item.level === 'ok').length;
  return check(
    'harness-models',
    verified === items.length ? 'ok' : 'warn',
    verified === items.length ? '模型可用性（均已有运行时自检记录）' : '模型可用性',
    items.map((item) => item.detail).join('；'),
    '这里只检查本地配置与既有自检记录；实际模型可调用性需要到 Harness 详情运行能力自检（会真实调用一次模型、可能消耗额度）。',
    {
      items,
      en: {
        title:
          verified === items.length
            ? 'Model availability (all have a runtime self-check record)'
            : 'Model availability',
        detail: items.map((item) => item.detailEn).join('; '),
        hint: 'Only local config and existing self-check records are inspected here; actual model availability requires running the capability self-check in harness details (makes one real model call and may consume quota).',
      },
    },
  );
}

function baselineEnDetail(summary) {
  return summary.items.map((item) => `${item.labelEn || item.label}: ${item.textEn || item.text}`).join('; ');
}

/** P2-1 / P2-6：安全与资源边界状态（提示未启用项与推荐基线入口）。 */
function checkSecurityBaseline(settings) {
  const summary = baselineSummary(settings || {});
  const detail = summary.items.map((item) => `${item.label}：${item.text}`).join('；');
  const missing = summary.missing || [];
  const missingItems = summary.items.filter((item) => missing.includes(item.key));
  const missingLabels = missingItems.map((item) => item.label).join('、');
  const missingLabelsEn = missingItems.map((item) => item.labelEn || item.label).join(', ');
  const enHint = missing.length
    ? `Currently disabled/risky: ${missingLabelsEn}. Enable the recommended safety baseline in settings or the environment check (existing data is never deleted and can be restored).`
    : 'Sandbox prefer and run budget limits are enabled; review boundaries or restore previous settings in settings at any time.';
  return check(
    'security-baseline',
    missing.length ? 'warn' : 'ok',
    missing.length ? '安全与资源边界有未启用项' : '安全与资源边界已启用',
    detail,
    missing.length
      ? `当前未启用/偏高：${missingLabels}。可在设置或环境体检里启用「推荐安全基线」（不删除现有数据，可一键恢复）。`
      : '已启用沙箱偏好与运行预算上限；可随时在设置里查看边界或恢复启用前设置。',
    {
      baseline: summary,
      actions: [
        { type: 'apply-baseline', label: '启用推荐安全基线' },
        ...(summary.active ? [{ type: 'restore-baseline', label: '恢复启用前设置' }] : []),
        { type: 'open-settings', label: '打开设置' },
      ],
      en: {
        title: missing.length
          ? 'Safety and resource boundaries have disabled items'
          : 'Safety and resource boundaries enabled',
        detail: baselineEnDetail(summary),
        hint: enHint,
      },
    },
  );
}

/** P2-1：最近失败运行摘要（脱敏、有界；由调用方提供最近运行列表）。 */
export function collectRecentFailures(runs) {
  const list = (Array.isArray(runs) ? runs : [])
    .filter((run) => {
      if (!run || typeof run !== 'object') return false;
      const state = String(run.state || '');
      return (
        state === 'FAILED' || state === 'TIMED_OUT' || (Array.isArray(run.failures) && run.failures.length)
      );
    })
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .slice(0, 5)
    .map((run) => {
      const first = Array.isArray(run.failures) ? run.failures[0] : null;
      const reason =
        first?.reason || first?.error || first?.kind || run.reason || run.note || run.error || '';
      return {
        id: safeText(run.id, 40),
        state: safeText(run.state, 20),
        title: redactBoundedText(String(run.title || run.prompt || ''), 80),
        reason: safeText(reason, 240),
        createdAt: safeText(run.createdAt, 40),
      };
    });
  return list;
}

function checkRecentFailures(recentFailures) {
  const items = Array.isArray(recentFailures) ? recentFailures.slice(0, 5) : [];
  if (!items.length) {
    return check('recent-failures', 'ok', '最近失败摘要', '最近没有失败运行', '', {
      items: [],
      en: { title: 'Recent failure summary', detail: 'No recent failed runs', hint: '' },
    });
  }
  const lines = items.map(
    (item) =>
      `${safeText(item.id, 40)} ${safeText(item.state, 20)} · ${safeText(item.title || '', 60)} · ${safeText(item.reason || '', 160)}`,
  );
  return check(
    'recent-failures',
    'warn',
    `最近有 ${items.length} 条失败/未完成记录`,
    lines.join('；'),
    '打开对应运行查看失败步骤与原始输出；如果是凭据/模型配置问题，先在环境体检的对应项处理。',
    {
      items: items.map((item, index) => ({
        runId: safeText(item.id, 40),
        state: safeText(item.state, 20),
        reason: safeText(item.reason, 200),
        detail: lines[index],
        actions: [{ type: 'open-run', runId: safeText(item.id, 40), label: '打开运行详情' }],
      })),
      actions: items.map((item) => ({
        type: 'open-run',
        runId: safeText(item.id, 40),
        label: `打开运行 ${safeText(item.id, 40)}`,
      })),
      en: {
        title: `${items.length} recent failed/unfinished record(s)`,
        detail: lines.join('; '),
        hint: 'Open the run to inspect failed steps and raw output; fix credential/model configuration in the corresponding environment check items first.',
      },
    },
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
        {
          en: {
            title: 'Audit log is not writable',
            detail: audit.lastError || 'unknown reason',
            hint: 'Check data directory permissions and disk space; run records continue even when audit writes fail.',
          },
        },
      )
    : check('audit', 'ok', '审计可写', audit.lastError ? `最近一次错误：${audit.lastError}` : '', '', {
        en: {
          title: 'Audit log is writable',
          detail: audit.lastError ? `last error: ${audit.lastError}` : '',
          hint: '',
        },
      });
}

async function checkBackup(backupRoot, now) {
  const backup = await newestBackup(backupRoot);
  if (!backup) {
    return check('backup', 'warn', '还没有备份', backupRoot, '运行 `icolink backup` 生成第一份。', {
      en: {
        title: 'No backup yet',
        detail: backupRoot,
        hint: 'Run `icolink backup` to create the first backup.',
      },
    });
  }
  const days = Math.floor((now - backup.at) / DAY_MS);
  return days > 14
    ? check(
        'backup',
        'warn',
        `最近备份在 ${days} 天前`,
        `${backup.files} 个文件 · ${backup.dir}`,
        '建议每周备份一次；备份含凭据，放在仓库之外。',
        {
          en: {
            title: `Latest backup is ${days} days old`,
            detail: `${backup.files} file(s) · ${backup.dir}`,
            hint: 'Back up weekly; backups contain credentials and should stay outside repositories.',
          },
        },
      )
    : check(
        'backup',
        'ok',
        '最近备份',
        `${days === 0 ? '今天' : `${days} 天前`} · ${backup.files} 个文件`,
        '',
        {
          en: {
            title: 'Latest backup',
            detail: `${days === 0 ? 'today' : `${days} days ago`} · ${backup.files} file(s)`,
            hint: '',
          },
        },
      );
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
    {
      en: {
        title: `${enabled} trigger(s) enabled`,
        detail: 'Only active while the app runs',
        hint: 'Timers and file watchers stop when the app exits; keep the app running for continuous triggers.',
      },
    },
  );
}

/** P2-3：OCR 可选引擎探测——只报告本机 tesseract 是否可用与安装指引，不自动下载安装。 */
function checkOcr() {
  const probe = ocrProbeSummary();
  if (probe.available) {
    return check(
      'ocr',
      'ok',
      'OCR 引擎可用（tesseract）',
      `语言：${probe.languages || 'eng'}`,
      '扫描件/截图可走 OCR；识别结果仍会在材料清单里标注来源与截断状态。',
      {
        en: {
          title: 'OCR engine available (tesseract)',
          detail: `languages: ${probe.languages || 'eng'}`,
          hint: 'Scanned images can use OCR; material manifests still mark source and truncation.',
        },
      },
    );
  }
  return check(
    'ocr',
    'warn',
    '未检测到 OCR 引擎（tesseract）',
    '图片不会自动 OCR；可交给支持图片输入的 Harness',
    '需要扫描件/截图转文字时可自行安装 tesseract 并加入 PATH（Windows 安装器或包管理器；macOS: brew install tesseract；Linux: apt install tesseract-ocr）；icolink 不会自动下载安装。',
    {
      en: {
        title: 'OCR engine not found (tesseract)',
        detail: 'Images are not OCRed automatically; they can still go to image-capable harnesses',
        hint: 'Install tesseract yourself and add it to PATH if you need OCR (Windows installer/package manager, macOS: brew install tesseract, Linux: apt install tesseract-ocr); icolink never downloads or installs it automatically.',
      },
    },
  );
}

async function checkDisk(dataDir, statfs) {
  try {
    const info = await statfs(dataDir);
    const free = Number(info.bavail) * Number(info.bsize);
    const freeText = `${(free / 1024 / 1024 / 1024).toFixed(1)} GB`;
    if (free < MIN_FREE_BYTES) {
      return check(
        'disk',
        'warn',
        '磁盘余量偏低',
        `${freeText} 可用`,
        '清理旧运行或备份；磁盘写满会让审计与运行记录失败。',
        {
          en: {
            title: 'Low disk space',
            detail: `${freeText} free`,
            hint: 'Clean old runs or backups; a full disk breaks audit and run record writes.',
          },
        },
      );
    }
    return check('disk', 'ok', '磁盘余量', `${freeText} 可用`, '', {
      en: { title: 'Disk space', detail: `${freeText} free`, hint: '' },
    });
  } catch {
    return check('disk', 'warn', '无法读取磁盘余量', '', '', {
      en: { title: 'Disk space cannot be read', detail: '', hint: '' },
    });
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
  if (seen.state === RECOVERY_STATES.NONE) {
    return check('transaction', 'ok', '没有未完成的目录替换', '', '', {
      en: { title: 'No unfinished directory replacement', detail: '', hint: '' },
    });
  }
  if (seen.state === RECOVERY_STATES.INVALID) {
    return check(
      'transaction',
      'fail',
      '事务日志损坏或与目标不匹配',
      `${seen.file}：${seen.problems.join('；')}`,
      '不要删日志，按 docs/operations.md「事务恢复」确认正式目录与旧目录后手工处理。',
      {
        en: {
          title: 'Transaction journal is corrupt or mismatched',
          detail: `${seen.file}: ${seen.problems.join('; ')}`,
          hint: 'Do not delete the journal; follow the transaction recovery steps in docs/operations.md to verify the target and old directories manually.',
        },
      },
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
    {
      en: {
        title: `Previous directory replacement did not finish (${journal.state})`,
        detail: [
          `target ${journal.target}`,
          `old ${journal.old}`,
          pending.length ? `pending cleanup ${pending.join(', ')}` : '',
        ]
          .filter(Boolean)
          .join(' · '),
        hint: 'Run recovery (or rebuild/update) again to finish from the journal; see transaction recovery in docs/operations.md.',
      },
    },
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
  settings = null,
  recentFailures = undefined,
  writeProbe = true,
}) {
  const configData = await readJson(path.join(dataDir, 'config.json'));
  const effectiveSettings =
    settings && typeof settings === 'object' ? settings : configData.value?.settings || {};
  const checks = [
    checkNode(),
    await checkDataDir(dataDir, writeProbe),
    ...(await checkJsonFiles(dataDir)),
    ...(loadError
      ? [
          check('core', 'fail', '核心配置加载失败', loadError, '先修配置文件，再运行命令。', {
            en: {
              title: 'Core configuration failed to load',
              detail: loadError,
              hint: 'Fix the configuration file, then run the command again.',
            },
          }),
        ]
      : []),
    checkHarnesses(harnesses),
    checkHarnessAuth(harnesses),
    checkHarnessCompat(harnesses),
    checkHarnessModels(harnesses),
    checkOcr(),
    checkSecurityBaseline(effectiveSettings),
    ...(Array.isArray(recentFailures) ? [checkRecentFailures(recentFailures)] : []),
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
