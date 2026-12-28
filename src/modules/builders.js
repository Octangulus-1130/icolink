/**
 * 模组 builder：纯函数，不读盘、不发网络、不调用模型。
 * 产物是 Draft 设计节点片段（复合块或基础节点），由注册表统一加前缀。
 */

/* eslint-disable complexity -- 模组 builder 按参数形态收窄并生成节点，集中一处便于核对默认值。 */
function pid(prefix, local) {
  const raw = prefix ? `${prefix}_${local}` : local;
  if (raw.length <= 40) return raw;
  return `${prefix.slice(0, Math.max(1, 40 - local.length - 1))}_${local}`;
}

function rosterIds(ctx) {
  const ids = [];
  for (const id of ctx?.harnessIds || []) {
    if (typeof id === 'string' && id && !ids.includes(id)) ids.push(id);
  }
  for (const item of ctx?.roster || []) {
    if (item && typeof item.id === 'string' && item.detected !== false && !ids.includes(item.id))
      ids.push(item.id);
  }
  return [...new Set(ids)];
}

function participantFrom(entry, fallbackRole, _index) {
  const p = entry && typeof entry === 'object' ? entry : { harnessId: entry };
  return {
    harnessId: typeof p.harnessId === 'string' ? p.harnessId : '',
    role: p.role || fallbackRole || 'participant',
    name: typeof p.name === 'string' ? p.name : '',
    promptOverride: typeof p.promptOverride === 'string' ? p.promptOverride : '',
  };
}

export const BUILDERS = {
  mod_single_task(params, ctx, prefix) {
    const harnessId = params.harnessId || rosterIds(ctx)[0] || '';
    const description =
      [ctx.prompt || '', params.instruction || ''].filter(Boolean).join('\n\n') || '完成用户任务。';
    return {
      nodes: [
        {
          id: pid(prefix, 'task'),
          kind: 'agent',
          title: String(params.title || ctx.title || ctx.prompt || '单任务').slice(0, 60),
          description,
          assignedHarness: harnessId || null,
          dependencies: [],
          requires: Array.isArray(params.requires) ? params.requires : [],
          expectedOutput: Array.isArray(params.expectedOutput) ? params.expectedOutput : [],
          ...(params.timeoutSec ? { timeoutSec: params.timeoutSec } : {}),
        },
      ],
    };
  },

  mod_parallel_compare(params, ctx, prefix) {
    const pool = rosterIds(ctx);
    let participants = Array.isArray(params.participants) ? params.participants : [];
    participants = participants.map((p) => participantFrom(p, 'participant'));
    if (participants.length < 2) {
      participants = pool.slice(0, Math.min(3, Math.max(2, pool.length))).map((id) => ({
        harnessId: id,
        role: 'participant',
        name: '',
        promptOverride: '',
      }));
    }
    // 去重补足
    const used = new Set(participants.map((p) => p.harnessId).filter(Boolean));
    for (const id of pool) {
      if (participants.length >= 2) break;
      if (used.has(id)) continue;
      participants.push({ harnessId: id, role: 'participant', name: '', promptOverride: '' });
      used.add(id);
    }
    participants = participants.slice(0, 8).map((p) => ({
      harnessId: p.harnessId || pool[0] || '',
      title: typeof p.title === 'string' ? p.title : '',
      prompt:
        p.prompt ||
        (params.mode === 'split' ? `从你的角度实现第 ${participants.indexOf(p) + 1} 版方案。` : ''),
    }));
    const instruction = [
      params.instruction || '',
      params.criteria ? `对比标准：${params.criteria}` : '',
      '各自独立完成一版方案，输出要点、取舍与风险，再由汇总者对比。',
    ]
      .filter(Boolean)
      .join('\n');
    const nodes = [
      {
        id: pid(prefix, 'parallel'),
        kind: 'parallel',
        title: ctx.title || '并行对比',
        description: '',
        dependencies: [],
        params: {
          participants,
          aggregate: true,
          synthesizerHarness: params.synthesizerHarness || '',
          instruction,
        },
      },
    ];
    return { nodes };
  },

  mod_review_revise(params, ctx, prefix) {
    const pool = rosterIds(ctx);
    const maker = params.makerHarness || pool[0] || '';
    const reviewer = params.reviewerHarness || pool.find((id) => id !== maker) || '';
    const implId = pid(prefix, 'impl');
    const reviewId = pid(prefix, 'review');
    const description =
      [ctx.prompt || '', params.targetInstruction || ''].filter(Boolean).join('\n\n') || '完成实现任务。';
    return {
      nodes: [
        {
          id: implId,
          kind: 'agent',
          title: ctx.title || '实现',
          description,
          assignedHarness: maker || null,
          dependencies: [],
        },
        {
          id: reviewId,
          kind: 'review',
          title: '独立复核',
          description: '',
          dependencies: [implId],
          params: {
            targetId: implId,
            reviewerHarness: reviewer,
            maxRevisions: params.maxRevisions ?? 1,
            independence: params.independence || 'different-harness',
            instruction: params.acceptance || '独立复核实现是否正确、完整、可维护，指出问题并给出修订要求。',
          },
        },
      ],
    };
  },

  mod_panel_discuss(params, ctx, prefix) {
    const pool = rosterIds(ctx);
    let rawParticipants = Array.isArray(params.participants) ? params.participants : [];
    let participants = rawParticipants.map((p) => participantFrom(p, 'participant'));
    // 补齐空 harnessId 与默认人数 2–3
    const used = new Set(participants.map((p) => p.harnessId).filter(Boolean));
    const want = Math.max(2, Math.min(3, participants.length || 3));
    for (const p of participants) {
      if (p.harnessId) continue;
      const next = pool.find((id) => !used.has(id)) || pool[0] || '';
      p.harnessId = next;
      if (next) used.add(next);
    }
    for (const id of pool) {
      if (participants.length >= want) break;
      if (used.has(id)) continue;
      participants.push({ harnessId: id, role: 'participant', name: '', promptOverride: '' });
      used.add(id);
    }
    participants = participants.slice(0, 8);
    participants = participants.map((p, i) => ({
      ...p,
      role: p.role || (i === 0 ? 'proposer' : i === 1 ? 'red-team' : 'participant'),
    }));
    const consensusRaw = params.consensus && typeof params.consensus === 'object' ? params.consensus : {};
    const strategy = ['all', 'quorum', 'judge', 'until'].includes(consensusRaw.strategy)
      ? consensusRaw.strategy
      : 'all';
    const maxRounds = Math.max(1, Math.min(5, Number(params.maxRounds) || 2));
    const minRounds = Math.max(1, Math.min(maxRounds, Number(params.minRounds) || 1));
    const quorum =
      strategy === 'quorum'
        ? Math.max(
            2,
            Math.min(
              participants.length,
              Number(consensusRaw.quorum) || Math.ceil(participants.length / 2) + 1,
            ),
          )
        : 0;
    const topic =
      (typeof params.topic === 'string' && params.topic.trim()) ||
      String(ctx.prompt || '').slice(0, 500) ||
      '讨论主题';
    return {
      nodes: [
        {
          id: pid(prefix, 'panel'),
          kind: 'panel',
          title: ctx.title || '讨论/圆桌',
          description: '',
          dependencies: [],
          params: {
            topic: topic.slice(0, 500),
            participants,
            maxRounds,
            minRounds,
            consensus: { strategy, quorum, untilField: 'continue' },
            outputContract: ['position', 'summary', 'evidence', 'openQuestions'],
            readKnowledge: params.readKnowledge !== false,
            writeKnowledge: true,
            finalSynthesizer: params.finalSynthesizer || '',
            independence: params.independence || 'different-harness',
            autoAssign: participants.some((p) => !p.harnessId),
          },
        },
      ],
      warnings: participants.some((p) => !p.harnessId) ? ['harness_auto_filled'] : [],
    };
  },

  mod_plan_execute_summary(params, ctx, prefix) {
    const pool = rosterIds(ctx);
    const planner = params.plannerHarness || pool[0] || '';
    let executors =
      Array.isArray(params.executors) && params.executors.length
        ? params.executors
            .map((e) => participantFrom(e, 'participant'))
            .map((e) => e.harnessId)
            .filter(Boolean)
        : pool.slice(0, Math.min(2, pool.length));
    if (!executors.length) executors = [pool[0] || ''];
    executors = executors.slice(0, 6);
    const reviewer = params.reviewerHarness || pool.find((id) => !executors.includes(id)) || '';
    const synthesize = params.summarize !== false;
    const planId = pid(prefix, 'plan');
    const nodes = [
      {
        id: planId,
        kind: 'agent',
        title: '计划',
        description: [
          ctx.prompt || '',
          params.instruction || '',
          '先分析需求、拆解步骤、明确验收标准与风险，输出可执行计划（不要直接实现）。',
        ]
          .filter(Boolean)
          .join('\n'),
        assignedHarness: planner || null,
        dependencies: [],
      },
    ];
    const execIds = [];
    executors.forEach((harnessId, index) => {
      const id = pid(prefix, `exec${index + 1}`);
      execIds.push(id);
      nodes.push({
        id,
        kind: 'agent',
        title: executors.length > 1 ? `执行 ${index + 1}` : '执行',
        description: `${ctx.prompt || ''}\n\n按计划完成你的执行部分，输出改动要点、验证方式与遗留风险。`,
        assignedHarness: harnessId || null,
        dependencies: [planId],
      });
    });
    let reviewDeps = [...execIds];
    if (reviewer) {
      const reviewId = pid(prefix, 'review');
      nodes.push({
        id: reviewId,
        kind: 'review',
        title: '独立复核',
        description: '',
        dependencies: [execIds[0]],
        params: {
          targetId: execIds[0],
          reviewerHarness: reviewer,
          maxRevisions: 1,
          independence: 'different-harness',
          instruction: '独立复核执行结果是否正确、完整，指出问题并给出修订要求。',
        },
      });
      reviewDeps = [...execIds, reviewId];
    }
    if (synthesize) {
      nodes.push({
        id: pid(prefix, 'summary'),
        kind: 'aggregate',
        title: ctx.title || '总结',
        description: '',
        dependencies: reviewDeps,
        params: {
          mode: 'all',
          synthesizerHarness: params.synthesizerHarness || planner || '',
          instruction: '总结计划执行结果、复核结论、未验证项与建议。',
          outputContract: ['summary', 'consensus', 'openQuestions'],
        },
      });
    }
    return { nodes, warnings: reviewer ? [] : ['planner_no_reviewer'] };
  },

  mod_broadcast(params, ctx, prefix) {
    const pool = rosterIds(ctx);
    const picked = Array.isArray(ctx.harnessIds) && ctx.harnessIds.length ? [...ctx.harnessIds] : pool;
    const participants = (picked.length ? picked : ['']).slice(0, 4).map((id) => ({
      harnessId: id,
      title: '',
      prompt: '',
    }));
    if (participants.length < 2 && pool.length < 2) {
      return {
        nodes: [
          {
            id: pid(prefix, 'task'),
            kind: 'agent',
            title: ctx.title || '广播任务',
            description: `${ctx.prompt || ''}\n\n${params.instruction || ''}`.trim(),
            assignedHarness: pool[0] || null,
            dependencies: [],
          },
        ],
        warnings: ['single_participant'],
      };
    }
    return {
      nodes: [
        {
          id: pid(prefix, 'parallel'),
          kind: 'parallel',
          title: ctx.title || '独立作答',
          description: '',
          dependencies: [],
          params: {
            participants,
            aggregate: true,
            synthesizerHarness: params.synthesizerHarness || pool[0] || '',
            instruction: params.instruction || '同一任务独立作答；各自输出结论、依据与风险。',
          },
        },
      ],
    };
  },

  mod_relay(params, ctx, prefix) {
    const pool = rosterIds(ctx);
    let order =
      Array.isArray(params.order) && params.order.length
        ? params.order.map((item) => (typeof item === 'string' ? item : item?.harnessId)).filter(Boolean)
        : Array.isArray(ctx.harnessIds) && ctx.harnessIds.length
          ? [...ctx.harnessIds]
          : pool.slice(0, Math.min(4, pool.length));
    if (!order.length) order = [pool[0] || ''];
    order = order.slice(0, 8);
    const handoff = params.handoffContract !== false;
    const nodes = [];
    let prev = '';
    order.forEach((harnessId, index) => {
      const id = pid(prefix, `step${index + 1}`);
      const desc = [
        ctx.prompt || '',
        params.instruction || '',
        index > 0 ? '阅读上一步的交接摘要后再继续，不要重复已完成工作。' : '',
        handoff
          ? '交接契约：输出结构化交接摘要（已完成/产出/证据/未决问题/下一步）；引用真实文件与步骤。'
          : '',
      ]
        .filter(Boolean)
        .join('\n');
      nodes.push({
        id,
        kind: 'agent',
        title: `接力 ${index + 1}`,
        description: desc,
        assignedHarness: harnessId || null,
        dependencies: prev ? [prev] : [],
      });
      prev = id;
    });
    return { nodes };
  },
};
