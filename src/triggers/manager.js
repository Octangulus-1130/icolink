import fs from 'node:fs';
import { HttpError } from '../security.js';
import { isTerminal } from '../status.js';
import { TRIGGER_TYPE_LABEL } from './schema.js';
import { knownHarnessIds, launchWorkflow } from '../workflows/launch.js';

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

  constructor({ core, store }) {
    this.#core = core;
    this.#store = store;
  }

  get running() {
    return this.#running;
  }

  start() {
    if (this.#running) return;
    this.#running = true;
    this.refresh();
  }

  stop() {
    this.#running = false;
    for (const timer of this.#timers.values()) clearInterval(timer);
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
    for (const timer of this.#timers.values()) clearInterval(timer);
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

  #arm(trigger) {
    if (trigger.type === 'schedule') {
      const every = Math.max(1, trigger.schedule.everySec) * 1000;
      const timer = setInterval(() => {
        const bucket = Math.floor(Date.now() / every);
        this.fire(trigger.id, {
          reason: `定时触发（每 ${trigger.schedule.everySec} 秒）`,
          // 同一时间桶只算一次：定时器抖动不会造成两次运行。
          eventKey: `schedule:${trigger.id}:${bucket}`,
          dedupeSec: Math.max(1, trigger.schedule.everySec),
        }).catch(() => { /* fire 自己会记失败 */ });
      }, every);
      // 定时器不该拖住进程退出：这是后台能力，不是主循环。
      timer.unref?.();
      this.#timers.set(trigger.id, timer);
      return;
    }
    if (trigger.type === 'file') {
      for (const target of trigger.files.paths) {
        try {
          const watcher = fs.watch(target, { persistent: false }, (event, filename) => {
            const suffix = filename ? `/${String(filename)}` : '';
            this.fire(trigger.id, {
              reason: `文件变化：${target}${suffix}`,
              // 键里带路径与文件名：同一次保存会连着来好几个事件，
              // 去抖窗口内只算一次。
              eventKey: `file:${trigger.id}:${target}:${String(filename || '')}`,
              dedupeSec: trigger.files.debounceSec,
            }).catch(() => { /* fire 自己会记失败 */ });
          });
          watcher.on('error', (error) => {
            this.#store.recordSkip(trigger.id, {
              reason: `无法监听 ${target}：${error?.message || error}`,
            });
          });
          this.#watchers.set(`${trigger.id}:${target}`, watcher);
        } catch (error) {
          // 路径不存在/无权限：记下来，别让一条烂路径把整个 refresh 打断。
          this.#store.recordSkip(trigger.id, {
            reason: `无法监听 ${target}：${error?.message || error}`,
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
  async fire(id, { reason = '手动触发', eventKey = '', dedupeSec = 60 } = {}) {
    const trigger = this.#store.get(id);
    if (!trigger) throw new HttpError(404, '找不到这个触发器', 'trigger_missing');

    // 1) 去重：同一事件在窗口内只跑一次。放在最前面，因为它最省事也最该先判。
    if (eventKey) {
      const now = Date.now();
      const last = this.#seen.get(eventKey);
      if (last && now - last < Math.max(1, dedupeSec) * 1000) {
        return { skipped: true, reason: '同一事件已在去抖窗口内触发过' };
      }
      this.#seen.set(eventKey, now);
      // 表不能无限长：超过 500 条就丢掉最早的一半。
      if (this.#seen.size > 500) {
        const keys = [...this.#seen.keys()].slice(0, 250);
        for (const key of keys) this.#seen.delete(key);
      }
    }

    // 2) 频率限制：最小间隔 + 每小时次数。两者都读 stats.runs。
    const nowMs = Date.now();
    const lastAt = Date.parse(trigger.stats.lastRunAt || '');
    if (Number.isFinite(lastAt) && trigger.limits.minIntervalSec > 0
      && nowMs - lastAt < trigger.limits.minIntervalSec * 1000) {
      const wait = Math.ceil((trigger.limits.minIntervalSec * 1000 - (nowMs - lastAt)) / 1000);
      const why = `距离上次触发不足 ${trigger.limits.minIntervalSec} 秒，还要等 ${wait} 秒`;
      this.#store.recordSkip(trigger.id, { reason: why });
      return { skipped: true, reason: why };
    }
    const recent = trigger.stats.runs
      .filter((item) => nowMs - Date.parse(item.at) < 3600_000).length;
    if (recent >= trigger.limits.maxRunsPerHour) {
      const why = `一小时内已触发 ${recent} 次，达到上限 ${trigger.limits.maxRunsPerHour}`;
      this.#store.recordSkip(trigger.id, { reason: why });
      return { skipped: true, reason: why };
    }

    // 3) 权限与模板校验：与 HTTP 路由同一个入口（launchWorkflow）。
    //    模板不存在、Harness 被卸掉、项目归档、目录越界都在这里挡住。
    const template = this.#core.workflows?.get?.(trigger.workflowId);
    if (!template) {
      const why = `绑定的模板 ${trigger.workflowId} 已经不存在`;
      this.#store.recordSkip(trigger.id, { reason: why });
      return { skipped: true, reason: why };
    }

    let launched = null;
    try {
      launched = await launchWorkflow(this.#core, template, {
        params: trigger.params,
        projectId: trigger.projectId || undefined,
        cwd: trigger.cwd || undefined,
        harnesses: trigger.harnesses.length ? trigger.harnesses : undefined,
        budget: trigger.budget || undefined,
      });
    } catch (error) {
      const why = error?.message || String(error);
      this.#store.recordSkip(trigger.id, { reason: why });
      // 权限/参数问题不是崩溃：把原因交回调用方，不抛异常（定时器里没人接）。
      return { skipped: true, reason: why, code: error?.code || 'trigger_blocked' };
    }

    this.#store.recordRun(trigger.id, { runId: launched.run.id, reason });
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
   * 盯一次运行的结局，把成功/失败写回触发器。
   *
   * 「支持失败通知」在这个工具里就是这条：触发器列表上直接显示上次的失败原因，
   * 而不是让用户去运行历史里翻。订阅比轮询省事，运行结束就自动解绑。
   */
  #watchOutcome(triggerId, runId) {
    const store = this.#core.store;
    if (typeof store.subscribe !== 'function') return;
    let done = false;
    const off = store.subscribe(runId, (event) => {
      const kind = event?.t;
      if (kind !== 'end' && kind !== 'run' && kind !== 'state') return;
      // 不能在事件回调里直接读运行：`finishRun` 是先写状态事件、后写 note 与
      // endedAt，同步读会拿到「失败但没有原因」。推到下一轮事件循环再取。
      setImmediate(() => {
        if (done) return;
        const run = store.get(runId);
        if (!run || !isTerminal(run.state)) return;
        done = true;
        off();
        this.#unsubs.delete(runId);
        this.#store.recordOutcome(triggerId, {
          runId,
          state: run.state,
          error: run.note || (run.failures || []).map((item) => item.reason).filter(Boolean).join('；'),
        });
      });
    });
    this.#unsubs.set(runId, off);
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
