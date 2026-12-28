/* eslint-disable max-lines-per-function -- CLI 子命令分发表，线性处理各动作与 JSON 输出。 */
/** Phase 4：`icolink automations` 子命令（triggers 的兼容能力在新命令里完整覆盖）。 */
import process from 'node:process';
import { createCore } from '../../src/core.js';
import {
  automationHistory,
  cancelLastAutomation,
  createAutomation,
  deleteAutomation,
  fireAutomation,
  getAutomation,
  listAutomations,
  pauseAutomation,
  patchAutomation,
  resumeAutomation,
  testAutomation,
} from '../../src/automations/service.js';
import { withWrite } from './lease.js';

function listOf(value) {
  return typeof value === 'string'
    ? String(value)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
}
function numOf(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}
function parseJsonFlag(value, label) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(String(value));
  } catch {
    throw new Error(`--${label} 需要一段 JSON`);
  }
}

export async function commandAutomations(argv, { parseArgs, waitForRun }) {
  const { flags, rest } = parseArgs(argv);
  const action = rest[0] || 'list';
  const id = rest[1] || '';
  const core = createCore();

  const safeRun = async (fn) => {
    try {
      await fn();
    } catch (error) {
      console.error(String(error?.message || error));
      process.exitCode = 1;
    }
  };

  if (action === 'list') {
    return safeRun(async () => {
      const data = listAutomations(core, {
        projectId:
          typeof flags.project === 'string'
            ? flags.project
            : typeof flags.projectId === 'string'
              ? flags.projectId
              : '',
        enabled: flags.enabled,
      });
      if (flags.json) {
        console.log(JSON.stringify(data, null, 2));
        return;
      }
      if (!data.automations.length) {
        console.log('还没有自动化。用 icolink automations add <模板 id> --name 名称 --type schedule 创建。');
        return;
      }
      for (const item of data.automations) {
        const state = item.enabled ? '已启用' : '已暂停';
        const when =
          item.type === 'schedule'
            ? `每 ${item.schedule?.everySec ?? '?'} 秒`
            : item.type === 'file'
              ? `监听 ${(item.files?.paths || []).join('、')}`
              : item.type;
        console.log(
          `${item.id}  ${item.name}  · ${state} · ${item.type}${item.type === 'schedule' || item.type === 'file' ? `（${when}）` : ''}`,
        );
        console.log(
          `  模板 ${item.workflowName || item.workflowId}` +
            `${item.nextRunAt ? ` · 下次 ${item.nextRunAt}` : ''}` +
            `${item.lastRunAt ? ` · 上次 ${item.lastState || '已触发'} ${item.lastRunAt}` : ' · 还没跑过'}`,
        );
        if (item.lastError) console.log(`  上次问题：${item.lastError}`);
      }
    });
  }

  if (!id && action !== 'add') {
    console.error(`用法：icolink automations ${action} <id>`);
    process.exitCode = 1;
    return;
  }

  if (action === 'show') {
    return safeRun(async () => {
      const data = getAutomation(core, id);
      if (flags.json) console.log(JSON.stringify(data, null, 2));
      else {
        const a = data.automation;
        console.log(`  ${a.id} · ${a.name} · ${a.type} · ${a.enabled ? '已启用' : '已暂停'}`);
        console.log(
          `  模板 ${a.workflowName || a.workflowId} v${a.workflowVersion || '?'} · pin=${a.graphPin}`,
        );
        console.log(
          `  权限 sandbox=${a.permissions?.sandboxMode || 'inherit'} fullAccess=${a.permissions?.fullAccess === true}`,
        );
      }
    });
  }

  if (action === 'add') {
    const workflowId = rest[1] || (typeof flags.workflow === 'string' ? flags.workflow : '');
    if (!workflowId) {
      console.error(
        '用法：icolink automations add <workflowId> --name 名称 --type manual|schedule|file|webhook|runComplete|mcp',
      );
      process.exitCode = 1;
      return;
    }
    return withWrite(core, 'CLI 自动化', () =>
      safeRun(async () => {
        const type = typeof flags.type === 'string' ? flags.type : 'manual';
        const body = {
          confirm: true,
          name: typeof flags.name === 'string' ? flags.name : '',
          workflowId,
          type,
          enabled: flags.disabled !== true,
          permissions: {
            fullAccess: false,
            sandboxMode: typeof flags.sandbox === 'string' ? flags.sandbox : 'inherit',
          },
          ...(flags.params !== undefined ? { params: parseJsonFlag(flags.params, 'params') } : {}),
          ...(flags.budget !== undefined ? { budget: parseJsonFlag(flags.budget, 'budget') } : {}),
          projectId: typeof flags.project === 'string' ? flags.project : '',
          cwd: typeof flags.cwd === 'string' ? flags.cwd : '',
          harnesses: listOf(flags.harnesses),
          schedule: { everySec: numOf(flags.every, 900) },
          files: {
            paths: listOf(flags.paths),
            debounceSec: numOf(flags.debounce, 30),
          },
          limits: {
            minIntervalSec: numOf(flags['min-interval'], 60),
            maxRunsPerHour: numOf(flags['max-runs'], 6),
          },
          ...(type === 'webhook' && typeof flags.secret === 'string' ? { secret: flags.secret } : {}),
          ...(type === 'runComplete'
            ? {
                runComplete: {
                  onStates: listOf(flags.states || 'COMPLETED,FAILED,TIMED_OUT'),
                  target: {
                    ...(typeof flags.run === 'string' ? { runId: flags.run } : {}),
                    ...(typeof flags.thread === 'string' ? { threadId: flags.thread } : {}),
                    ...(typeof flags.automation === 'string' ? { automationId: flags.automation } : {}),
                  },
                },
              }
            : {}),
        };
        const result = createAutomation(core, body);
        if (flags.json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        console.log(`已创建自动化 ${result.automation.id} · ${result.automation.name}`);
        console.log('定时与文件监听在桌面端常驻时生效；命令行可用 icolink automations run <id> 立刻跑一次。');
      }),
    );
  }

  if (action === 'disable' || action === 'pause') {
    return withWrite(core, 'CLI 自动化', () =>
      safeRun(async () => {
        const result = pauseAutomation(core, id);
        if (flags.json) console.log(JSON.stringify(result, null, 2));
        else console.log(`已${action === 'disable' ? '停用' : '暂停'} ${id}。`);
      }),
    );
  }

  if (action === 'enable' || action === 'resume') {
    return withWrite(core, 'CLI 自动化', () =>
      safeRun(async () => {
        const result = resumeAutomation(core, id, { confirm: true });
        if (flags.json) console.log(JSON.stringify(result, null, 2));
        else console.log(`已启用 ${id}（重新绑定当前模板版本并记录授权审计）。`);
      }),
    );
  }

  if (action === 'update') {
    return withWrite(core, 'CLI 自动化', () =>
      safeRun(async () => {
        const body = {
          confirm: true,
          ...(typeof flags.name === 'string' ? { name: flags.name } : {}),
          ...(typeof flags.sandbox === 'string' ? { permissions: { sandboxMode: flags.sandbox } } : {}),
          ...(typeof flags.every !== 'undefined' ? { schedule: { everySec: numOf(flags.every, 900) } } : {}),
          ...(flags.paths !== undefined ? { files: { paths: listOf(flags.paths) } } : {}),
          ...(flags.params !== undefined ? { params: parseJsonFlag(flags.params, 'params') } : {}),
          ...(flags.budget !== undefined ? { budget: parseJsonFlag(flags.budget, 'budget') } : {}),
        };
        const result = patchAutomation(core, id, body);
        if (flags.json) console.log(JSON.stringify(result, null, 2));
        else console.log(`已更新自动化 ${id}。`);
      }),
    );
  }

  if (action === 'rm' || action === 'delete') {
    return withWrite(core, 'CLI 自动化', () =>
      safeRun(async () => {
        const result = deleteAutomation(core, id);
        if (flags.json) console.log(JSON.stringify(result, null, 2));
        else console.log(`已删除 ${id}。`);
      }),
    );
  }

  if (action === 'test') {
    return safeRun(async () => {
      const result = await testAutomation(core, id);
      if (flags.json) console.log(JSON.stringify(result, null, 2));
      else {
        console.log(result.ok ? `测试通过 ${id}` : `测试未通过 ${id}`);
        for (const check of result.checks || [])
          console.log(`  [${check.level}] ${check.label}: ${check.detail || ''}`);
      }
      if (!result.ok) process.exitCode = 1;
    });
  }

  if (action === 'history' || action === 'runs') {
    return safeRun(async () => {
      const limit = numOf(flags.limit, 50);
      const result = automationHistory(core, id, { limit, offset: numOf(flags.cursor, 0) });
      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      console.log(`自动化 ${id} 运行历史（${result.runs.length}/${result.total}）`);
      for (const run of result.runs) {
        console.log(`  - ${run.runId} · 线程 ${run.threadId} · ${run.state} · ${run.startedAt}`);
      }
      if (result.threadIds.length) console.log(`  线程：${result.threadIds.join(', ')}`);
    });
  }

  if (action === 'run' || action === 'fire') {
    return withWrite(core, 'CLI 自动化', () =>
      safeRun(async () => {
        await core.config.listHarnessesAsync?.().catch(() => {});
        const result = await fireAutomation(core, id, {
          manual: true,
          reason: typeof flags.reason === 'string' && flags.reason ? flags.reason : '命令行手动触发',
          eventId: typeof flags['event-id'] === 'string' ? flags['event-id'] : '',
        });
        if (result.skipped) {
          console.error(`这次没有启动：${result.reason}${result.code ? `（${result.code}）` : ''}`);
          process.exitCode = 1;
          return;
        }
        if (flags.json) {
          console.log(
            JSON.stringify(
              {
                runId: result.run.id,
                threadId: result.run.threadId || result.run.id,
                state: result.run.state,
              },
              null,
              2,
            ),
          );
          return;
        }
        console.log(`已触发运行 ${result.run.id} · 线程 ${result.run.threadId || result.run.id}`);
        if (flags.wait === true) {
          const final = await waitForRun(core, result.run.id);
          console.log(`状态 ${final.state}${final.note ? ` · ${final.note}` : ''}`);
        }
      }),
    );
  }

  if (action === 'cancel-last' || action === 'cancel') {
    return withWrite(core, 'CLI 自动化', () =>
      safeRun(async () => {
        const result = cancelLastAutomation(core, id);
        if (flags.json)
          console.log(
            JSON.stringify(
              {
                runId: result.run?.id || '',
                state: result.run?.state || '',
                already: result.already === true,
              },
              null,
              2,
            ),
          );
        else
          console.log(
            result.already ? `最近一次运行已经结束。` : `已请求停止最近一次运行 ${result.run?.id || ''}。`,
          );
      }),
    );
  }

  console.error(
    `未知子命令：${action}（可用：list / show / add / enable / disable / pause / resume / update / run / fire / test / history / cancel-last / rm）`,
  );
  process.exitCode = 1;
}
