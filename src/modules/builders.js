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
  const selected = [];
  for (const id of ctx?.harnessIds || []) {
    if (typeof id === 'string' && id && !selected.includes(id)) selected.push(id);
  }
  const available = [];
  for (const item of ctx?.roster || []) {
    if (
      item &&
      typeof item.id === 'string' &&
      item.detected !== false &&
      item.enabled !== false &&
      !available.includes(item.id)
    ) {
      available.push(item.id);
    }
  }
  // 用户显式勾选了子集：自动补足只从勾选且在册可用的集合里选；未勾选（空）才用全部可用。
  if (selected.length) {
    if (!available.length) return selected;
    const known = new Set(available);
    return selected.filter((id) => known.has(id));
  }
  return available;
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
            instruction:
              params.acceptance ||
              '只复核被复核节点（上游交付物）是否满足该节点职责与要求，不要把未执行的下游步骤/整段流程当作本节点缺失；指出问题并给出修订要求。',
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
            consensus: { strategy, quorum, untilField: params.untilField || 'continue' },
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
      const execTitle = executors.length > 1 ? `执行 ${index + 1}` : '执行';
      nodes.push({
        id,
        kind: 'agent',
        title: execTitle,
        description: [
          `【本节点职责】只完成「${execTitle}」这一分工步骤的产出，不要代替其他并行节点、独立复核或最终汇总。`,
          '【复核范围】如本节点被独立复核，只评审本节点产出是否满足该节点职责与交付要求；不要把未执行的下游步骤、其他并行节点、最终汇总或整段流程要求当作本节点缺失。',
          `【用户需求背景（仅供理解，不要求本节点独自完成整个流程）】\n${ctx.prompt || ''}`,
          '【交付要求】按计划完成你的执行部分，输出改动要点、验证方式与遗留风险。',
        ].join('\n\n'),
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
          instruction:
            '只复核被复核节点（上游执行节点）自身的产出是否满足该节点职责与交付要求；不要把未执行的下游步骤、其他并行节点、最终汇总或整段流程要求当作本节点缺失；指出该节点产出自身的问题与修订要求。',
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
    const roles = Array.isArray(params.roles)
      ? params.roles.map((r) => r?.name || r?.role || r?.title || '').filter(Boolean)
      : [];
    const handoffLines = handoff
      ? [
          '交接契约（结构化交接摘要，必须包含以下段落）：',
          `- 角色：${roles.length ? roles.join('、') : '执行者/复核者/验收者（按本步职责）'}`,
          `- 目标：${params.objective || '完成当前步骤并推进到下一步'}`,
          `- 交付物：${params.deliverable || '改动要点、证据引用、未决问题、下一步'}`,
          `- 边界：${params.boundaries || '只处理本步范围，不改动无关文件，不越过权限与预算'}`,
          '- 证据：引用真实文件/步骤/产物；未验证项明确标注。',
        ]
      : [];
    const nodes = [];
    let prev = '';
    order.forEach((harnessId, index) => {
      const id = pid(prefix, `step${index + 1}`);
      const desc = [
        ctx.prompt || '',
        params.instruction || '',
        index > 0 ? '阅读上一步的交接摘要后再继续，不要重复已完成工作。' : '',
        ...handoffLines,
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

  mod_discussion_until(params, ctx, prefix) {
    const rawParticipants = Array.isArray(params.participants) ? params.participants : [];
    const merged = {
      ...params,
      participants: rawParticipants,
      consensus: {
        strategy: 'until',
        untilField: params.untilField || 'continue',
        ...(params.consensus && typeof params.consensus === 'object' ? params.consensus : {}),
      },
    };
    merged.consensus.strategy = 'until';
    return BUILDERS.mod_panel_discuss(merged, ctx, prefix);
  },

  mod_test_fix_loop(params, ctx, prefix) {
    const pool = rosterIds(ctx);
    const fixer = params.fixerHarness || pool[0] || '';
    const verifier = params.verifierHarness || pool.find((id) => id !== fixer) || '';
    const acceptance = String(params.acceptance || 'PASS').slice(0, 40) || 'PASS';
    const maxIterations = Math.max(1, Math.min(5, Number(params.maxIterations) || 2));
    const instruction = [ctx.prompt || '', params.instruction || ''].filter(Boolean).join('\n\n');
    const loopId = pid(prefix, 'loop');
    return {
      nodes: [
        {
          id: loopId,
          kind: 'loop',
          title: params.title || ctx.title || '测试-修复循环',
          description: '',
          dependencies: [],
          params: {
            maxIterations,
            minIterations: 1,
            until: { refId: 'test', op: 'contains', value: acceptance, negate: true },
            body: {
              tasks: [
                {
                  id: 'fix',
                  kind: 'agent',
                  title: '修复',
                  description: [
                    instruction,
                    '根据测试/验证反馈修复问题；说明改动、证据与遗留风险。',
                    '若尚无失败信息，先完成必要实现。',
                  ]
                    .filter(Boolean)
                    .join('\n'),
                  assignedHarness: fixer || null,
                  dependencies: [],
                },
                {
                  id: 'test',
                  kind: 'agent',
                  title: '测试验证',
                  description: [
                    params.testInstruction || '运行或检查测试与验收标准，独立验证修复结果。',
                    `通过时在输出中明确写 ${acceptance}；未通过时列出失败原因与复现步骤（不要写 ${acceptance}）。`,
                  ].join('\n'),
                  assignedHarness: verifier || null,
                  dependencies: ['fix'],
                },
              ],
            },
          },
        },
      ],
      warnings: verifier ? [] : ['verifier_auto_filled'],
    };
  },

  mod_research_cite(params, ctx, prefix) {
    const pool = rosterIds(ctx);
    let sources =
      Array.isArray(params.sources) && params.sources.length
        ? params.sources.map((item) => (typeof item === 'string' ? item : item?.harnessId)).filter(Boolean)
        : pool.slice(0, Math.min(3, pool.length));
    if (!sources.length) sources = [pool[0] || ''];
    sources = sources.slice(0, 6);
    const synthesizer =
      params.synthesizerHarness || pool.find((id) => !sources.includes(id)) || sources[0] || '';
    const topic = params.topic || String(ctx.prompt || '').slice(0, 500) || '调研主题';
    const citeRule =
      params.requireCitations !== false
        ? '必须为每条关键结论给出引用（证据 kind=citation 或来源编号），不允许编造引用；无法验证的写明未验证。'
        : '尽量给出证据与来源说明，未验证项明确标注。';
    const instruction = [
      `调研主题：${topic}`,
      params.instruction || '',
      '每个调研者独立检索/分析其负责来源，输出要点、证据引用与风险，不执行外部链接或命令。',
      citeRule,
    ]
      .filter(Boolean)
      .join('\n');
    return {
      nodes: [
        {
          id: pid(prefix, 'research'),
          kind: 'parallel',
          title: params.title || ctx.title || '多来源调研',
          description: '',
          dependencies: [],
          params: {
            participants: sources.map((harnessId, index) => ({
              harnessId,
              title: `来源 ${index + 1}`,
              prompt: `重点覆盖你负责的来源/角度，列出可引用证据（${citeRule}）`,
            })),
            aggregate: true,
            synthesizerHarness: synthesizer,
            instruction,
          },
        },
      ],
      warnings: params.requireCitations !== false ? [] : ['citations_optional'],
    };
  },

  mod_research_synth(params, ctx, prefix) {
    return BUILDERS.mod_research_cite(params, ctx, prefix);
  },

  mod_approval_gate(params, ctx, prefix) {
    const prompt = String(params.prompt || '请确认是否继续').slice(0, 200);
    return {
      nodes: [
        {
          id: pid(prefix, 'approval'),
          kind: 'approval',
          title: params.title || ctx.title || '人工确认',
          description: prompt,
          dependencies: [],
          approval: {
            when: params.when === 'after' ? 'after' : 'before',
            prompt,
            timeoutMs: Math.max(60000, Math.min(604800000, Number(params.timeoutMs) || 1800000)),
            onTimeout: params.onTimeout === 'complete' ? 'complete' : 'cancel',
          },
        },
      ],
    };
  },

  mod_approval_flow(params, ctx, prefix) {
    const approval = BUILDERS.mod_approval_gate(params, ctx, prefix).nodes[0];
    const taskId = pid(prefix, 'task');
    const instructions = [ctx.prompt || '', params.instruction || ''].filter(Boolean).join('\n\n');
    return {
      nodes: [
        approval,
        {
          id: taskId,
          kind: 'agent',
          title: params.title || ctx.title || '执行任务',
          description: instructions || '完成用户任务。',
          assignedHarness: params.harnessId || rosterIds(ctx)[0] || null,
          dependencies: [approval.id],
        },
      ],
    };
  },

  mod_trigger_flow(params, ctx, prefix) {
    const triggerId = pid(prefix, 'trigger');
    const requestedType = params.trigger?.type || 'manual';
    const trigger = {
      id: triggerId,
      kind: 'trigger',
      title: params.title || ctx.title || '触发器',
      description: '',
      dependencies: [],
      trigger: {
        type: 'manual',
        enabled: params.trigger?.enabled === true,
        schedule: params.trigger?.schedule || { everySec: 900 },
        files: params.trigger?.files || { paths: [], debounceSec: 30, recursive: true },
        limits: params.trigger?.limits || { minIntervalSec: 60, maxRunsPerHour: 6 },
        params: params.trigger?.params || {},
      },
    };
    const bodyModuleId = params.bodyModuleId || 'mod_single_task';
    if (bodyModuleId === 'mod_trigger_flow') {
      return { nodes: [], warnings: ['nested_trigger_unsupported'] };
    }
    let body = null;
    if (typeof ctx.instantiate === 'function') {
      const inst = ctx.instantiate(bodyModuleId, params.bodyParams || {}, prefix);
      if (inst.ok && Array.isArray(inst.nodes) && inst.nodes.length) body = inst.nodes;
    }
    if (!body) {
      const pool = rosterIds(ctx);
      body = [
        {
          id: pid(prefix, 'task'),
          kind: 'agent',
          title: '任务',
          description: [ctx.prompt || '', params.instruction || '', '完成触发器触发的任务。']
            .filter(Boolean)
            .join('\n'),
          assignedHarness: pool[0] || null,
          dependencies: [],
        },
      ];
    }
    const ids = new Set(body.map((n) => n.id));
    for (const node of body) {
      if (!(node.dependencies || []).some((d) => ids.has(d))) {
        node.dependencies = [...new Set([triggerId, ...(node.dependencies || [])])];
      }
    }
    const warnings = [];
    if (requestedType !== 'manual') warnings.push('trigger_non_manual_phase4');
    return {
      nodes: [trigger, ...body],
      warnings,
    };
  },

  mod_fallback_chain(params, ctx, prefix) {
    const pool = rosterIds(ctx);
    const primary = params.primary || pool[0] || '';
    const fallbacks = (Array.isArray(params.fallbacks) ? params.fallbacks : [])
      .filter((x) => typeof x === 'string' && x && x !== primary)
      .slice(0, 4);
    const description =
      [ctx.prompt || '', params.instruction || ''].filter(Boolean).join('\n\n') || '完成用户任务。';
    return {
      nodes: [
        {
          id: pid(prefix, 'task'),
          kind: 'agent',
          title: params.title || ctx.title || '任务（含 fallback 链）',
          description,
          assignedHarness: primary || null,
          dependencies: [],
          retryPolicy: {
            maxAttempts: Math.min(5, 1 + fallbacks.length),
            fallbackHarness: fallbacks[0] || null,
            fallbackChain: fallbacks,
          },
        },
      ],
      warnings: fallbacks.length ? [] : ['fallback_chain_empty'],
    };
  },

  mod_fanout_map(params, ctx, prefix) {
    const pool = rosterIds(ctx);
    let participants = Array.isArray(params.participants)
      ? params.participants.map((p) => ({
          harnessId: typeof p?.harnessId === 'string' ? p.harnessId : '',
          title: typeof p?.title === 'string' ? p.title : '',
          prompt: typeof p?.prompt === 'string' ? p.prompt : '',
        }))
      : [];
    let items = Array.isArray(params.items) ? params.items.filter((x) => typeof x === 'string') : [];
    if (!participants.length && !items.length) {
      participants = pool.slice(0, Math.min(3, pool.length)).map((harnessId, index) => ({
        harnessId,
        title: `子任务 ${index + 1}`,
        prompt: '',
      }));
    }
    if (!participants.length && !items.length) items = [String(ctx.prompt || 'item').slice(0, 200)];
    const itemVar = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(String(params.itemVar || ''))
      ? params.itemVar
      : 'item';
    const description = [
      String(ctx.prompt || ''),
      params.instruction || '',
      `处理当前项 {{${itemVar}}}，输出结果与证据。`,
    ]
      .filter(Boolean)
      .join('\n');
    return {
      nodes: [
        {
          id: pid(prefix, 'fanout'),
          kind: 'fan-out',
          title: params.title || ctx.title || '并行映射',
          description,
          dependencies: [],
          fanOut: {
            participants,
            items,
            itemVar,
            maxItems: Math.max(1, Math.min(32, Number(params.maxItems) || 16)),
          },
        },
      ],
    };
  },

  mod_transform_pipeline(params, ctx, prefix) {
    let outputs = Array.isArray(params.outputs)
      ? params.outputs
          .filter((o) => o && typeof o === 'object')
          .map((o) => ({
            name: String(o.name || '').slice(0, 32),
            template: String(o.template || '').slice(0, 500),
          }))
      : [];
    if (!outputs.length) outputs = [{ name: 'summary', template: '{{inputs}}' }];
    return {
      nodes: [
        {
          id: pid(prefix, 'transform'),
          kind: 'transform',
          title: params.title || ctx.title || '字段变换',
          description: params.instruction || '按白名单模板汇总上游输出。',
          dependencies: [],
          transform: { outputs, writeKnowledge: params.writeKnowledge === true },
        },
      ],
    };
  },
};
