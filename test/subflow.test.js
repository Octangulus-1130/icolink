/**
 * 子工作流（subflow）的回归测试。
 *
 * 子工作流是「把另一份模板当作一个节点」：展开发生在**启动前**，执行层看到
 * 的仍是一张普通任务图。这样调度器、复核、条件、汇合都不用为它加分支——
 * 代价是展开规则必须写死并且可解释：
 *
 * - 子任务 id 一律加前缀，不能与父图撞名；
 * - 子图的入口任务接父级上游，父级下游等子图的**出口任务**；
 * - 参数按名字复用父级取值，子模板的必填参数没人给就报错；
 * - 只展开一层：子模板里再放子工作流直接拒绝，避免无限展开。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  expandDesign,
  normalizeTemplate,
  renderTemplate,
  validateTemplate,
} from '../src/workflows/schema.js';
import { normalizeGraph, validateGraph } from '../src/task-graph/schema.js';
import { KINDS, connect, nodesToTasks, nodesFromTemplate, validateDraft } from '../public/workflow-model.js';

const HARNESSES = ['workbuddy', 'dsh'];

/** 子模板：两个任务串行。 */
function childTemplate() {
  return normalizeTemplate({
    name: '子流程',
    defaults: { harnesses: ['workbuddy'] },
    params: [{ name: 'topic', label: '主题', type: 'string', required: true, maxLength: 40 }],
    graph: {
      tasks: [
        {
          id: 'x',
          kind: 'agent',
          title: '子-调研 {{topic}}',
          description: '调研 {{topic}}',
          dependencies: [],
        },
        { id: 'y', kind: 'agent', title: '子-成稿', description: '写 {{topic}}', dependencies: ['x'] },
      ],
    },
  });
}

/** 父模板：a → 子工作流 → c。 */
function parentTemplate() {
  return normalizeTemplate({
    name: '父流程',
    defaults: { harnesses: ['workbuddy'] },
    params: [{ name: 'topic', label: '主题', type: 'string', required: true, maxLength: 40 }],
    graph: {
      tasks: [
        { id: 'a', kind: 'agent', title: '准备', description: '准备 {{topic}}', dependencies: [] },
        { id: 's', kind: 'subflow', title: '子流程节点', dependencies: ['a'], templateId: 'wf_abcdefgh' },
        { id: 'c', kind: 'agent', title: '收口', description: '收口', dependencies: ['s'] },
      ],
    },
  });
}

const lookup = (map) => (id) => map[id] || null;

/* ── 文件节点：入口/出口要按可执行任务算 ───────────────── */

/** 子模板：Input → Agent → Output。文件节点只贡献清单，不产生任务。 */
function fileChildTemplate() {
  return normalizeTemplate({
    name: '文件子流程',
    defaults: { harnesses: ['workbuddy'] },
    graph: {
      tasks: [
        { id: 'in', kind: 'input', title: '输入', files: ['data.csv'] },
        {
          id: 'work',
          kind: 'agent',
          title: '处理',
          description: '处理数据',
          dependencies: ['in'],
        },
        {
          id: 'out',
          kind: 'output',
          title: '输出',
          files: ['result.csv'],
          dependencies: ['work'],
        },
      ],
    },
  });
}

function fileParentTemplate({ withUpstream = true } = {}) {
  return normalizeTemplate({
    name: '父流程',
    defaults: { harnesses: ['workbuddy'] },
    graph: {
      tasks: [
        ...(withUpstream
          ? [{ id: 'a', kind: 'agent', title: '准备', description: '准备', dependencies: [] }]
          : []),
        {
          id: 's',
          kind: 'subflow',
          title: '子流程',
          dependencies: withUpstream ? ['a'] : [],
          templateId: 'wf_abcdefgh',
        },
        { id: 'c', kind: 'agent', title: '收口', description: '收口', dependencies: ['s'] },
      ],
    },
  });
}

test('子工作流展开：Input → Agent 的入口是 Agent，父级上游接得到', () => {
  const child = fileChildTemplate();
  child.id = 'wf_abcdefgh';
  const rendered = renderTemplate(fileParentTemplate(), {}, { resolve: lookup({ wf_abcdefgh: child }) });
  assert.equal(rendered.ok, true, rendered.problems?.join('；'));
  const byId = new Map(rendered.graph.tasks.map((task) => [task.id, task]));
  // 入口必须是任务：接到文件节点会变成「输入节点有上游」，那是无意义的。
  assert.deepEqual(byId.get('f1_work').dependencies, ['a']);
  assert.deepEqual(byId.get('c').dependencies, ['f1_work'], '出口是有产出的任务，不是 Output 节点');
  // 文件清单仍然要进描述，否则 Agent 不知道读什么、交什么。
  assert.match(byId.get('f1_work').description, /data\.csv/);
  assert.match(byId.get('f1_work').description, /result\.csv/);
});

test('子工作流展开：Agent → Output 的出口是 Agent，下游不会找不到出口', () => {
  const child = normalizeTemplate({
    name: '带输出',
    defaults: { harnesses: ['workbuddy'] },
    graph: {
      tasks: [
        { id: 'work', kind: 'agent', title: '处理', description: '处理' },
        {
          id: 'out',
          kind: 'output',
          title: '输出',
          files: ['result.csv'],
          dependencies: ['work'],
        },
      ],
    },
  });
  child.id = 'wf_abcdefgh';
  const rendered = renderTemplate(
    fileParentTemplate({ withUpstream: false }),
    {},
    {
      resolve: lookup({ wf_abcdefgh: child }),
    },
  );
  assert.equal(rendered.ok, true, rendered.problems?.join('；'));
  const byId = new Map(rendered.graph.tasks.map((task) => [task.id, task]));
  assert.deepEqual(byId.get('c').dependencies, ['f1_work']);
  assert.match(byId.get('f1_work').description, /result\.csv/);
});

test('子工作流展开：多个文件节点接到同一个 Agent，清单合并且入口/出口仍是它', () => {
  const child = normalizeTemplate({
    name: '多输入',
    defaults: { harnesses: ['workbuddy'] },
    graph: {
      tasks: [
        { id: 'in1', kind: 'input', title: '输入一', files: ['a.csv'] },
        { id: 'in2', kind: 'input', title: '输入二', files: ['b.csv'] },
        {
          id: 'work',
          kind: 'agent',
          title: '合并',
          description: '合并两份输入',
          dependencies: ['in1', 'in2'],
        },
        { id: 'out', kind: 'output', title: '输出', files: ['c.csv'], dependencies: ['work'] },
      ],
    },
  });
  child.id = 'wf_abcdefgh';
  const rendered = renderTemplate(fileParentTemplate(), {}, { resolve: lookup({ wf_abcdefgh: child }) });
  assert.equal(rendered.ok, true, rendered.problems?.join('；'));
  const work = rendered.graph.tasks.find((task) => task.id === 'f1_work');
  assert.deepEqual(work.dependencies, ['a'], '父级上游只接一次，不被两个文件节点放大');
  assert.match(work.description, /a\.csv/);
  assert.match(work.description, /b\.csv/);
  assert.match(work.description, /c\.csv/);
});

test('子工作流展开：只有文件节点、没有任务时明确报错', () => {
  const child = normalizeTemplate({
    name: '只有文件',
    defaults: { harnesses: ['workbuddy'] },
    graph: {
      tasks: [
        { id: 'in', kind: 'input', title: '输入', files: ['a.csv'] },
        { id: 'out', kind: 'output', title: '输出', files: ['b.csv'], dependencies: ['in'] },
      ],
    },
  });
  child.id = 'wf_abcdefgh';
  const rendered = renderTemplate(fileParentTemplate(), {}, { resolve: lookup({ wf_abcdefgh: child }) });
  assert.equal(rendered.ok, false);
  assert.equal(rendered.stage, 'expand');
  assert.match(rendered.problems.join('；'), /没有可执行的任务节点/);
});

/* ── 展开 ─────────────────────────────────────────────── */

test('子工作流展开：子任务加前缀，父级上下游接到子图入口/出口', () => {
  const child = childTemplate();
  child.id = 'wf_abcdefgh';
  const rendered = renderTemplate(
    parentTemplate(),
    { topic: '发布' },
    {
      resolve: lookup({ wf_abcdefgh: child }),
    },
  );

  assert.equal(rendered.ok, true, rendered.problems?.join('；'));
  const byId = new Map(rendered.graph.tasks.map((task) => [task.id, task]));
  assert.equal(byId.size, 4, '父级 2 个任务 + 子级 2 个任务');

  const entry = byId.get('f1_x');
  const exit = byId.get('f1_y');
  const after = byId.get('c');
  assert.ok(entry && exit, '子任务 id 应带 f1_ 前缀');
  assert.deepEqual(entry.dependencies, ['a'], '子图入口要接父级上游');
  assert.deepEqual(after.dependencies, ['f1_y'], '父级下游要等子图出口');
  assert.equal(exit.dependencies.includes('f1_x'), true, '子图内部依赖保留');
  assert.equal(byId.get('a').dependencies.length, 0);
  // 参数替换要真的发生在子模板里，不是原样照搬。
  assert.match(entry.title, /发布/);
});

test('子工作流展开：画布映射把子节点指到它展开出来的全部任务', () => {
  const child = childTemplate();
  child.id = 'wf_abcdefgh';
  const rendered = renderTemplate(
    parentTemplate(),
    { topic: '发布' },
    {
      resolve: lookup({ wf_abcdefgh: child }),
    },
  );
  assert.deepEqual([...rendered.graph.nodeMap.s].sort(), ['f1_x', 'f1_y']);
  // 子节点本身不产生任务，但设计图里仍在——画布要能把它画出来。
  assert.ok(rendered.design.tasks.some((node) => node.kind === 'subflow'));
});

test('子工作流：缺模板、自引用、嵌套都明确报错而不是静默跳过', () => {
  const missing = renderTemplate(parentTemplate(), { topic: 'x' }, { resolve: () => null });
  assert.equal(missing.ok, false);
  assert.match(missing.problems.join('；'), /不存在|找不到/);

  const self = parentTemplate();
  self.id = 'wf_abcdefgh';
  self.graph.tasks.find((node) => node.id === 's').templateId = 'wf_abcdefgh';
  const selfOut = renderTemplate(self, { topic: 'x' }, { resolve: () => self });
  assert.equal(selfOut.ok, false);
  assert.match(selfOut.problems.join('；'), /自己/);

  const nestedChild = childTemplate();
  nestedChild.id = 'wf_abcdefgh';
  nestedChild.graph.tasks.push({
    id: 'z',
    kind: 'subflow',
    title: '再套一层',
    dependencies: ['y'],
    templateId: 'wf_other0001',
  });
  const nested = renderTemplate(
    parentTemplate(),
    { topic: 'x' },
    {
      resolve: lookup({ wf_abcdefgh: nestedChild, wf_other0001: childTemplate() }),
    },
  );
  assert.equal(nested.ok, false);
  assert.match(nested.problems.join('；'), /嵌套|一层/);
});

test('子工作流：子模板的必填参数不能靠父级默认值蒙混过关', () => {
  const child = childTemplate();
  child.id = 'wf_abcdefgh';
  child.params = [{ name: 'audience', label: '读者', type: 'string', required: true }];
  const out = renderTemplate(
    parentTemplate(),
    { topic: 'x' },
    {
      resolve: lookup({ wf_abcdefgh: child }),
    },
  );
  assert.equal(out.ok, false);
  assert.match(out.problems.join('；'), /读者/);
});

test('expandDesign 不碰普通节点：没有子工作流时原样返回', () => {
  const nodes = [{ id: 'a', kind: 'agent', title: 'A', dependencies: [] }];
  const out = expandDesign(nodes);
  assert.equal(out.tasks, nodes);
  assert.deepEqual(out.problems, []);
});

/* ── 校验 ─────────────────────────────────────────────── */

test('校验 subflow：必须选模板、下游只能是任务', () => {
  const noTarget = normalizeTemplate({
    name: '没选模板',
    defaults: { harnesses: ['workbuddy'] },
    graph: {
      tasks: [
        { id: 'a', kind: 'agent', title: 'A', description: 'A' },
        { id: 's', kind: 'subflow', title: '子流程', dependencies: ['a'], templateId: '' },
        { id: 'c', kind: 'agent', title: 'C', description: 'C', dependencies: ['s'] },
      ],
    },
  });
  const verdict = validateTemplate(noTarget, { harnessIds: HARNESSES });
  assert.equal(verdict.ok, false);
  assert.match(verdict.problems.join('；'), /模板/);

  const toVerify = normalizeTemplate({
    name: '接到验证节点',
    defaults: { harnesses: ['workbuddy'] },
    graph: {
      tasks: [
        { id: 'a', kind: 'agent', title: 'A', description: 'A' },
        { id: 's', kind: 'subflow', title: '子流程', dependencies: ['a'], templateId: 'wf_abcdefgh' },
        { id: 'v', kind: 'verify', title: '复核', dependencies: ['s'], assignedHarness: 'dsh' },
      ],
    },
  });
  const second = validateTemplate(toVerify, { harnessIds: HARNESSES });
  assert.equal(second.ok, false);
});

test('校验 subflow：给了模板清单时，引用不存在的模板要被拦住', () => {
  const parent = parentTemplate();
  const verdict = validateTemplate(parent, {
    harnessIds: HARNESSES,
    templateIds: ['wf_other0001'],
  });
  assert.equal(verdict.ok, false);
  assert.match(verdict.problems.join('；'), /wf_abcdefgh/);

  const ok = validateTemplate(parent, {
    harnessIds: HARNESSES,
    templateIds: ['wf_abcdefgh'],
  });
  assert.equal(ok.ok, true, ok.problems?.join('；'));
});

/* ── 画布 ─────────────────────────────────────────────── */

test('画布：subflow 节点带 templateId 往返，不丢选择', () => {
  assert.ok(KINDS.subflow, '画布应认识子工作流节点');
  const nodes = nodesFromTemplate(parentTemplate());
  const node = nodes.find((item) => item.kind === 'subflow');
  assert.equal(node.templateId, 'wf_abcdefgh');

  const task = nodesToTasks(nodes).find((item) => item.kind === 'subflow');
  assert.equal(task.templateId, 'wf_abcdefgh');
});

test('画布自检：子工作流没选模板会报出来，接到自己的上游会成环', () => {
  const nodes = nodesFromTemplate(parentTemplate());
  const node = nodes.find((item) => item.kind === 'subflow');
  node.templateId = '';
  const problems = validateDraft(nodes);
  assert.ok(problems.some((item) => /子工作流/.test(item.message)));

  const fixed = nodesFromTemplate(parentTemplate());
  const connectOut = connect(fixed, 's', 'a', {});
  // s 依赖 a，再把 s 接到 a 就是成环。
  assert.equal(connectOut.ok, false);
});

/* ── 启动路径 ─────────────────────────────────────────── */

test('启动路径真的会展开：模板库是唯一事实来源，缺模板是明确错误', async () => {
  const os = await import('node:os');
  const { prepareWorkflowRun } = await import('../src/workflows/launch.js');

  const child = childTemplate();
  child.id = 'wf_abcdefgh';
  const parent = parentTemplate();
  parent.id = 'wf_parent0001';
  const core = {
    config: {
      mergeHarnesses: () => [{ merged: { id: 'workbuddy' } }],
      settings: { workspaceRoots: [os.tmpdir()], budget: {} },
    },
    projects: { get: () => null },
    workflows: { get: (id) => (id === 'wf_abcdefgh' ? child : null) },
  };

  const prepared = prepareWorkflowRun(core, parent, { params: { topic: '联调' } });
  const ids = prepared.graph.tasks.map((task) => task.id).sort();
  assert.deepEqual(ids, ['a', 'c', 'f1_x', 'f1_y'], '启动入参里必须已是展开后的图');
  assert.match(prepared.graph.tasks.find((task) => task.id === 'f1_x').title, /联调/);

  // 模板被删掉之后，同一份父模板不能再跑起来——不能静默少跑一个子流程。
  const broken = { ...core, workflows: { get: () => null } };
  assert.throws(
    () => prepareWorkflowRun(broken, parent, { params: { topic: '联调' } }),
    (error) => error.code === 'workflow_subflow_invalid' && /不存在/.test(error.message),
  );
});

test('设计图落盘保留模板引用：跑完再存为模板不会变成「没选模板」', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { Store } = await import('../src/store.js');

  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-subflow-')));
  try {
    const file = path.join(dir, 'runs.json');
    const store = new Store(file);
    const run = store.createRun({
      prompt: '带子流程',
      mode: 'lead',
      cwd: dir,
      harnessIds: ['a'],
      graph: { tasks: [{ id: 'a', title: 'A', status: 'PENDING' }] },
      design: {
        tasks: [
          { id: 'a', kind: 'agent', title: 'A' },
          {
            id: 's',
            kind: 'subflow',
            title: '子流程',
            dependencies: ['a'],
            templateId: 'wf_abcdefgh',
          },
        ],
      },
    });
    store.persist();
    const node = new Store(file).get(run.id).design.tasks.find((item) => item.kind === 'subflow');
    assert.equal(node.templateId, 'wf_abcdefgh');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ── 复审补充：条件引用与 id 撞名 ───────────────────────── */

/** 父模板：a → 子工作流（子图 a 的框架）→ c。 */
function parentRef() {
  return normalizeTemplate({
    name: '父流程',
    defaults: { harnesses: ['workbuddy'] },
    graph: {
      tasks: [
        { id: 'a', kind: 'agent', title: '准备', description: '准备' },
        { id: 's', kind: 'subflow', title: '子流程', dependencies: ['a'], templateId: 'wf_abcdefgh' },
        { id: 'c', kind: 'agent', title: '收口', description: '收口', dependencies: ['s'] },
      ],
    },
  });
}

test('子工作流展开：子模板的直接条件（when.ref）跟着改名，展开图能过校验', () => {
  const child = normalizeTemplate({
    name: '带条件的子流程',
    defaults: { harnesses: ['workbuddy'] },
    graph: {
      tasks: [
        { id: 'x', kind: 'agent', title: 'X', description: 'x' },
        {
          id: 'y',
          kind: 'agent',
          title: 'Y',
          description: 'y',
          dependencies: ['x'],
          when: { ref: 'x', op: 'contains', value: 'ok' },
        },
      ],
    },
  });
  child.id = 'wf_abcdefgh';

  const out = renderTemplate(parentRef(), {}, { resolve: lookup({ wf_abcdefgh: child }) });
  assert.equal(out.ok, true, out.problems?.join('；'));
  const y = out.graph.tasks.find((task) => task.id === 'f1_y');
  assert.deepEqual(
    y.when,
    { ref: 'f1_x', op: 'contains', value: 'ok', negate: false },
    'when.ref 必须指向改名后的上游，否则启动校验直接失败',
  );

  const verdict = validateGraph(normalizeGraph(out.graph));
  assert.equal(verdict.ok, true, verdict.problems?.join('；'));
});

test('子工作流展开：父图已有 f1_x 时换一个前缀，不产生重复 id', () => {
  const child = normalizeTemplate({
    name: '子流程',
    defaults: { harnesses: ['workbuddy'] },
    graph: { tasks: [{ id: 'x', kind: 'agent', title: '子X', description: 'x' }] },
  });
  child.id = 'wf_abcdefgh';

  const parent = parentRef();
  // 手工写/导入的模板可以叫任何合法 id：f1_x 正好会被默认前缀撞上。
  parent.graph.tasks.push({ id: 'f1_x', kind: 'agent', title: '撞名任务', description: 'p' });

  const out = renderTemplate(parent, {}, { resolve: lookup({ wf_abcdefgh: child }) });
  assert.equal(out.ok, true, out.problems?.join('；'));
  const ids = out.graph.tasks.map((task) => task.id);
  assert.equal(new Set(ids).size, ids.length, `展开后出现重复 id：${ids.join('、')}`);
  assert.ok(ids.includes('f2_x'), '撞名时应顺延到下一个前缀');
});

/* ── 复审补充：保存时就按展开后的整图校验 ───────────────── */

test('保存时展开校验：子图撑过 32 个任务会被拒，正常大小照常保存', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { WorkflowStore } = await import('../src/workflows/store.js');

  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-subflow-save-')));
  try {
    const store = new WorkflowStore(path.join(dir, 'workflows.json'));
    const chain = (count) =>
      Array.from({ length: count }, (_, index) => ({
        id: `t${index + 1}`,
        kind: 'agent',
        title: `T${index + 1}`,
        description: `第 ${index + 1} 步`,
        dependencies: index ? [`t${index}`] : [],
      }));
    const templateOf = (name, childId) =>
      normalizeTemplate({
        name,
        defaults: { harnesses: ['workbuddy'] },
        graph: {
          tasks: [
            { id: 's1', kind: 'subflow', title: 'S1', templateId: childId },
            { id: 's2', kind: 'subflow', title: 'S2', templateId: childId },
            { id: 'c1', kind: 'agent', title: 'C1', description: '收口 A', dependencies: ['s1'] },
            { id: 'c2', kind: 'agent', title: 'C2', description: '收口 B', dependencies: ['s2'] },
          ],
        },
      });

    const small = store.create(
      normalizeTemplate({
        name: '小子图',
        defaults: { harnesses: ['workbuddy'] },
        graph: { tasks: chain(2) },
      }),
      { harnessIds: HARNESSES },
    );
    assert.equal(small.ok, true, small.error);
    const fine = store.create(templateOf('两个小子图', small.workflow.id), { harnessIds: HARNESSES });
    assert.equal(fine.ok, true, fine.error);

    const big = store.create(
      normalizeTemplate({
        name: '大子图',
        defaults: { harnesses: ['workbuddy'] },
        graph: { tasks: chain(20) },
      }),
      { harnessIds: HARNESSES },
    );
    assert.equal(big.ok, true, big.error);
    const tooBig = store.create(templateOf('两个大子图', big.workflow.id), { harnessIds: HARNESSES });
    assert.equal(tooBig.ok, false, '两个 20 任务的子图展开后 42 个任务，保存时就该拒');
    assert.match(String(tooBig.error), /上限|数量/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
