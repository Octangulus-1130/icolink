/**
 * 确定性复杂度判定：不调用模型，同一输入必得同一输出。
 */

export const THRESHOLDS = Object.freeze({
  simpleMax: 1,
  moduleMax: 3,
  llmMin: 4,
  llmLongPrompt: 160,
});

const CN_NUM = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5 };

export function cnToInt(text) {
  const raw = String(text ?? '').trim();
  if (/^\d+$/.test(raw)) return Number(raw);
  return CN_NUM[raw] ?? NaN;
}

// G4.2：看似短、实则可能产生副作用的动作/工具执行/文件/桌面/消息/命令等一律按复杂处理。
export const ACTION_SIDE_EFFECT_RE =
  /整理|清理|运行|执行|操作|搞定|处理(?:一下|下)?|发送|发布|提交|推送|发消息|发信息|发邮件|发(?:给|到|我|群|张|条|个|朋友圈|微博)|留言|邮箱|群聊|群里|建(?:个|一个)?群|剪贴板|剪切|保存|创建|修改|改一下|帮我改|帮我(?:做|弄|搞|完成|安排|看看|查|找|买|订|预约|发|打|清理|整理|创建|保存|下载|上传|删|存|移|去|清|关|开|读|改)|打电话|打微信|打视频|电话|微信|短信|浏览器|网页|上网|搜索|搜一下|查询|查一下|截(?:个|一下|张)?图|截图|粘贴|移动|复制|重命名|解压|压缩|格式化|关机|重启|删(?:除|掉|了|一下)?|移除|去掉|清空|关掉|存(?:一下|下|着|起来|盘)|读取|读出|读一下|打印|安装|卸载|下载|上传|打开|关闭|查看|看看|列出(?:文件|目录)|列出|桌面|文件夹|目录|消息|邮件|命令|终端|工具调用|帮我操作|帮我处理|联系|通知|告诉|分享|(?<!只|请)回复|播放|暂停|转账|支付|付款|退款|下单|购买|订购|预订|挂号|预约|改签|退订|买|订|写进|写入|写下|写成|记(?:一下|下来|录)|转成|转换成|转换|爬虫|插件|编程|画(?:个|一张|幅)?图|绘图|作图|制图|生成图片|发送给|付(?:一下|款|钱|费|账)|交(?:一下|个)?(?:电费|水费|话费|燃气费|学费|房租|费)|缴费|充(?:值|个?(?:电费|话费|值)|会员|钱|电)|寄(?:快递|信|东西)|快递|外卖|退(?:个|张|一张|一下)?票|设(?:个|一个)?(?:提醒|闹钟)|定(?:个|一个)?闹钟|提醒|转给|转\s*\d+|汇款|提现|还钱|还(?:一下)?(?:款|钱)|转(?:一|个|下)?(?:块|元|钱)|叫(?:个|一个)?(?:外卖|车|醒)|打车|叫车|(?:连|连接|断开|关掉|打开)(?:一下)?\s*(?:蓝牙|wi-fi|wifi|网络|热点)|蓝牙|wifi|wi-fi|热点|\b(?:send|email|message|desktop|clean(?:up)?|tidy|organi[sz]e|run|execute|download|upload|uninstall|open|close|move|copy|save|store|edit|update|operate|handle|launch|start|stop|restart|click|type|browse|files?|folders?|director(?:y|ies)|commands?|terminal|shell|scripts?|tools?|phone|call|browser|screenshot|paste|extract|compress|format|shutdown|reboot|read|show|list|view|print|cat|head|tail|less|more|delete|remove|clear|erase|wipe|snapshot|capture|mail|display|fetch|inspect|transfer|pay|buy|purchase|order|book|share|post|notify|tell|reply|play|pause|resume|contact|search|query|write|draw|create|make|build|cut|attach|forward|schedule|cancel|alarm|remind|top\s*up|deliver)\b/i;

// G4.2：路径、URL、代码块、内联代码与常见 shell 片段不让简单直跑接触；含 POSIX 绝对路径。
export const PATH_URL_CODE_RE =
  /[A-Za-z]:[\\/]|\\\\[^\\\s]+|\b(?:https?|ftp):\/\/|\bwww\.|(?:^|[\s"'(]|\[)\/(?:[\w.@-]+\/)*[\w.@-]+|(?:^|\s)(?:~|\.{1,2})[\\/]|```|`[^`\n]+`|\b(?:rm|del|dir|ls|cd|git|npm|npx|node|python|powershell|cmd|bash|sh|curl|wget|ssh|scp|mv|cp|chmod|taskkill|start)\s+(?:-[A-Za-z]|\/|[A-Za-z0-9_.~])|(?:^|[\s"'(])(?:[\w.-]+[\\/]){1,3}[\w.-]+\.(?:js|mjs|cjs|ts|tsx|json|md|txt|py|exe|sh|bat|ps1|csv|pdf|docx|xlsx)(?=$|[\s"')])|[;&|<>]{2}/i;

export const HIGH_IMPACT_RE =
  /software|codebase|\bcode\b|refactor|optimi[sz]e|improve|design|\bplan\b|research|\bfix\b|repair|install|delete|remove|deploy|\bconfig\b|rename|create|implement|upgrade|modify|软件|代码|文件|系统|优化|改进|设计|计划|规划|策划|调研|研究|分析|评估|重构|修复|安装|删除|写入|修改|新建|创建|重命名|保存|编辑|生成|部署|开发|程序|脚本|应用|网站|架构|测试|排查|调试|故障|缺陷|版本|功能|需求|编写|撰写|起草|搭建|迁移|整理|文档|报告|论文|文章|演讲稿|长文|项目|自动化|工作流|配置|设置|权限|性能|界面|更新|升级|发布|接口|数据库|服务|模块|组件|框架|算法|数据|监控|备份|完善|增强|扩展|接入|集成|验收/i;

export function hasStrictComplexGuard(text) {
  const value = String(text ?? '');
  return HIGH_IMPACT_RE.test(value) || ACTION_SIDE_EFFECT_RE.test(value) || PATH_URL_CODE_RE.test(value);
}

export const SIGNALS = [
  {
    name: 'multi_step',
    score: 2,
    re: /先.*(?:再|然后|之后)|然后|之后|接着|步骤|分步|step\s*by\s*step|\bthen\b|first.*then/i,
  },
  { name: 'explicit_review', score: 2, re: /复核|审查|检查|挑错|评审|独立测试|review|verify|audit/i },
  { name: 'discussion', score: 2, re: /讨论|圆桌|辩论|共识|投票|discuss|debate|consensus|round\s*table/i },
  {
    name: 'parallel_compare',
    score: 2,
    re: /对比|比较|两版|多版|方案对比|并行|parallel|compare|alternative/i,
  },
  { name: 'plan_execute', score: 1, re: /规划|计划|先给方案|方案再|\bplan\b|design.*implement/i },
  { name: 'relay', score: 2, re: /接力|依次|逐个|流水线|relay|chain|pipeline|交给下一个/i },
  { name: 'complex_word', score: 1, re: /架构|重构|调研|多阶段|完整实现|migrate|refactor|research/i },
  // G3.3 安全护栏：涉及软件/代码/文件/系统/优化/改进/设计/计划/调研/重构/修复/安装/删除等
  // 默认按复杂任务处理，避免「优化软件」这类改写/实施类需求被误判成简单问答。
  {
    name: 'high_impact',
    score: 4,
    re: HIGH_IMPACT_RE,
  },
  // H1.1：开放式目标（设计/调研/学习/写作/开发/文档/代码等）优先由 LLM 做主规划，
  // 即使字面不长、没有命中模组关键词；真正的简单短指令不会命中这一条。
  {
    name: 'open_goal',
    score: 2,
    re: /设计|制定|规划|策划|构思|编排|调研|研究|分析|评估|复习|学习|教程|课程|攻略|训练|备考|撰写|编写|起草|开发|搭建|部署|重构|迁移|排查|修复|定位|调试|报错|故障|缺陷|整理|优化改进|文档|文件|报告|论文|代码|程序|脚本|网站|应用|多阶段|路线图|清单|手册/i,
  },
];

export function overlapThresholds(settings) {
  const raw = settings && typeof settings === 'object' ? settings : {};
  const out = { ...THRESHOLDS };
  for (const key of Object.keys(THRESHOLDS)) {
    if (key === 'llmLongPrompt') continue;
    const value = Number(raw[key]);
    if (Number.isInteger(value) && value >= 0 && value <= 10) out[key] = value;
  }
  return out;
}

/* eslint-disable complexity -- 复杂度打分按多维度线性累加，便于逐项核对权重。 */
export function scoreComplexity(prompt, options = {}) {
  const text = String(prompt ?? '');
  const signals = [];
  let score = 0;
  for (const signal of SIGNALS) {
    if (signal.re.test(text)) {
      score += signal.score;
      signals.push(signal.name);
    }
  }
  // 动作/文件/路径/URL/代码片段护栏与高影响词同权：命中即按复杂任务处理。
  if (!signals.includes('high_impact') && hasStrictComplexGuard(text)) {
    score += 4;
    signals.push('high_impact');
  }
  const roster = Array.isArray(options.roster) ? options.roster : [];
  const named = new Set();
  for (const item of roster) {
    const id = String(item?.id || '');
    const name = String(item?.name || '');
    if (
      (id && text.toLowerCase().includes(id.toLowerCase())) ||
      (name && text.toLowerCase().includes(name.toLowerCase()))
    ) {
      named.add(id || name);
    }
  }
  if (named.size >= 2) {
    score += 2;
    signals.push('multi_participant');
  } else if (/(?:让|请|由)\s*[A-Za-z0-9\u4e00-\u9fa5]+[、,，/和与][A-Za-z0-9\u4e00-\u9fa5]+/.test(text)) {
    score += 2;
    signals.push('multi_participant');
  }
  const materials = Array.isArray(options.materials) ? options.materials : [];
  if (materials.length >= 2 || text.length > 400) {
    score += 1;
    signals.push('large_context');
  }
  if (options.moduleId || options.templateId) {
    return {
      score: Math.max(score, 2),
      level: 'module',
      signals,
      forced: options.templateId ? 'template' : 'module',
    };
  }
  const thresholds = overlapThresholds(options.thresholds);
  const harnessIds = Array.isArray(options.harnessIds) ? options.harnessIds : [];
  const rosterCount = Array.isArray(options.roster)
    ? options.roster.filter((item) => item && item.id && item.detected !== false).length
    : 0;
  const multiHarness = harnessIds.length > 1 || rosterCount > 1;
  if (score >= thresholds.llmMin || (text.length > thresholds.llmLongPrompt && multiHarness)) {
    score = Math.max(score, thresholds.llmMin);
  }
  const level =
    score <= thresholds.simpleMax ? 'simple' : score <= thresholds.moduleMax ? 'module' : 'complex';
  return { score, level, signals };
}
