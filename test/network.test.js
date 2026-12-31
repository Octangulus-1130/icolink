/* 网络行为的一致性测试（P-312）。
 *
 * 这一层要守的不是「某个请求能通」，而是**说法与行为不脱节**：
 * README 开头曾经写着「icolink 自己不发任何网络请求」，而实际上检查更新、
 * 模型清单、转译层的上游请求都由它自己发出。一句漂亮的假话比不写更糟——
 * 用户是据此判断要不要用它的。
 *
 * 所以这里做四件事：
 * 1. 表本身合法（kind / trigger 都来自固定枚举，说明两种语言都写了）。
 * 2. 代码里每个 `fetch(` 都在表里登记；表里登记的模块也必须真的在发请求。
 * 3. README 的「网络行为」章节要把每条外发请求说清楚，且不能再出现绝对化否认。
 * 4. 设置页确实把这份表渲染出来了，而不是只有文档里写着。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  NETWORK_BEHAVIOR,
  NETWORK_KINDS,
  NETWORK_TRIGGERS,
  networkEntry,
  remoteEntries,
  triggerList,
} from '../src/network.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (relative) => readFileSync(path.join(ROOT, relative), 'utf8');

/** 真的会发请求的调用点。`fetchImpl` 是更新模块为了可测而包的一层，同样算外发。 */
const EGRESS = /\bfetch(?:Impl|Fn)?\s*\(/;

/** 某段源码里有没有真的发请求。注释里的示例不算。 */
function hasEgressLine(text) {
  return text.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return false;
    return EGRESS.test(line);
  });
}

/** src/ 与 public/ 下的全部 .js，返回相对路径（子目录带 `/`）。 */
function sourceFiles() {
  const out = [];
  const walk = (root, dir, prefix) => {
    for (const entry of readdirSync(path.join(ROOT, root, dir), { withFileTypes: true })) {
      const rel = `${prefix}${entry.name}`;
      if (entry.isDirectory()) {
        walk(root, path.join(dir, entry.name), `${rel}/`);
        continue;
      }
      if (entry.name.endsWith('.js')) out.push({ root, rel });
    }
  };
  for (const root of ['src', 'public']) walk(root, '', '');
  return out;
}

/** 发了请求的源文件清单（相对 `src/` 或 `public/`，子目录带 `/`）。 */
function egressModules() {
  const out = new Set();
  for (const { root, rel } of sourceFiles()) {
    if (hasEgressLine(readFileSync(path.join(ROOT, root, rel), 'utf8'))) out.add(rel);
  }
  return out;
}

/** 登记项可能挂在多个模块上（同一行为由两个方向的中继分别发出）。 */
const modulesOf = (entry) => (Array.isArray(entry.module) ? entry.module : [entry.module]);

/** 登记的模块路径相对 src/ 或 public/，子目录带 `/`（例如 bridge/relay-forward.js）。 */
function moduleHasEgress(relative) {
  for (const dir of ['src', 'public']) {
    let text;
    try {
      text = readFileSync(path.join(ROOT, dir, relative), 'utf8');
    } catch {
      continue;
    }
    return hasEgressLine(text);
  }
  return false;
}

test('P-312 网络行为表合法：id 唯一、分类与触发都在枚举里、两种语言都写了说明', () => {
  const ids = new Set();
  for (const entry of NETWORK_BEHAVIOR) {
    assert.ok(entry.id, '每条都要有 id');
    assert.equal(ids.has(entry.id), false, `id 重复：${entry.id}`);
    ids.add(entry.id);

    assert.ok(NETWORK_KINDS.includes(entry.kind), `${entry.id} 的 kind 不在枚举里：${entry.kind}`);
    // 一条请求有多个入口时允许写数组（例如「检查更新」和「更新到 x.y.z」都会打 Releases）。
    const triggers = Array.isArray(entry.trigger) ? entry.trigger : [entry.trigger];
    assert.ok(triggers.length > 0, `${entry.id} 没有触发时机`);
    for (const trigger of triggers) {
      assert.ok(NETWORK_TRIGGERS.includes(trigger), `${entry.id} 的 trigger 不在枚举里：${trigger}`);
    }
    assert.ok(entry.note?.zh?.length > 10, `${entry.id} 缺中文说明`);
    assert.ok(entry.note?.en?.length > 10, `${entry.id} 缺英文说明`);

    // external 指的是「别人替我们发」：它必须没有 module，否则就是在替 CLI 担保。
    if (entry.kind === 'external') {
      assert.equal(entry.module, null, `${entry.id} 由 CLI 发出，不该挂在我们自己的模块上`);
    } else {
      const modules = modulesOf(entry).filter((item) => typeof item === 'string' && item);
      assert.ok(modules.length > 0, `${entry.id} 是我们自己发的，必须写明是哪个模块`);
      for (const item of modules) {
        assert.ok(
          !item.startsWith('/') && !item.includes('..'),
          `${entry.id} 的 module 必须是 src/ 或 public/ 下的相对路径：${item}`,
        );
      }
    }
  }
  assert.ok(remoteEntries().length >= 3, '外发请求至少要交代三条：转译上游、模型清单、更新');
});

test('P-312 代码里的每个 fetch 调用点都在表里登记，表里也没有幽灵条目', () => {
  const declared = new Set(NETWORK_BEHAVIOR.flatMap((entry) => (entry.module ? modulesOf(entry) : [])));
  const actual = egressModules();

  for (const file of actual) {
    assert.ok(
      declared.has(file),
      `${file} 在发网络请求，但 src/network.js 里没有登记。请补一条 NetworkEntry，否则文档会说谎。`,
    );
  }
  for (const file of declared) {
    assert.ok(
      moduleHasEgress(file),
      `src/network.js 登记了 ${file}，但它已经不发请求了。删掉这条，别让文档留在过去。`,
    );
  }
});

test('P-312 README 的「网络行为」章节把每条外发请求说清楚', () => {
  const text = read('README.md');
  const start = text.indexOf('## 网络行为');
  assert.ok(start >= 0, 'README 必须有一节专门讲网络行为');
  const section = text.slice(
    start,
    text.indexOf('\n## ', start + 1) === -1 ? undefined : text.indexOf('\n## ', start + 1),
  );

  // 每条外发请求的目标都要在正文里出现，光写「会联网」不算说明。
  //
  // 关键词必须显式写死，不能拿 entry.target 去切：像「该 Harness 的接口地址」
  // 这种占位目标，split(' ')[0] 得到的是「该」，几乎任何文章都能匹配上——
  // 那是假绿，比没有断言更危险。
  const DOC_KEYWORD = {
    'relay-upstream': '协议转译',
    'model-list': '模型列表',
    'planner-api': '规划接口',
    'update-check': 'api.github.com',
    'update-download': 'codeload.github.com',
  };
  for (const entry of remoteEntries()) {
    const keyword = DOC_KEYWORD[entry.id];
    assert.ok(keyword, `${entry.id} 还没有对应的文档关键词，先补进这张表再谈通过`);
    assert.ok(section.includes(keyword), `README 的网络行为一节没提 ${entry.id}（找不到「${keyword}」）`);
  }
  // CLI 的网络活动不归我们控制——这句必须在。
  assert.match(section, /CLI/, '要点明推理请求由 CLI 自己发出');
});

test('P-312 README 不再说「icolink 不发任何网络请求」', () => {
  const text = read('README.md');
  for (const claim of ['不发任何网络请求', '不发送任何网络请求', '完全离线', '绝不联网']) {
    assert.equal(text.includes(claim), false, `README 里仍有绝对化说法：${claim}`);
  }
});

test('P-312 设置页真的渲染了这份表，而不是只写在文档里', () => {
  const html = read('public/index.html');
  const app = read('public/app.js');
  // Batch 4b：设置页的渲染已迁到独立控制器，断言跟着走，但必须确认主入口
  // 真的装配了它——否则「文件里有渲染函数」只是一段死代码。
  const settings = read('public/app/controllers/settings.js');
  assert.ok(html.includes('id="network-list"'), '设置页要有网络行为的容器');
  assert.ok(settings.includes('networkList'), '界面要把它渲染出来');
  // 渲染必须读服务端给的这份表，而不是前端另抄一份字符串。
  assert.ok(
    settings.includes('network?.behavior') || settings.includes('network.behavior'),
    '界面应当消费 /api/state 里的 network.behavior',
  );
  // 「什么时候发」也要显示：只写目标地址，用户还得回 README 找触发条件。
  assert.ok(
    settings.includes('network-when') && settings.includes('NETWORK_TRIGGER_TEXT'),
    '设置页要渲染触发时机，而不是只列目标',
  );
  // Batch 4c：事件装配迁到 app/shell.js，装配点也跟着走。
  const shell = read('public/app/shell.js');
  const state = read('public/app/session-list.js');
  assert.ok(shell.includes('createSettingsController'), '外壳要装配设置控制器');
  assert.ok(app.includes('createShell'), '主入口要启动外壳');
  assert.ok(read('src/server.js').includes('NETWORK_BEHAVIOR'), '/api/state 要把这份表发给界面');

  // 只检查「渲染函数存在」会漏掉真正的问题：首屏 applyState 没接住 network 时，
  // 设置页第一次打开是一个空列表，而所有字符串断言都是绿的。
  const applyState = state.slice(
    state.indexOf('function applyState(data)'),
    state.indexOf('function applyState(data)') + 4000,
  );
  assert.ok(
    applyState.includes('state.network'),
    'applyState 要在首屏就把 network 接进 state，否则设置页第一次打开是空的',
  );
});

test('P-312 更新检查要承认「更新到」也会打一次 Releases', () => {
  const entry = networkEntry('update-check');
  const triggers = triggerList(entry);
  assert.ok(triggers.includes('check-update-button'));
  assert.ok(
    triggers.includes('apply-update-button'),
    'apply 会在下载前重新确认最新版，这条不能只写「检查更新」',
  );
});

test('P-312 README 有隐私一节，并指向数据与网络两处事实', () => {
  const text = read('README.md');
  const start = text.indexOf('## 隐私');
  assert.ok(start >= 0, 'P-312 要求更新隐私说明，README 需要独立的一节');
  const section = text.slice(
    start,
    text.indexOf('\n## ', start + 1) === -1 ? undefined : text.indexOf('\n## ', start + 1),
  );

  assert.match(section, /~\/\.icolink/, '要说清数据落在哪');
  assert.match(section, /网络行为/, '外发清单要指回网络行为一节');
  assert.match(section, /遥测/, '要明确没有遥测');
  assert.match(section, /删除/, '要告诉用户怎么删');
});

test('P-312 台账里那条「CLI 不受控」必须能被单独取到', () => {
  const entry = networkEntry('harness-cli');
  assert.ok(entry, '找不到 harness-cli 条目');
  assert.equal(entry.kind, 'external');
  assert.equal(networkEntry('不存在的 id'), null);
});
