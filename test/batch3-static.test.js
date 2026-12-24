/**
 * 批次 3 静态与文案回归：GUI 环境体检/安全基线入口、错误诊断 HELP、
 * 决定闸门 UI、HTML 报告下载入口、安装器命令行快捷方式。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { STATIC_FILES } from '../src/server.js';
import { explainFailure } from '../public/diagnostics.js';
import { translateErrorCode } from '../public/error-i18n.js';
import {
  canDecideRun,
  createDecisionController,
  decisionSummaryText,
} from '../public/app/controllers/decision.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(ROOT, relative), 'utf8');

test('批次3 UI 静态：环境体检、安全基线、决定闸门、返工与 HTML 报告入口接线齐全', () => {
  assert.ok(STATIC_FILES.has('/app/controllers/doctor.js'));
  const html = read('public/index.html');
  for (const needle of [
    'id="open-doctor"',
    'id="doctor-dialog"',
    'id="doctor-refresh"',
    'id="doctor-checks"',
    'id="doctor-summary"',
    'id="doctor-done"',
    'id="set-decision-gate"',
    'id="boundary-status"',
    'id="baseline-apply"',
    'id="baseline-restore"',
    'id="baseline-note"',
    'id="export-report-html"',
    'id="decision-rework"',
  ]) {
    assert.ok(html.includes(needle), `index.html 缺少 ${needle}`);
  }
  const doctor = read('public/app/controllers/doctor.js');
  assert.match(doctor, /\/api\/doctor/);
  assert.match(doctor, /safety-baseline/);
  assert.match(doctor, /open-login|openLogin/);
  assert.match(doctor, /self-check/);
  const settings = read('public/app/controllers/settings.js');
  assert.match(settings, /safety-baseline/);
  assert.match(settings, /boundary-status/);
  assert.match(settings, /setDecisionGate/);
  const decision = read('public/app/controllers/decision.js');
  assert.match(decision, /\/rework/);
  assert.match(decision, /decisionRework/);
  const exporter = read('public/app/controllers/export.js');
  assert.match(exporter, /report\.html/);
  assert.match(exporter, /黑板快照/);
  assert.match(read('public/app/shell.js'), /createDoctorController/);
});

test('批次3 诊断：P0 新增状态都有专门标题与下一步（含 output_limit）', () => {
  for (const [kind, pattern] of [
    ['not_ready', /登录|凭据|自检/],
    ['empty_output', /正文|stderr|模型/],
    ['output_filtered', /原始输出|fail-closed|重试/],
    ['output_limit', /2 MB|上限|截断/],
    ['rate_limit', /重试|稍后/],
    ['cancelled', /取消|停止/],
  ]) {
    const info = explainFailure({ kind, reason: 'x' });
    assert.equal(info.kind, kind);
    assert.match(info.help, pattern, `${kind} 缺少专门指引`);
    assert.doesNotMatch(info.help, /先按下面的技术详情修配置再重试/, `${kind} 不应落到泛化建议`);
  }
  const fallback = explainFailure(null, 'output_limit_chars: 输出超过上限');
  assert.equal(fallback.kind, 'output_limit');
});

test('批次3 错误码与英文文案：新错误码有明确英文，旧行为不变', () => {
  assert.equal(
    translateErrorCode('decision_trial_not_allowed', '试运行不支持用户确认', 'en'),
    'Trial runs do not support user decisions and are excluded from formal stats.',
  );
  assert.match(translateErrorCode('decision_run_not_finished', '运行未完成', 'en'), /finished|decision/i);
  assert.match(translateErrorCode('rework_exists', '已有返工', 'en'), /rework/i);
  assert.match(translateErrorCode('rework_not_modified', '未标记需修改', 'en'), /modified/i);
  assert.match(translateErrorCode('baseline_action_invalid', '动作非法', 'en'), /action/i);
  assert.match(translateErrorCode('doctor_failed', '体检失败', 'en'), /doctor/i);
});

test('批次3 决定闸门 UI：等待决定的运行也显示确认入口与等待说明', () => {
  const pending = {
    state: 'RUNNING',
    kind: 'run',
    decisionGate: { required: true, pending: true },
  };
  assert.equal(canDecideRun(pending), true);
  assert.equal(canDecideRun({ state: 'RUNNING', kind: 'run' }), false);
  assert.match(decisionSummaryText({ ...pending, userDecision: null }), /等待用户决定/);
  assert.match(
    decisionSummaryText({
      state: 'COMPLETED',
      kind: 'run',
      userDecision: { decision: 'modified', note: '请补充' },
      reworkRunId: 'run_rework0001',
    }),
    /返工运行：run_rework0001/,
  );
});

test('批次3 决定闸门 UI：render(null) 安全隐藏入口，不因 state.run 被清空而抛错', () => {
  const field = () => ({ hidden: false, textContent: '', disabled: false });
  const ui = {
    decisionBtn: field(),
    decisionCount: field(),
    roDecision: field(),
    decisionNote: null,
    decisionRework: field(),
  };
  const controller = createDecisionController({
    request: async () => ({}),
    notify: () => {},
    errorText: (error) => String(error || ''),
    state: { run: null },
    ui,
  });
  assert.doesNotThrow(() => controller.render(null));
  assert.equal(ui.decisionBtn.hidden, true);
  assert.equal(ui.roDecision.hidden, true);
});

test('批次3 安装器：提供开始菜单「icolink 命令行」入口且卸载会一并清理', () => {
  const nsi = read('scripts/installer.nsi');
  assert.ok(nsi.includes('icolink 命令行.lnk'), '安装器应创建命令行快捷方式');
  assert.match(nsi, /icolink\.cmd/);
  assert.match(nsi, /CreateShortcut "\$ShortcutPrograms\\icolink\\icolink 命令行\.lnk"/);
  assert.ok(nsi.includes(`'/K call "$INSTDIR\\icolink.cmd"'`), '带空格路径用 call 包住完整引号路径');
  assert.match(nsi, /RMDir \/r "\$ShortcutPrograms\\icolink"/, '卸载必须清理整个开始菜单组');
  assert.equal(/WriteRegExpandStr HKCU "Environment"/.test(nsi), false, '不直接改写用户 PATH');
});

test('批次3 文档：说明环境体检、安全基线与命令行快捷方式', () => {
  const readme = read('README.md');
  assert.match(readme, /环境体检/);
  assert.match(readme, /推荐安全基线/);
  assert.match(readme, /icolink 命令行/);
  const operations = read('docs/operations.md');
  assert.match(operations, /环境体检/);
  assert.match(operations, /icolink 命令行/);
});
