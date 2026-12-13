import test from 'node:test';
import assert from 'node:assert/strict';

import { activeRunsOf, cancelActiveRuns } from '../desktop/quit.js';

/**
 * 这一组测的是「关窗会不会真的取消运行」。
 *
 * 原来的实现读 `run.status`——记录里只有 `state`（大写），过滤结果恒为空，
 * 关窗一条都没取消。这类 bug 不报错、不崩溃，只是安静地什么都不做，
 * 所以这里钉住判据本身。
 */

const run = (id, state, extra = {}) => ({ id, state, ...extra });

test('关窗收尾：只挑没结束的运行，判据是 state', () => {
  const runs = [
    run('run_a', 'RUNNING'),
    run('run_b', 'QUEUED'),
    run('run_c', 'COMPLETED'),
    run('run_d', 'FAILED'),
    run('run_e', 'PENDING'),
  ];
  assert.deepEqual(
    activeRunsOf(runs).map((item) => item.id),
    ['run_a', 'run_b', 'run_e'],
  );
});

test('关窗收尾：没有 state 的记录不会被误当成活跃运行', () => {
  // 旧记录带的是 status；拿它判断会得出「在跑」，但那条运行其实早结束了。
  const runs = [{ id: 'run_x', status: 'running' }, null, {}, run('run_y', 'RUNNING')];
  assert.deepEqual(
    activeRunsOf(runs).map((item) => item.id),
    ['run_y'],
  );
});

test('关窗收尾：非数组/空值不抛错', () => {
  assert.deepEqual(activeRunsOf(null), []);
  assert.deepEqual(activeRunsOf(undefined), []);
  assert.deepEqual(activeRunsOf('nope'), []);
});

test('关窗收尾：逐条取消，单条失败不影响其它', () => {
  const cancelled = [];
  const orchestrator = {
    cancel(id) {
      if (id === 'run_locked') throw new Error('这次运行由另一个 icolink 进程持有');
      cancelled.push(id);
    },
  };
  const { active, failed } = cancelActiveRuns(orchestrator, [
    run('run_locked', 'RUNNING'),
    run('run_ok', 'RUNNING'),
    run('run_done', 'COMPLETED'),
  ]);
  assert.equal(active.length, 2, '终态的不参与取消');
  assert.deepEqual(cancelled, ['run_ok'], '第一条抛错不能吃掉第二条');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].id, 'run_locked');
  assert.match(failed[0].error, /另一个 icolink 进程/);
});

test('关窗收尾：没有编排层时安静返回', () => {
  const { active, failed } = cancelActiveRuns(null, [run('run_a', 'RUNNING')]);
  assert.equal(active.length, 1);
  assert.deepEqual(failed, []);
});
