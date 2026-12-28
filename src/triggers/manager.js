import fs from 'node:fs';
import path from 'node:path';
import { HttpError, isInsideRoot } from '../security.js';
import { isTerminal } from '../status.js';
import { TRIGGER_TYPE_LABEL } from './schema.js';
import { createPathWatcher } from './watch.js';
import { knownHarnessIds, launchWorkflow, previewWorkflowRun } from '../workflows/launch.js';
import { templateFingerprint } from '../workflows/fingerprint.js';

/**
 * 触发器的执行与调度（A-405）。
 *
 * 三条自动来源（定时 / 文件变化 / 外部事件）都汇到 `fire()` 一个入口，
 * 手动触发也走它。这样「记录原因、去重、限频、权限校验、记失败」只有一份实现，
 * 不会出现「定时触发管住了、webhook 忘了限频」这种半拉子状态。
 *
 * 定时与文件监听只在常驻进程里起（`start()`），一次性 CLI 命令不会调用它：
 * 一个 `icolink list` 不该顺手把定时器排上。
 */
export class TriggerManager {
  #core;

  #store;

  #timers = new Map();

  #watchers = new Map();

  #unsubs = new Map();

  /** 去重表：事件键 → 上次触发时间。只在内存里，进程重启后从空开始。 */
  #seen = new Map();

  #running = false;

  /** 正在启动中的触发器：并发请求只允许一个真的去起运行。 */
  #firing = new Set();

  /** 定期检查配置文件是否被别的进程改过（CLI 停用/删除要能生效）。 */
  #storeWatcher = null;

  constructor({ core, store, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval }) {
    this.#core = core;
    this.#store = store;
    // 可注入定时器：定时触发用「计划时刻」当锚点这条行为，只有能拿到 tick
    // 回调才测得了（真实 setInterval 要等 60 秒）。
    this.interval = setIntervalImpl;
    this.clear = clearIntervalImpl;
  }

  get running() {
    return this.#running;
  }

  start() {
    if (this.#running) return;
    this.#running = true;
    this.refresh();
    // 上次进程退出时，触发器可能还停在 RUNNING / 指向一个已经被
    // adoptOrphanRuns 收敛成终态的父运行。启动时先对账，否则列表会一直
    // 显示“运行中”，cancel 入口也指着一条不存在的活运行。
    this.#reconcileTrackedRuns();
    // 服务端与 CLI 共用 triggers.json：CLI 停用/删除后，服务端必须重载并重建
    // 定时器，否则会按旧配置继续触发，下一次写回还会把 CLI 的改动覆盖掉。
    this.#storeWatcher = this.interval(() => {
      try {
        if (this.#store.reloadIfChanged?.()) this.refresh();
      } catch {
        /* 重载失败下个周期再试 */
      }
    }, 30_000);
    this.#storeWatcher.unref?.();
  }

  stop() {
    this.#running = false;
    if (this.#storeWatcher) this.clear(this.#storeWatcher);
    this.#storeWatcher = null;
    for (const timer of this.#timers.values()) this.clear(timer);
    this.#timers.clear();
    for (const watcher of this.#watchers.values()) {
      try {
        watcher.close();
      } catch {
        /* 已经关掉了 */
      }
    }
    this.#watchers.clear();
    for (const off of this.#unsubs.values()) off();
    this.#unsubs.clear();
    this.#seen.clear();
  }

  /** 触发器增删改之后重建定时器与监听（调用方在写操作后调用）。 */
  refresh() {
    // 先对齐磁盘：本进程的写操作会让 #save 更新 stamp，不会触发重载。
    this.#store.reloadIfChanged?.();
    for (const timer of this.#timers.values()) this.clear(timer);
    this.#timers.clear();
    for (const watcher of this.#watchers.values()) {
      try {
        watcher.close();
      } catch {
        /* 已经关掉了 */
      }
    }
    this.#watchers.clear();
    if (!this.#running) return;
    for (const trigger of this.#store.all()) {
      if (!trigger.enabled) continue;
      this.#arm(trigger);
    }
  }

  /**
   * 触发器的授权根。运行时 cwd 会走 authorizeCwd，但**被监听的路径**以前没有
   * 任何校验：`--paths ../../.ssh` 能把递归监听挂到工作区之外，文件一变就
   * 启动一次运行。这里用同一份根集合把监听范围收回来。
   */
  #rootsFor(trigger) {
    const roots = this.#core.config?.settings?.workspaceRoots || [];
    const project = trigger.projectId ? this.#core.projects?.get?.(trigger.projectId) : null;
    if (project && typeof this.#core.projects?.rootsFor === 'function') {
      return this.#core.projects.rootsFor(project, roots);
    }
    return roots;
  }

  /** 把监听目标解析成 realpath 并确认落在授权根内；越界返回原因，不挂监听。 */
  #authorizeWatchPath(target, roots) {
    let real = '';
    try {
      real = fs.realpathSync.native(target);
    } catch {
      return {
        ok: false,
        reason: `无法监听 ${target}：路径不存在或不可访问`,
        code: 'watch_missing',
        params: { target },
      };
    }
    if (!roots.length) {
      // 项目 allowedRoots 为空时 projects.rootsFor 会返回 []：这时「没有范围」
      // 不等于「不受限」，监听应当拒绝并说明原因。
      return {
        ok: false,
        reason: `无法监听 ${target}：没有可用的工作区范围`,
        code: 'watch_no_scope',
        params: { target },
      };
    }
    const inside = roots.some((root) => {
      try {
        const realRoot = fs.realpathSync.native(root);
        return real === realRoot || isInsideRoot(realRoot, real);
      } catch {
        return false;
      }
    });
    if (!inside) {
      return {
        ok: false,
        reason: `无法监听 ${target}：不在授权的工作区范围内`,
        code: 'watch_outside',
        params: { target },
      };
    }
    return { ok: true, path: real };
  }

  #arm(trigger) {
    if (trigger.type === 'schedule') {
      const every = Math.max(1, trigger.schedule.everySec) * 1000;
      const timer = this.interval(() => {
        // 计划时刻取整到桶：限频锚点、去重键、记录都对齐到同一个时刻。
        // 用「启动完成时刻」当锚点时，every == minIntervalSec 会让每次检查都
        // 差几毫秒，于是隔一拍就被限频拦掉，实际频率减半。
        const tickAt = Date.now();
        const bucket = Math.floor(tickAt / every);
        const scheduledAt = new Date(bucket * every).toISOString();
        this.fire(trigger.id, {
          reason: `定时触发（每 ${trigger.schedule.everySec} 秒）`,
          reasonCode: 'trigger_reason_schedule',
          reasonParams: { everySec: trigger.schedule.everySec },
          // 同一时间桶只算一次：定时器抖动不会造成两次运行。
          eventKey: `schedule:${trigger.id}:${bucket}`,
          dedupeSec: Math.max(1, trigger.schedule.everySec),
          at: scheduledAt,
        }).catch(() => {
          /* fire 自己会记失败 */
        });
      }, every);
      // 定时器不该拖住进程退出：这是后台能力，不是主循环。
      timer.unref?.();
      this.#timers.set(trigger.id, timer);
      return;
    }
    if (trigger.type === 'file') {
      // 相对路径按「这条触发器自己的工作目录」解析。用服务进程的 cwd 解析，
      // 桌面端与命令行会指向不同文件——用户以为在盯 A，实际盯的是 B。
      const base =
        trigger.cwd ||
        this.#core.projects?.get?.(trigger.projectId)?.cwd ||
        this.#core.config.settings.workspaceRoots?.[0] ||
        process.cwd();
      const roots = this.#rootsFor(trigger);
      for (const target of trigger.files.paths) {
        const resolved = path.resolve(base, target);
        // 路径先过授权：越界的不挂监听，但要在触发器上留下原因。
        const verdict = this.#authorizeWatchPath(resolved, roots);
        if (!verdict.ok) {
          this.#store.recordSkip(trigger.id, {
            reason: verdict.reason,
            code: verdict.code,
            params: verdict.params,
          });
          continue;
        }
        try {
          // 监听刚挂上时，系统会把手头已有的文件当成一轮 rename 事件报一遍；
          // 不挡掉的话，开一次应用就会替用户跑一轮没人要求的任务。
          const armedAt = Date.now();
          const watcher = createPathWatcher(verdict.path, {
            // 默认递归（以前是「只能盯根目录」的边界，2026-12-09 补上）。
            // 显式写 recursive: false 才退回只盯根目录。
            recursive: trigger.files.recursive !== false,
            onFile: (relative) => {
              if (Date.now() - armedAt < 1500) return;
              const suffix = relative ? `/${relative}` : '';
              this.fire(trigger.id, {
                reason: `文件变化：${resolved}${suffix}`,
                reasonCode: 'trigger_reason_file',
                reasonParams: { path: resolved, relative: relative || '' },
                // 键里带路径与相对文件名：同一次保存会连着来好几个事件，
                // 去抖窗口内只算一次；不同子目录里的同名文件也不会互相吞。
                eventKey: `file:${trigger.id}:${resolved}:${relative}`,
                dedupeSec: trigger.files.debounceSec,
              }).catch(() => {
                /* fire 自己会记失败 */
              });
            },
            onSkip: (info) =>
              this.#store.recordSkip(trigger.id, {
                reason: info.reason,
                code: info.code || 'watch_truncated',
                params: info.params || {},
              }),
            onError: (error) =>
              this.#store.recordSkip(trigger.id, {
                reason: `监听 ${resolved} 出错：${error?.message || error}`,
                code: 'watch_runtime_error',
                params: { target: resolved, error: String(error?.message || error).slice(0, 120) },
              }),
          });
          this.#watchers.set(`${trigger.id}:${resolved}`, watcher);
        } catch (error) {
          // 路径不存在/无权限：记下来，别让一条烂路径把整个 refresh 打断。
          this.#store.recordSkip(trigger.id, {
            reason: `无法监听 ${resolved}：${error?.message || error}`,
            code: 'watch_error',
            params: { target: resolved, error: String(error?.message || error).slice(0, 120) },
          });
        }
      }
    }
    // webhook / manual 没有常驻资源：等外部调用进来。
  }

  /**
   * 触发一次。
   *
   * @returns {{run?: object, skipped?: boolean, reason?: string}}
   *   跳过不是异常：限频、去重、模板失效都属于「这次不跑」，要留下原因。
   */
  async fire(id, options = {}) {
    // 别的进程刚改过配置（CLI 停用/删除）就先重载，避免按旧配置触发、
    // 再把旧状态整份写回覆盖别人。
    this.#store.reloadIfChanged?.();
    // 同一触发器同时只允许一次「启动中」：去重与限频都是先读后写，
    // 两个并发请求会各自读到「还没触发过」，然后各起一轮。
    if (this.#firing.has(id)) {
      return { skipped: true, reason: '上一次触发还在启动中', reasonCode: 'trigger_firing' };
    }
    this.#firing.add(id);
    try {
      return await this.#fireUnlocked(id, options);
    } finally {
      this.#firing.delete(id);
    }
  }

  async #fireUnlocked(
    id,
    {
      reason = '手动触发',
      reasonCode = reason === '手动触发' ? 'trigger_reason_manual' : '',
      reasonParams = {},
      eventKey = '',
      dedupeSec = 60,
      at = '',
      manual = false,
    } = {},
  ) {
    const trigger = this.#store.get(id);
    if (!trigger) throw new HttpError(404, '找不到这个触发器', 'trigger_missing');
    // 停用挡住的是**自动**入口（定时 / 文件 / 外部事件）。桌面端点「立即触发」
    // 是一次显式的人工操作，允许跑一次，但不会因此重新启用自动触发。
    if (!trigger.enabled && !manual) {
      return { skipped: true, reason: '触发器已停用', reasonCode: 'trigger_disabled' };
    }

    // 1) 去重：同一事件在窗口内只跑一次。放在最前面，因为它最省事也最该先判。
    let releaseKey = null;
    if (eventKey) {
      const now = Date.now();
      const last = this.#seen.get(eventKey);
      if (last && now - last < Math.max(1, dedupeSec) * 1000) {
        return { skipped: true, reason: '同一事件已在去抖窗口内触发过', reasonCode: 'trigger_deduped' };
      }
      this.#seen.set(eventKey, now);
      // 启动失败时要撤回这个键：一次「模板暂时不可用」不该把同一个 eventId
      // 烧掉十分钟，让重试静默变成「已处理」。
      releaseKey = () => this.#seen.delete(eventKey);
      // 表不能无限长：超过 500 条就丢掉最早的一半。
      if (this.#seen.size > 500) {
        const keys = [...this.#seen.keys()].slice(0, 250);
        for (const key of keys) this.#seen.delete(key);
      }
    }

    // 2) 频率限制：最小间隔 + 每小时次数。小时计数读 runTimes 而不是展示环
    //    （runs 只有 10 条，用它计数会把上限 240 静默压成 10）。
    const nowMs = Date.now();
    const lastAt = Date.parse(trigger.stats.lastRunAt || '');
    if (
      Number.isFinite(lastAt) &&
      trigger.limits.minIntervalSec > 0 &&
      nowMs - lastAt < trigger.limits.minIntervalSec * 1000
    ) {
      const wait = Math.ceil((trigger.limits.minIntervalSec * 1000 - (nowMs - lastAt)) / 1000);
      const why = `距离上次触发不足 ${trigger.limits.minIntervalSec} 秒，还要等 ${wait} 秒`;
      this.#store.recordSkip(trigger.id, {
        reason: why,
        code: 'trigger_min_interval',
        params: { min: trigger.limits.minIntervalSec, wait },
      });
      releaseKey?.();
      return {
        skipped: true,
        reason: why,
        reasonCode: 'trigger_min_interval',
        reasonParams: { min: trigger.limits.minIntervalSec, wait },
      };
    }
    const recent = (trigger.stats.runTimes || []).filter((stamp) => nowMs - Number(stamp) < 3600_000).length;
    if (recent >= trigger.limits.maxRunsPerHour) {
      const why = `一小时内已触发 ${recent} 次，达到上限 ${trigger.limits.maxRunsPerHour}`;
      this.#store.recordSkip(trigger.id, {
        reason: why,
        code: 'trigger_max_runs',
        params: { recent, max: trigger.limits.maxRunsPerHour },
      });
      releaseKey?.();
      return {
        skipped: true,
        reason: why,
        reasonCode: 'trigger_max_runs',
        reasonParams: { recent, max: trigger.limits.maxRunsPerHour },
      };
    }

    // 3) 权限与模板校验：与 HTTP 路由同一个入口（launchWorkflow）。
    //    模板不存在、Harness 被卸掉、项目归档、目录越界都在这里挡住。
    const template = this.#core.workflows?.get?.(trigger.workflowId);
    if (!template) {
      const why = `绑定的模板 ${trigger.workflowId} 已经不存在`;
      this.#store.recordSkip(trigger.id, {
        reason: why,
        code: 'trigger_template_missing',
        params: { templateId: trigger.workflowId },
      });
      releaseKey?.();
      return {
        skipped: true,
        reason: why,
        reasonCode: 'trigger_template_missing',
        reasonParams: { templateId: trigger.workflowId },
      };
    }

    // 自动化授权边界（Phase 1 / Q4）：必须已按新契约授权并绑定模板版本；fullAccess 永远禁止。
    if (Number(trigger.automationVersion || 0) < 2 || !trigger.workflowVersion) {
      const why = '自动化尚未按当前模板授权，需要重新确认授权';
      this.#store.recordSkip(trigger.id, {
        reason: why,
        code: 'automation_reauthorization_required',
      });
      releaseKey?.();
      return { skipped: true, reason: why, code: 'automation_reauthorization_required', status: 409 };
    }
    if (trigger.permissions?.fullAccess === true) {
      this.#store.recordSkip(trigger.id, {
        reason: '自动化不允许完全访问权限',
        code: 'automation_full_access_forbidden',
      });
      releaseKey?.();
      return {
        skipped: true,
        reason: '自动化不允许完全访问权限',
        code: 'automation_full_access_forbidden',
        status: 409,
      };
    }

    let launched = null;
    try {
      if (trigger.workflowVersion && Number(trigger.workflowVersion) !== Number(template.version)) {
        throw new HttpError(
          409,
          '模板已更新为新版本，自动化需要重新授权',
          'automation_reauthorization_required',
        );
      }
      if (trigger.workflowFingerprint) {
        const currentFingerprint = templateFingerprint(template);
        if (currentFingerprint && currentFingerprint !== trigger.workflowFingerprint) {
          throw new HttpError(
            409,
            '模板内容已变化，自动化需要重新授权',
            'automation_reauthorization_required',
          );
        }
      }
      launched = await launchWorkflow(
        this.#core,
        template,
        {
          params: trigger.params,
          projectId: trigger.projectId || undefined,
          cwd: trigger.cwd || undefined,
          harnesses: trigger.harnesses.length ? trigger.harnesses : undefined,
          budget: trigger.budget || undefined,
        },
        { automation: { ...trigger, reasonCode: manual ? 'manual_fire' : '' } },
      );
    } catch (error) {
      const why = error?.message || String(error);
      this.#store.recordSkip(trigger.id, {
        reason: why,
        code: error?.code || 'trigger_blocked',
        params: {},
      });
      releaseKey?.();
      // 权限/参数问题不是崩溃：把原因交回调用方，不抛异常（定时器里没人接）。
      // 带上原始状态码与错误码：HTTP 层才能区分「限频稍后重试」与「权限拒绝，
      // 重试无用」，而不是一律回 200。
      return {
        skipped: true,
        reason: why,
        code: error?.code || 'trigger_blocked',
        status: Number(error?.status) || 0,
      };
    }

    this.#store.recordRun(trigger.id, {
      runId: launched.run.id,
      reason,
      code: reasonCode,
      params: reasonParams,
      // 定时触发用计划时刻：用启动完成时刻当锚点，会让「每 60 秒 + 最小间隔 60 秒」
      // 每次都差几毫秒，于是隔一拍被限频，实际频率减半。
      ...(at ? { at } : {}),
    });
    try {
      this.#core.audit?.append?.({
        type: 'automation',
        event: 'automation.fired',
        actor: { kind: 'trigger', id: trigger.id },
        scope: { runId: launched.run.id, projectId: trigger.projectId || '', triggerId: trigger.id },
        outcome: 'ok',
        detail: {
          automationId: trigger.id,
          workflowId: trigger.workflowId,
          workflowVersion: template.version,
          manual: manual === true,
        },
      });
    } catch {
      /* 审计失败不阻断触发 */
    }
    this.#watchOutcome(trigger.id, launched.run.id);
    return { run: launched.run, reason };
  }

  /** 手动取消最近一次由这个触发器发起的运行。 */
  cancelLast(id) {
    const trigger = this.#store.get(id);
    if (!trigger) throw new HttpError(404, '找不到这个触发器', 'trigger_missing');
    const runId = trigger.stats.lastRunId;
    if (!runId) throw new HttpError(409, '这个触发器还没有跑过', 'trigger_no_run');
    const run = this.#core.store.get(runId);
    if (!run) throw new HttpError(404, '那一次运行已经不在记录里了', 'run_missing');
    if (isTerminal(run.state)) return { run, already: true };
    return { run: this.#core.orchestrator.cancel(runId) };
  }

  /**
   * 测试一次触发器：只校验「现在能不能跑」，不启动运行、不记触发、
   * 不占去重与限频窗口。
   *
   * 与 fire 的前置校验同源：模板、Harness、项目、参数、目录都走
   * previewWorkflowRun（启动用的 prepareWorkflowRun，只校验不启动）。
   * 另外把「定时/文件/webhook 各自能不能真的触发」摊开：监听路径是否在
   * 授权根内、口令配没配、最近一次事件去重结果。
   */
  async test(id) {
    const trigger = this.#store.get(id);
    if (!trigger) throw new HttpError(404, '找不到这个触发器', 'trigger_missing');
    const checks = [];
    // code + params 是给界面的稳定结构（第三轮 B-03）：label/detail 保持中文原文兼容。
    const add = (level, label, detail = '', code = '', params = {}) =>
      checks.push({ level, label, detail, ...(code ? { code, params } : {}) });

    if (!trigger.enabled) {
      add(
        'warn',
        '触发器已停用',
        '自动触发不会跑；「立即触发」仍可人工跑一次（不会重新启用自动触发）',
        'trg_test_disabled',
      );
    }

    const template = this.#core.workflows?.get?.(trigger.workflowId) || null;
    let plan = null;
    if (!template) {
      add('error', '模板', `绑定的模板 ${trigger.workflowId} 已经不存在`, 'trg_test_template_missing', {
        templateId: trigger.workflowId,
      });
    } else {
      const preview = previewWorkflowRun(this.#core, template, {
        params: trigger.params,
        projectId: trigger.projectId || undefined,
        cwd: trigger.cwd || undefined,
        harnesses: trigger.harnesses.length ? trigger.harnesses : undefined,
        budget: trigger.budget || undefined,
      });
      if (preview.ok) {
        plan = preview.plan;
        const harnesses =
          Array.isArray(plan.harnessIds) && plan.harnessIds.length ? plan.harnessIds.join('、') : '未指定';
        add(
          'ok',
          '权限与模板',
          `${plan.tasks.length} 个任务 · 执行者 ${harnesses} · 模式 ${plan.mode || '未指定'}`,
          'trg_test_ready',
          {
            tasks: plan.tasks.length,
            harnessIds: Array.isArray(plan.harnessIds) ? plan.harnessIds : [],
            mode: plan.mode || '',
          },
        );
        if (plan.sandbox?.ok === false) {
          add('error', '沙箱', plan.sandbox.reason || '要求隔离但本机做不到', 'trg_test_sandbox_failed');
        }
      } else {
        add('error', '权限与模板', (preview.problems || ['原因未知']).join('；'), 'trg_test_blocked');
      }
    }

    if (trigger.type === 'file') {
      if (!trigger.files.paths.length) {
        add('error', '监听路径', '文件触发器没有配置路径', 'trg_test_no_paths');
      } else {
        const base =
          trigger.cwd ||
          this.#core.projects?.get?.(trigger.projectId)?.cwd ||
          this.#core.config.settings.workspaceRoots?.[0] ||
          process.cwd();
        const roots = this.#rootsFor(trigger);
        for (const target of trigger.files.paths) {
          const resolved = path.resolve(base, target);
          const verdict = this.#authorizeWatchPath(resolved, roots);
          const recursive = trigger.files.recursive !== false;
          // Linux 没有原生递归：回退实现有目录数与深度上限，界面要说出来，
          // 不能让人以为整棵树永远都被完整监听。
          const linuxNote =
            recursive && process.platform === 'linux'
              ? '；Linux 回退实现最多 512 个目录 / 深度 8，超出会记录'
              : '';
          add(
            verdict.ok ? 'ok' : 'error',
            `监听路径 ${target}`,
            verdict.ok ? `${verdict.path}（${recursive ? '递归' : '仅根目录'}${linuxNote}）` : verdict.reason,
            'trg_test_watch',
            {
              target,
              ok: verdict.ok === true,
              path: verdict.path || '',
              recursive,
              linux: process.platform === 'linux',
              verdictCode: verdict.code || '',
              verdictParams: verdict.params || {},
              reason: verdict.reason || '',
            },
          );
        }
      }
    }

    if (trigger.type === 'webhook') {
      add(
        trigger.secret ? 'ok' : 'warn',
        'webhook 口令',
        trigger.secret ? '已配置：/fire 必须带匹配的 x-icolink-trigger-secret' : '未配置：知道地址就能触发',
        trigger.secret ? 'trg_test_webhook_secret_ok' : 'trg_test_webhook_secret_warn',
      );
      const prefix = `webhook:${trigger.id}:`;
      let last = null;
      for (const [key, at] of this.#seen) {
        if (!key.startsWith(prefix)) continue;
        if (!last || at > last.at) last = { eventId: key.slice(prefix.length), at };
      }
      add(
        'info',
        '最近一次事件',
        last
          ? `${last.eventId} · ${new Date(last.at).toISOString()}（同一 eventId 在 600 秒内只跑一次）`
          : '本进程内还没有收到过事件',
        last ? 'trg_test_webhook_events_last' : 'trg_test_webhook_events_none',
        last ? { eventId: last.eventId, at: new Date(last.at).toISOString() } : {},
      );
    }

    if (trigger.type === 'schedule') {
      add('info', '定时', `每 ${trigger.schedule.everySec} 秒；只在桌面端常驻时生效`, 'trg_test_schedule', {
        everySec: trigger.schedule.everySec,
      });
    }

    return { ok: checks.every((item) => item.level !== 'error'), checks, plan };
  }

  /**
   * 启动时把触发器指向的运行与 Store 对齐。
   *
   * adoptOrphanRuns 会先把上次进程留下的非终态运行收敛成 FAILED；触发器
   * 内存/磁盘里的 lastState 仍是 RUNNING。这里不重新订阅的话，界面会永远
   * 显示运行中，而那条运行其实已经结束。
   */
  #reconcileTrackedRuns() {
    for (const trigger of this.#store.all()) {
      const runId = trigger.stats?.lastRunId;
      if (!runId) continue;
      const run = this.#core.store.get(runId);
      if (!run) continue;
      if (isTerminal(run.state)) {
        this.#store.recordOutcome(trigger.id, {
          runId,
          state: run.state,
          error:
            run.note ||
            (Array.isArray(run.failures) ? run.failures : [])
              .map((item) => item.reason)
              .filter(Boolean)
              .join('；'),
          parts: run.noteParts || [],
        });
        const child = run.recovery?.childRunId;
        if (child && child !== runId) {
          this.#store.retargetRun(trigger.id, runId, child);
          this.#watchOutcome(trigger.id, child);
        }
      } else {
        this.#watchOutcome(trigger.id, runId);
      }
    }
  }

  /**
   * 盯一次运行的结局，把成功/失败写回触发器。
   *
   * 「支持失败通知」在这个工具里就是这条：触发器列表上直接显示上次的失败原因，
   * 而不是让用户去运行历史里翻。订阅比轮询省事，运行结束就自动解绑。
   */
  #watchOutcome(triggerId, runId) {
    const store = this.#core.store;
    if (typeof store.subscribe !== 'function') return;
    let done = false;
    let off = null;
    const settle = () => {
      if (done) return;
      const run = store.get(runId);
      if (!run || !isTerminal(run.state)) return;
      done = true;
      off?.();
      this.#unsubs.delete(runId);
      try {
        this.#store.recordOutcome(triggerId, {
          runId,
          state: run.state,
          error:
            run.note ||
            (run.failures || [])
              .map((item) => item.reason)
              .filter(Boolean)
              .join('；'),
          parts: run.noteParts || [],
        });
      } catch (error) {
        // 进程/测试收尾时数据目录可能已被删掉；不要在事件回调里抛未捕获异常。
        // 运行中仍然要把错误说出来，否则“记录没写进去”会无声无息。
        if (this.#running) console.error('[icolink] 触发器结局回写失败：', error?.message || error);
      }
      // 这次运行被恢复过：盯住恢复出来的子运行，否则触发器会永远停在
      // 「父运行失败」上，而实际工作还在继续。先把 lastRunId 重定向到
      // 子运行，后续 recordOutcome 才会被当作“最近一次”写回。
      const child = run.recovery?.childRunId;
      if (child && child !== runId) {
        this.#store.retargetRun(triggerId, runId, child);
        this.#watchOutcome(triggerId, child);
      }
    };
    off = store.subscribe(runId, (event) => {
      const kind = event?.t;
      if (kind !== 'end' && kind !== 'run' && kind !== 'state') return;
      // 不能在事件回调里直接读运行：`finishRun` 是先写状态事件、后写 note，
      // 同步读会拿到「失败但没有原因」。推到下一轮事件循环再取。
      setImmediate(settle);
    });
    this.#unsubs.set(runId, off);
    // 订阅之前就已经结束的运行：立刻补一次，否则它会永远停在 RUNNING。
    settle();
  }

  /** 给界面用：每条触发器现在能不能跑（模板还在不在、执行者还在不在）。 */
  statusOf(trigger) {
    const template = this.#core.workflows?.get?.(trigger.workflowId);
    const harnessIds = (() => {
      try {
        return knownHarnessIds(this.#core);
      } catch {
        return [];
      }
    })();
    const missingHarness = trigger.harnesses.filter((id) => !harnessIds.includes(id));
    return {
      armed: this.#running && trigger.enabled,
      templateMissing: !template,
      missingHarness,
      label: TRIGGER_TYPE_LABEL[trigger.type] || trigger.type,
    };
  }
}
