import test from 'node:test';
import assert from 'node:assert/strict';

import { ENTRY_TYPES, KnowledgeSpace, STAGE, VERIFICATION } from '../src/knowledge.js';

/** 每次 +1 秒的时钟：时间字段要能区分先后，否则排序断言没有意义。 */
function clock(start = Date.parse('2026-12-07T10:00:00Z')) {
  let now = start;
  return {
    now: () => now,
    tick: () => {
      now += 1000;
      return now;
    },
  };
}

test('O-209 五类条目都能建，字段齐全', () => {
  const space = new KnowledgeSpace();
  for (const type of Object.values(ENTRY_TYPES)) {
    const entry = space.add({ type, content: `${type} 的内容`, sourceHarness: 'codex', sourceTask: 't1' });
    assert.ok(entry, `${type} 应该能建`);
    assert.match(entry.id, /^knowledge-\d{3}$/, '每条都要有唯一 ID');
    assert.equal(entry.sourceHarness, 'codex');
    assert.equal(entry.sourceTask, 't1');
    assert.equal(entry.verification, VERIFICATION.PENDING, '新建默认是待验证');
    assert.equal(entry.stage, STAGE.DRAFT, '新建默认是草稿');
    assert.equal(entry.createdAt, entry.updatedAt);
    assert.deepEqual(entry.references, []);
  }
  assert.equal(space.size, 5);
});

test('O-209 空内容与未知类型不会被当成有效条目', () => {
  const space = new KnowledgeSpace();
  assert.equal(space.add({ content: '   ' }), null);
  const entry = space.add({ type: '瞎写', content: '有内容' });
  assert.equal(entry.type, ENTRY_TYPES.FACT, '未知类型回落成事实，而不是原样保留');
});

test('O-209 修改会更新时间，验证与阶段联动', () => {
  const c = clock();
  const space = new KnowledgeSpace({ now: c.now });
  const entry = space.add({ content: '项目用 Electron' });
  c.tick();
  const verified = space.verify(entry.id, { verdict: VERIFICATION.VERIFIED, by: 'lead' });
  assert.equal(verified.verification, VERIFICATION.VERIFIED);
  assert.equal(verified.stage, STAGE.CONFIRMED, '验证通过即确认');
  assert.ok(verified.updatedAt > verified.createdAt, '改过就要有新的时间戳');
  assert.equal(verified.verifiedBy, 'lead');

  const disputed = space.verify(entry.id, { verdict: VERIFICATION.DISPUTED });
  assert.equal(disputed.stage, STAGE.DRAFT, '有争议的条目不能同时是已确认');
  assert.equal(space.verify(entry.id, { verdict: VERIFICATION.PENDING }), null, '不能手动退回未验证');
  assert.equal(space.verify('knowledge-999', {}), null);
});

test('O-209 引用记账按人去重', () => {
  const c = clock();
  const space = new KnowledgeSpace({ now: c.now });
  const entry = space.add({ content: '接口在 /api/state' });
  c.tick();
  space.cite(entry.id, { by: 'claude' });
  space.cite(entry.id, { by: 'claude' });
  space.cite(entry.id, { by: 'codex' });
  assert.equal(entry.references.length, 2, '同一个人反复引用只记一次');
  assert.equal(entry.references[0].by, 'claude');
  assert.equal(entry.references[1].by, 'codex');
});

test('O-209 从输出里收下 Agent 提交的条目，来源写清楚', () => {
  const space = new KnowledgeSpace();
  const output = [
    '我查了一下，结论如下。',
    '```knowledge',
    '{"type":"fact","content":"项目用 Electron 管理窗口"}',
    'conclusion: 现有目录结构可以直接扩展',
    '```',
    '以上。',
  ].join('\n');
  const { added, problems } = space.collect(output, { sourceHarness: 'codex', sourceTask: 'task-001' });
  assert.equal(added.length, 2);
  assert.deepEqual(problems, []);
  assert.equal(added[0].type, 'fact');
  assert.equal(added[1].type, 'conclusion');
  assert.equal(added[1].sourceTask, 'task-001');
  assert.equal(added[0].verification, VERIFICATION.PENDING, '提交的内容不能自带「已验证」');
  assert.equal(added[0].stage, STAGE.DRAFT);
});

test('O-209 解析不了的提交要报出来，不能静默丢弃', () => {
  const space = new KnowledgeSpace();
  const { added, problems } = space.collect('```knowledge\n这一行不是条目\n```');
  assert.equal(added.length, 0);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /无法解析/);
});

test('O-209 引用能自动记账，未知 ID 被忽略', () => {
  const space = new KnowledgeSpace();
  const entry = space.add({ content: '用 jose 库校验 JWT' });
  const used = space.collectCitations(`按 @${entry.id} 的说法实现。另见 @knowledge-999。`, { by: 'claude' });
  assert.deepEqual(used, [entry.id]);
  assert.equal(entry.references[0].by, 'claude');
});

test('O-209 摘要优先给有争议与已确认的条目，草稿有标记', () => {
  const c = clock();
  const space = new KnowledgeSpace({ now: c.now });
  const draft = space.add({ content: '也许是缓存的问题' });
  const confirmed = space.add({ content: '构建命令是 npm run build' });
  space.verify(confirmed.id, { verdict: VERIFICATION.VERIFIED });
  c.tick();
  const contested = space.add({ content: '端口默认是 5173' });
  space.verify(contested.id, { verdict: VERIFICATION.DISPUTED });

  const brief = space.brief();
  assert.match(brief, /可直接引用/);
  // 有争议的排最前，其次已确认，草稿最后。
  assert.ok(brief.indexOf(contested.id) < brief.indexOf(confirmed.id));
  assert.ok(brief.indexOf(confirmed.id) < brief.indexOf(draft.id));
  assert.match(brief, /有争议/);
  assert.match(brief, /（草稿）/);
  assert.match(brief, /@条目ID/, '要告诉 Agent 怎么写引用');
});

test('O-209 空空间不产生摘要，避免给 prompt 塞空标题', () => {
  const space = new KnowledgeSpace();
  assert.equal(space.brief(), '');
});

test('O-209 按类型 / 阶段 / 任务筛选，快照带统计', () => {
  const space = new KnowledgeSpace();
  const a = space.add({ type: 'failure', content: '这条路走不通：沙箱不给网络', sourceTask: 't1' });
  space.add({ type: 'question', content: '要不要支持 Windows？', sourceTask: 't2' });
  space.verify(a.id, { verdict: VERIFICATION.DISPUTED });

  assert.equal(space.list({ type: 'failure' }).length, 1);
  assert.equal(space.list({ task: 't2' }).length, 1);
  assert.equal(space.list({ stage: STAGE.CONFIRMED }).length, 0);
  assert.equal(space.list({ verification: VERIFICATION.DISPUTED }).length, 1);

  const snapshot = space.toJSON();
  assert.equal(snapshot.counts.total, 2);
  assert.equal(snapshot.counts.disputed, 1);
  assert.equal(snapshot.entries.length, 2);
});
