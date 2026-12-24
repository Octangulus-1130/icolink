/**
 * `icolink doctor`：这台机器现在能不能正常用。
 *
 * 与 `npm run doctor` 分开：那个查安装目录与源码是否一致，这个查数据、Harness、
 * 备份与常驻限制。第一次安装后、升级后、以及「感觉哪里不对」时先跑它。
 */

import { APP_VERSION } from '../../src/appinfo.js';
import { createCore } from '../../src/core.js';
import { collectDoctor, collectRecentFailures } from '../../src/doctor.js';
import { HOME_DATA_DIR } from '../../src/util.js';

const MARK = { ok: '✓', warn: '!', fail: '✗' };

function recentFailuresOf(core) {
  try {
    const history =
      typeof core.store?.historyRuns === 'function'
        ? core.store.historyRuns()
        : { runs: core.store?.list?.(40) || [] };
    return collectRecentFailures(history?.runs || []);
  } catch {
    return [];
  }
}

export async function commandDoctor(argv, { parseArgs }) {
  const { flags } = parseArgs(argv);
  let harnesses = [];
  let audit = null;
  let settings = null;
  let recentFailures = [];
  let loadError = '';
  try {
    const core = createCore();
    harnesses = await core.config.listHarnessesAsync();
    audit = core.audit?.status?.() || null;
    settings = core.config.settings || null;
    recentFailures = recentFailuresOf(core);
  } catch (error) {
    loadError = error?.message || String(error);
  }

  const report = await collectDoctor({
    dataDir: HOME_DATA_DIR,
    version: APP_VERSION,
    harnesses,
    audit,
    loadError,
    settings,
    recentFailures,
  });

  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
    return;
  }

  console.log(`icolink doctor · ${report.version || '未知版本'}`);
  for (const item of report.checks) {
    const detail = item.detail ? `：${item.detail}` : '';
    console.log(`${MARK[item.level] || '?'} ${item.title}${detail}`);
    if (item.hint) console.log(`  → ${item.hint}`);
  }
  const summary = [
    report.failures ? `${report.failures} 项失败` : '',
    report.warnings ? `${report.warnings} 项提醒` : '',
  ].filter(Boolean);
  console.log(summary.length ? `结论：${summary.join('，')}` : '结论：全部通过');
  if (!report.ok) process.exitCode = 1;
}
