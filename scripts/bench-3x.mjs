#!/usr/bin/env node
/**
 * 3.x 新/热路径离线有界微基准（不联网、不启动 Harness、不调用模型、不读写用户数据）。
 *
 * 用法：
 *   node scripts/bench-3x.mjs [--out docs/evidence/3x-performance-2027-01-02.json] [--quiet]
 *
 * 只记录本机实测的迭代/平均毫秒/峰值内存；不内置任何通过阈值，结果由门禁报告如实解读。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { boundGraphView, buildGraphView, graphViewBytes } from '../src/graph-view.js';
import { assignHarness } from '../src/task-graph/assign.js';
import { buildCalibration } from '../src/harness-score/calibration.js';
import { buildTimeline } from '../src/timeline.js';
import { buildCompareMatrix } from '../src/run-compare-matrix.js';
import { buildEvalReport } from '../src/eval-lab/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const ISO = '2027-01-02T00:00:00.000Z';
const NOW = Date.parse(ISO);

function argValue(argv, name, fallback = '') {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
}

function profile(entries) {
  const out = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value === false) out[key] = { value: false, source: 'declared' };
    else if (value === null) out[key] = { value: null, source: 'unknown' };
    else out[key] = { value: true, source: value };
  }
  return { entries: out };
}

function makeGraphRun(nodeCount = 32) {
  const tasks = [];
  const steps = [];
  for (let i = 0; i < nodeCount; i += 1) {
    const id = `t${String(i + 1).padStart(2, '0')}`;
    const dependencies = [];
    if (i > 0) dependencies.push(`t${String(i).padStart(2, '0')}`);
    if (i > 3 && i % 4 === 0) dependencies.push(`t${String(i - 2).padStart(2, '0')}`);
    const harness = i % 3 === 0 ? 'codex' : i % 3 === 1 ? 'opencode' : 'workbuddy';
    tasks.push({
      id,
      title: `任务 ${i + 1}`,
      status: i % 11 === 0 ? 'FAILED' : 'COMPLETED',
      assignedHarness: harness,
      dependencies,
      attempts: 1,
      artifacts: [`out/${id}.md`],
      reviews:
        i % 5 === 0
          ? [{ revision: 0, status: 'PASS', independenceOk: true, reviewerHarnessId: 'opencode' }]
          : [],
    });
    steps.push({
      id: `stp_${String(i + 1).padStart(2, '0')}`,
      harnessId: harness,
      name: harness,
      role: i % 5 === 0 ? 'checker' : 'maker',
      attempt: 1,
      round: 1,
      label: `步骤 ${i + 1}`,
      taskId: id,
      deliverable: i % 5 !== 0,
      state: i % 11 === 0 ? 'FAILED' : 'COMPLETED',
      durationMs: 1000 + i * 100,
    });
  }
  const events = [];
  for (let i = 0; i < 60; i += 1) {
    events.push({
      seq: i + 1,
      t: i % 3 === 0 ? 'run' : i % 3 === 1 ? 'step' : 'note',
      at: new Date(NOW - (60 - i) * 1000).toISOString(),
      code: i % 3 === 1 ? 'step.end' : 'run.tick',
      taskId: `t${String((i % nodeCount) + 1).padStart(2, '0')}`,
    });
  }
  return {
    id: 'run_bench3x0001',
    threadId: 'run_bench3x0001',
    prompt: '基准任务',
    mode: 'lead',
    state: 'COMPLETED',
    outcome: 'partial',
    harnessIds: ['codex', 'opencode', 'workbuddy'],
    projectId: 'prj_bench00001',
    cwd: 'workspace',
    createdAt: ISO,
    updatedAt: ISO,
    startedAt: ISO,
    endedAt: ISO,
    steps,
    events,
    graph: { tasks, ok: false, progress: { completed: 29, failed: 3, total: nodeCount } },
    artifacts: [],
    synthesis: { output: '汇总' },
  };
}

function makeCompareRuns() {
  const base = makeGraphRun(16);
  const runs = [];
  for (let i = 0; i < 4; i += 1) {
    runs.push({
      ...base,
      id: `run_bench3x${String(i + 1001)}`,
      createdAt: ISO,
      startedAt: ISO,
      endedAt: '2027-01-02T00:01:00.000Z',
      state: i === 3 ? 'FAILED' : 'COMPLETED',
      outcome: i === 3 ? 'partial' : 'ok',
      prompt: `基准任务 ${i}`,
      steps: base.steps.map((step, idx) => ({
        ...step,
        id: `stp_${i}_${idx}`,
        harnessId: (i + idx) % 2 === 0 ? 'codex' : 'opencode',
        durationMs: 1000 + i * 300 + idx * 50,
        output: '有界摘要',
      })),
      graph: {
        ...base.graph,
        tasks: base.graph.tasks.map((task) => ({
          ...task,
          assignedHarness: i % 2 === 0 ? task.assignedHarness : 'opencode',
        })),
      },
    });
  }
  return runs;
}

function makeCalibrationRuns(count = 24) {
  const runs = [];
  for (let i = 0; i < count; i += 1) {
    const harness = i % 3 === 0 ? 'codex' : i % 3 === 1 ? 'opencode' : 'workbuddy';
    const taskId = `t${i}`;
    const completed = i % 8 !== 7;
    runs.push({
      id: `run_benchcal${String(i).padStart(4, '0')}`,
      kind: 'run',
      mode: 'lead',
      state: completed ? 'COMPLETED' : 'FAILED',
      outcome: completed ? 'ok' : 'partial',
      projectId: 'prj_bench00001',
      createdAt: new Date(NOW - (i + 1) * 3600_000).toISOString(),
      updatedAt: new Date(NOW - (i + 1) * 3600_000 + 60_000).toISOString(),
      endedAt: new Date(NOW - (i + 1) * 3600_000 + 60_000).toISOString(),
      graph: {
        tasks: [
          {
            id: taskId,
            status: completed ? 'COMPLETED' : 'FAILED',
            assignedHarness: harness,
            requires: ['coding'],
            attempts: 1,
            reviews: completed
              ? [{ status: 'PASS', independenceOk: true, reviewerHarnessId: 'opencode' }]
              : [],
            artifacts: ['out.md'],
            expectedOutput: ['out.md'],
            history: [],
            assignmentAudit: [
              {
                taskId,
                bucket: 'coding|lead|maker',
                role: 'maker',
                policyVersion: '1.0-batch1',
                at: new Date(NOW - (i + 1) * 3600_000).toISOString(),
                override: '',
                chosen: harness,
                exploration: i % 6 === 0,
                reasonCode: i % 6 === 0 ? 'exploration_sample' : '',
                candidateCount: 3,
                rejectedCount: 0,
                fallbackFrom: '',
                candidates: [],
              },
            ],
          },
        ],
      },
      steps: [
        {
          id: `stp_${i}`,
          harnessId: harness,
          taskId,
          role: 'maker',
          deliverable: true,
          state: completed ? 'COMPLETED' : 'FAILED',
          output: '有界摘要',
          durationMs: 1200 + i * 25,
          usage: {
            tokens: 100 + i * 3,
            ...(i % 4 === 3 ? {} : { costUsd: 0.01 + i * 0.001 }),
            tokensSource: 'measured',
            ...(i % 4 === 3 ? { costSource: 'unknown' } : { costSource: 'measured' }),
          },
        },
      ],
      quality: { verdict: completed ? 'ok' : 'attention' },
      citations: [{ valid: true }],
      userDecision: { decision: 'accepted' },
    });
  }
  return runs;
}

const CANDIDATES = [
  { id: 'codex', name: 'Codex' },
  { id: 'opencode', name: 'OpenCode' },
  { id: 'workbuddy', name: 'WorkBuddy' },
  { id: 'dsh', name: 'DeepSeek Harness' },
];

const PROFILES = {
  codex: profile({ coding: 'probe', tools: 'probe', jsonOutput: 'declared' }),
  opencode: profile({ coding: 'probe', tools: 'declared', jsonOutput: 'declared' }),
  workbuddy: profile({ coding: 'declared', tools: 'declared', jsonOutput: 'declared' }),
  dsh: profile({ coding: 'declared', tools: 'declared', jsonOutput: 'declared' }),
};

const ASSIST_OPTIONS = {
  profiles: PROFILES,
  load: { codex: 1, opencode: 0, workbuddy: 2, dsh: 0 },
  history: { codex: { total: 12, ok: 10 }, opencode: { total: 8, ok: 7 } },
  scores: {
    codex: { confidence: 'stable', scoreLower: 61, score: 68, nEff: 14 },
    opencode: { confidence: 'preliminary', scoreLower: 57, score: 59, nEff: 6 },
    workbuddy: { confidence: 'insufficient', scoreLower: 50, score: 52, nEff: 2 },
    dsh: { confidence: 'stable', scoreLower: 54, score: 55, nEff: 11 },
  },
  scoring: { enabled: true, assignInfluence: 'assist' },
};

const EXPLORATION_OPTIONS = {
  profiles: PROFILES,
  load: {},
  history: {},
  scores: {
    codex: { confidence: 'stable', scoreLower: 55, score: 56, nEff: 12 },
    opencode: { confidence: 'stable', scoreLower: 52, score: 54, nEff: 12 },
    workbuddy: { confidence: 'stable', scoreLower: 49, score: 50, nEff: 3 },
    dsh: { confidence: 'stable', scoreLower: 48, score: 49, nEff: 3 },
  },
  scoring: { enabled: true, assignInfluence: 'assist' },
  explorationRate: 1,
  random: () => 0.42,
};

function bench(label, fn, { iterations, warmup = 50 }) {
  for (let i = 0; i < warmup; i += 1) fn(i);
  let peakRss = process.memoryUsage().rss;
  let peakHeap = process.memoryUsage().heapUsed;
  const started = performance.now();
  for (let i = 0; i < iterations; i += 1) {
    fn(i);
    if (i % 50 === 49) {
      const usage = process.memoryUsage();
      if (usage.rss > peakRss) peakRss = usage.rss;
      if (usage.heapUsed > peakHeap) peakHeap = usage.heapUsed;
    }
  }
  const totalMs = performance.now() - started;
  const finalUsage = process.memoryUsage();
  if (finalUsage.rss > peakRss) peakRss = finalUsage.rss;
  if (finalUsage.heapUsed > peakHeap) peakHeap = finalUsage.heapUsed;
  return {
    label,
    iterations,
    warmup,
    totalMs: Math.round(totalMs * 100) / 100,
    avgMs: Math.round((totalMs / iterations) * 1e6) / 1e6,
    opsPerSec: Math.round((iterations / totalMs) * 1000 * 100) / 100,
    peakRssMb: Math.round((peakRss / 1024 / 1024) * 100) / 100,
    peakHeapUsedMb: Math.round((peakHeap / 1024 / 1024) * 100) / 100,
  };
}

function main() {
  const argv = process.argv.slice(2);
  const outFile = argValue(argv, 'out', '');
  const quiet = argv.includes('--quiet');

  const graphRun = makeGraphRun(32);
  const view = buildGraphView(graphRun);
  const viewBytes = graphViewBytes(view);
  const calibrationRuns = makeCalibrationRuns(24);
  const compareRuns = makeCompareRuns();
  const fixturePath = path.join(ROOT, 'docs', 'evals', 'example-fixture.json');
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

  const benchmarks = [];
  benchmarks.push(
    bench('buildGraphView(32 nodes)', () => buildGraphView(graphRun), { iterations: 1500, warmup: 50 }),
  );
  benchmarks.push(
    bench('boundGraphView(32 nodes)', () => boundGraphView(view), { iterations: 2000, warmup: 100 }),
  );
  benchmarks.push(
    bench(
      'assignHarness(assist, 4 candidates)',
      () => assignHarness({ requires: ['coding', 'tools'] }, CANDIDATES, ASSIST_OPTIONS),
      {
        iterations: 20000,
        warmup: 200,
      },
    ),
  );
  benchmarks.push(
    bench(
      'assignHarness(exploration sample, 4 candidates)',
      () => assignHarness({ requires: ['coding'] }, CANDIDATES, EXPLORATION_OPTIONS),
      {
        iterations: 20000,
        warmup: 200,
      },
    ),
  );
  benchmarks.push(
    bench(
      'buildCalibration(24 synthetic runs)',
      () => buildCalibration(calibrationRuns, { now: NOW, days: 30 }),
      {
        iterations: 80,
        warmup: 10,
      },
    ),
  );
  benchmarks.push(
    bench(
      'buildTimeline(32 tasks / 32 steps / 60 events)',
      () => buildTimeline(graphRun, { knowledge: [] }),
      {
        iterations: 500,
        warmup: 20,
      },
    ),
  );
  benchmarks.push(
    bench('buildCompareMatrix(4 runs)', () => buildCompareMatrix(compareRuns), {
      iterations: 300,
      warmup: 20,
    }),
  );
  benchmarks.push(
    bench(
      'buildEvalReport(example fixture 72 results)',
      () => buildEvalReport({ dataset: fixture, now: NOW }),
      {
        iterations: 30,
        warmup: 5,
      },
    ),
  );

  const cpu = os.cpus()?.[0]?.model || '';
  const output = {
    generatedAt: new Date().toISOString(),
    command: 'node scripts/bench-3x.mjs',
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpu: cpu.slice(0, 120),
    offline: true,
    modelCalls: false,
    notes: '离线有界微基准：合成输入，不联网/不启动 Harness/不调用模型；无内置通过阈值，仅记录本机实测。',
    fixtures: {
      graphView: {
        nodes: view.counts?.total ?? view.nodes?.length ?? 0,
        edges: view.edges?.length ?? 0,
        bytes: viewBytes,
        boundedBytes: graphViewBytes(boundGraphView(view)),
      },
      calibrationRuns: calibrationRuns.length,
      timelineTasks: graphRun.graph.tasks.length,
      timelineSteps: graphRun.steps.length,
      timelineEvents: graphRun.events.length,
      compareRuns: compareRuns.length,
      evalResults: Array.isArray(fixture.results) ? fixture.results.length : 0,
    },
    benchmarks,
  };

  const text = `${JSON.stringify(output, null, 2)}\n`;
  if (outFile) {
    const target = path.resolve(ROOT, outFile);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
  if (!quiet) process.stdout.write(text);
}

main();
