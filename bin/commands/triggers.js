/**
 * `commandTriggers` 子命令（Batch 3e）。
 */

import process from 'node:process';
import { createCore } from '../../src/core.js';
import { validateTrigger } from '../../src/triggers/schema.js';
import { templateFingerprint } from '../../src/workflows/fingerprint.js';
import { withWrite } from './lease.js';

function authPin(template, now = new Date().toISOString(), sandboxMode = 'inherit') {
  const fingerprint = template ? template.fingerprint || templateFingerprint(template) : '';
  return {
    automationVersion: 2,
    ...(template ? { workflowVersion: template.version || 1 } : {}),
    ...(fingerprint ? { workflowFingerprint: fingerprint } : {}),
    permissions: {
      fullAccess: false,
      sandboxMode: ['inherit', 'off', 'prefer', 'required'].includes(sandboxMode) ? sandboxMode : 'inherit',
    },
    authorizedBy: 'local-user',
    authorizedAt: now,
  };
}

function auditTrigger(core, event, trigger) {
  try {
    core.audit?.append?.({
      type: 'automation',
      event,
      actor: { kind: 'user' },
      outcome: 'ok',
      detail: {
        automationId: trigger.id,
        workflowId: trigger.workflowId,
        workflowVersion: trigger.workflowVersion || 0,
        triggerType: trigger.type,
      },
    });
  } catch {
    /* ignore */
  }
}

export async function commandTriggers(argv, { parseArgs, waitForRun }) {
  const { flags, rest } = parseArgs(argv);
  const action = rest[0] || 'list';
  const core = createCore();
  const harnessIds = () => core.config.mergeHarnesses().map(({ merged }) => merged.id);

  if (action === 'list') {
    const items = core.triggers.list((id) => core.workflows.get(id)?.name || '');
    if (!items.length) {
      console.log('还没有触发器。先用 icolink triggers add <模板 id> --name 名字 --type schedule 建一个。');
      return;
    }
    for (const item of items) {
      const state = item.enabled ? '已启用' : '已停用';
      const when = item.schedule
        ? `每 ${item.schedule.everySec} 秒`
        : item.files
          ? `监听 ${item.files.paths.join('、')}`
          : '外部/手动';
      console.log(`${item.id}  ${item.name}  · ${state} · ${when}`);
      console.log(
        `  模板 ${item.workflowName || item.workflowId}` +
          `${item.lastRunAt ? ` · 上次 ${item.lastState || '已触发'} ${item.lastRunAt}` : ' · 还没跑过'}`,
      );
      if (item.lastError) console.log(`  上次问题：${item.lastError}`);
    }
    return;
  }

  const id = rest[1];
  if (action !== 'add' && !id) {
    console.error(`用法：icolink triggers ${action} <id>`);
    process.exitCode = 1;
    return;
  }

  if (action === 'enable' || action === 'disable') {
    return withWrite(core, 'CLI 触发器', () => {
      if (action === 'disable') {
        const result = core.triggers.setEnabled(id, false);
        if (!result.ok) {
          console.error(result.error);
          process.exitCode = 1;
          return;
        }
        core.triggerManager.refresh();
        console.log(`已停用 ${id}。`);
        return;
      }
      const existing = core.triggers.get(id);
      if (!existing) {
        console.error('找不到这个触发器');
        process.exitCode = 1;
        return;
      }
      const template = core.workflows.get(existing.workflowId);
      const result = core.triggers.update(
        id,
        { enabled: true, ...authPin(template, undefined, existing.permissions?.sandboxMode) },
        {
          workflow: template,
          harnessIds: harnessIds(),
          validate: (trigger, context) => validateTrigger(trigger, context),
        },
      );
      if (!result.ok) {
        console.error(result.error);
        process.exitCode = 1;
        return;
      }
      auditTrigger(core, 'automation.authorization_updated', result.trigger);
      core.triggerManager.refresh();
      console.log(`已启用 ${id}。`);
    });
  }

  if (action === 'rm') {
    return withWrite(core, 'CLI 触发器', () => {
      const result = core.triggers.remove(id);
      if (!result.ok) {
        console.error(result.error);
        process.exitCode = 1;
        return;
      }
      core.triggerManager.refresh();
      console.log(`已删除 ${id}。`);
    });
  }

  if (action === 'fire') {
    // 手动触发也要等它跑完：这个进程就是编排层，直接退出会把运行掐断。
    // 整段持写入租约——它会一直往运行记录里写，直到运行结束。
    return withWrite(core, 'CLI 触发器', async () => {
      // 触发器的编排层用同步 findHarness；先预热探测（含全机扫描），
      // 否则仅靠扫描命中的 Harness 在独立进程里会被判成未安装。
      await core.config.listHarnessesAsync().catch(() => {});
      const result = await core.triggerManager.fire(id, {
        reason: typeof flags.reason === 'string' && flags.reason ? flags.reason : '命令行手动触发',
        manual: true,
      });
      if (result.skipped) {
        console.error(`这次没有启动：${result.reason}`);
        process.exitCode = 1;
        return;
      }
      console.log(`已触发运行 ${result.run.id}，等待结束…`);
      const final = await waitForRun(core, result.run.id);
      console.log(`状态 ${final.state}${final.note ? ` · ${final.note}` : ''}`);
    });
  }

  if (action === 'add') {
    const workflowId = rest[1];
    if (!workflowId) {
      console.error(
        '用法：icolink triggers add <workflowId> --name 名字 --type schedule|file|webhook|manual',
      );
      process.exitCode = 1;
      return;
    }
    let params = {};
    if (flags.params !== undefined) {
      try {
        params = JSON.parse(String(flags.params));
      } catch {
        console.error('--params 需要一段 JSON');
        process.exitCode = 1;
        return;
      }
    }
    const list = (value) =>
      typeof value === 'string'
        ? String(value)
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean)
        : [];
    const num = (value, fallback) => {
      if (value === undefined) return fallback;
      const parsed = Number(value);
      return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
    };
    return withWrite(core, 'CLI 触发器', () => {
      const template = core.workflows.get(workflowId);
      const result = core.triggers.create(
        {
          name: typeof flags.name === 'string' ? flags.name : '',
          workflowId,
          type: typeof flags.type === 'string' ? flags.type : 'manual',
          enabled: flags.disabled !== true,
          ...authPin(template),
          params,
          projectId: typeof flags.project === 'string' ? flags.project : '',
          cwd: typeof flags.cwd === 'string' ? flags.cwd : '',
          harnesses: list(flags.harnesses),
          schedule: { everySec: num(flags.every, 900) },
          files: { paths: list(flags.paths), debounceSec: num(flags.debounce, 30) },
          limits: {
            minIntervalSec: num(flags['min-interval'], 60),
            maxRunsPerHour: num(flags['max-runs'], 6),
          },
          secret: typeof flags.secret === 'string' ? flags.secret : '',
        },
        {
          workflow: core.workflows.get(workflowId),
          harnessIds: harnessIds(),
          validate: (trigger, context) => validateTrigger(trigger, context),
        },
      );
      if (!result.ok) {
        console.error(result.error);
        process.exitCode = 1;
        return;
      }
      auditTrigger(core, 'automation.authorized', result.trigger);
      console.log(`已创建触发器 ${result.trigger.id} · ${result.trigger.name}`);
      console.log('定时与文件监听在桌面端运行时生效；命令行可以用 icolink triggers fire 立刻跑一次。');
    });
  }

  console.error(`未知子命令：${action}（可用：list / add / enable / disable / fire / rm）`);
  process.exitCode = 1;
}

/**
 * 崩溃恢复（A-406）。
 *
 * 输出刻意写清「会重跑哪几个节点」：恢复不是「再跑一遍」，用户点下去之前
 * 应该知道哪些成果会复用、哪些会重做。
 */
/**
 * 审计（A-410）：不启动服务也能看日志。
 *
 * `prune` 默认只列出会删什么，`--yes` 才真删——「按 30 天清理」这条命令
 * 一旦默认执行，用户第一次跑就少了半年的记录。
 */
