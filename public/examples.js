/**
 * 内置示例模板（UI-06）。
 *
 * 新装用户的工作流侧栏是空的，画布也空着——「从零画一张图」对第一次用的人
 * 门槛太高。这里给三份可以立刻跑的小图，点一下 POST 成真正的模板再打开，
 * 不往用户的数据目录里预埋任何东西。
 *
 * 只存设计图与中英双语文案；节点位置由编辑器自动布局，不在这里写死坐标。
 */

export const WORKFLOW_EXAMPLES = [
  {
    id: 'parallel-review',
    name: { zh: '并行评审', en: 'Parallel review' },
    description: {
      zh: '两个执行者各写一版方案，全部完成后由第三个执行者合并结论。',
      en: 'Two agents draft in parallel, then a third merges the result.',
    },
    graph: {
      tasks: [
        {
          id: 'a',
          kind: 'agent',
          title: '方案 A',
          titleEn: 'Option A',
          description: '独立完成一版方案，写清取舍与风险。',
          descriptionEn: 'Draft one option independently; state the tradeoffs and risks.',
        },
        {
          id: 'b',
          kind: 'agent',
          title: '方案 B',
          titleEn: 'Option B',
          description: '独立完成另一版方案，尽量与方案 A 走不同思路。',
          descriptionEn: 'Draft a second option, deliberately taking a different angle from Option A.',
        },
        {
          id: 'j',
          kind: 'join',
          title: '两版都完成',
          titleEn: 'Both options done',
          dependencies: ['a', 'b'],
          joinMode: 'all',
        },
        {
          id: 'c',
          kind: 'agent',
          title: '合并结论',
          titleEn: 'Merge the conclusions',
          description: '对比两版方案，列出共同点、差异与最终建议。',
          descriptionEn:
            'Compare the two options and list the common ground, differences, and final recommendation.',
          dependencies: ['j'],
        },
      ],
    },
  },
  {
    id: 'verify-loop',
    name: { zh: '做完再验一遍', en: 'Build, then verify' },
    description: {
      zh: '执行者产出结果，独立验证者复核；不通过会带着意见返工。',
      en: 'An agent produces a result and an independent verifier reviews it, sending it back with notes when needed.',
    },
    graph: {
      tasks: [
        {
          id: 'x',
          kind: 'agent',
          title: '完成任务',
          titleEn: 'Do the work',
          description: '按指令完成工作，并把关键结论写清楚。',
          descriptionEn: 'Complete the task as instructed and write down the key conclusions.',
        },
        {
          id: 'v',
          kind: 'verify',
          title: '独立复核',
          titleEn: 'Independent review',
          description: '检查结果是否完整、是否有事实错误；不通过时写清要改什么。',
          descriptionEn:
            'Check the result for completeness and factual errors; if it fails, say exactly what to change.',
          dependencies: ['x'],
        },
        {
          id: 'z',
          kind: 'agent',
          title: '收口',
          titleEn: 'Final pass',
          description: '按复核意见修正，输出最终版本。',
          descriptionEn: 'Apply the review notes and produce the final version.',
          dependencies: ['v'],
        },
      ],
    },
  },
  {
    id: 'conditional',
    name: { zh: '带条件的分支', en: 'Conditional branch' },
    description: {
      zh: '先审查；输出包含「通过」时走发布，否则走返工。',
      en: 'Review first: publish when the output contains "pass", otherwise rework.',
    },
    graph: {
      tasks: [
        {
          id: 'r',
          kind: 'agent',
          title: '审查',
          titleEn: 'Review',
          description: '检查当前改动，最后一行明确写「通过」或「不通过」。',
          descriptionEn: 'Inspect the current change and end with an explicit "pass" or "fail" line.',
        },
        {
          id: 'c',
          kind: 'condition',
          title: '通过了吗',
          titleEn: 'Did it pass?',
          dependencies: ['r'],
          condition: { op: 'contains', value: '通过' },
        },
        {
          id: 'p',
          kind: 'agent',
          title: '发布',
          titleEn: 'Publish',
          description: '按审查结论完成发布前检查。',
          descriptionEn: 'Run the pre-publish checks based on the review verdict.',
          dependencies: ['c'],
          branch: { ref: 'c', matches: true },
        },
        {
          id: 'f',
          kind: 'agent',
          title: '返工',
          titleEn: 'Rework',
          description: '按审查意见修正，并说明改了什么。',
          descriptionEn: 'Apply the review notes and explain what changed.',
          dependencies: ['c'],
          branch: { ref: 'c', matches: false },
        },
      ],
    },
  },
];

/** 按界面语言取示例的名字/说明；未知语言回中文，不返回空串。 */
export function exampleText(example, locale = 'zh') {
  const pick = (value) => (value && (value[locale] || value.zh)) || '';
  return {
    name: pick(example?.name),
    description: pick(example?.description),
  };
}

/**
 * 生成可提交的图：验证节点必须写明「由谁验证」，而示例不该绑定某台机器的
 * Harness ID。创建时用本机第一个可用执行者补上；没有就留空，交给服务端报错。
 * 英文界面取 titleEn / descriptionEn，节点正文不会在英文界面里残留中文。
 */
export function prepareExampleGraph(example, harnessId = '', locale = 'zh') {
  const tasks = (example?.graph?.tasks || []).map((task) => {
    const copy = { ...task };
    if (locale === 'en') {
      if (copy.titleEn) copy.title = copy.titleEn;
      if (copy.descriptionEn) copy.description = copy.descriptionEn;
    }
    delete copy.titleEn;
    delete copy.descriptionEn;
    if (copy.kind === 'verify' && !copy.assignedHarness && harnessId) {
      copy.assignedHarness = harnessId;
    }
    return copy;
  });
  return { tasks };
}
