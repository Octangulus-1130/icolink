/**
 * Harness 管理路由（Batch 2 第六组）。
 *
 * 增删改、能力自检、运行时自检、模型清单与登录终端。自检走真实模型调用，
 * 必须显式 POST，并且和普通运行一样受沙箱策略约束。
 */

import path from 'node:path';
import { HttpError } from '../security.js';
import { clearDetectCache } from '../registry.js';
import { listModels } from '../models.js';
import { resolveSandboxPolicy } from '../sandbox/policy.js';
import { readJsonBody } from '../http/body.js';
import { sendEmpty, sendJson } from '../http/response.js';
import { buildCompatMatrix } from '../compat-matrix.js';

export function createHarnessRoutes({ core, publicHarness, openLoginTerminal }) {
  return async function handleHarnesses(req, res, { url, pathname, method }) {
    // 阶段 4B：只读兼容矩阵（与 `icolink compat matrix --json` 同源）。
    // 复用现有本地探测结果与能力缓存，不跑 --help、不调用模型，也不返回密钥/路径。
    if (pathname === '/api/compat/matrix' && method === 'GET') {
      const harnesses = await core.config.listHarnessesAsync();
      const profiles =
        typeof core.config.capabilityProfiles === 'function' ? core.config.capabilityProfiles() : {};
      sendJson(res, 200, buildCompatMatrix({ harnesses, profiles }));
      return true;
    }

    if (pathname === '/api/harnesses' && method === 'POST') {
      const body = await readJsonBody(req);
      const harness = core.config.addCustom(body);
      if (!harness) throw new HttpError(400, '名称与启动命令不能为空', 'invalid_harness');
      sendJson(res, 201, { harness: publicHarness(core.config.findHarness(harness.id)) });
      return true;
    }

    // 能力自检（O-203 / O-204）。
    //
    // GET 走缓存：详情页每次打开都请求一次，重复读 help 会白起十个子进程。
    // POST 强制重测：用户刚升级完 CLI 时，缓存里的版本号已经对不上了。
    // ?refresh=1 与 POST 等价，方便用 curl 触发而不必构造空 body。
    const capsMatch = /^\/api\/harnesses\/([A-Za-z0-9_-]{1,40})\/capabilities$/.exec(pathname);
    if (capsMatch && (method === 'GET' || method === 'POST')) {
      const force = method === 'POST' || url.searchParams.get('refresh') === '1';
      const result = await core.config.probeHarnessCapabilities(capsMatch[1], { refresh: force });
      if (!result) throw new HttpError(404, '找不到这个 Harness', 'harness_missing');
      sendJson(res, 200, result);
      return true;
    }

    // 运行时自检（O-204）：发一句最小指令，验证「能启动」之外还能真的跑通。
    // 这是一次真实模型调用，必须显式 POST，绝不能挂在 GET 上被轮询误触发。
    const selfCheckMatch = /^\/api\/harnesses\/([A-Za-z0-9_-]{1,40})\/self-check$/.exec(pathname);
    if (selfCheckMatch && method === 'POST') {
      const harness = core.config.findHarness(selfCheckMatch[1]);
      if (!harness) throw new HttpError(404, '找不到这个 Harness', 'harness_missing');
      if (!harness.detected)
        throw new HttpError(400, '先安装并让 icolink 检测到这个 Harness', 'not_detected');
      // 跑在第一个已授权目录里：自检本身不写文件，但仍然不能给它一个没授权的 cwd。
      const cwd = core.config.settings.workspaceRoots[0] || process.cwd();
      // 自检也是一次真实的模型调用，不能因为「只是诊断」就绕过沙箱策略：
      // 设置成 required 的机器上，点一下自检就会起一个未隔离的 CLI。
      const sandboxPolicy = resolveSandboxPolicy({ requested: core.config.settings.sandbox });
      if (sandboxPolicy.ok === false) {
        throw new HttpError(409, `自检同样需要沙箱：${sandboxPolicy.reason}`, 'sandbox_unavailable');
      }
      const baseExecute = core.orchestrator.execute;
      const execute =
        sandboxPolicy.mode === 'enforced'
          ? (args) =>
              baseExecute({
                ...args,
                sandbox: { policy: sandboxPolicy, readOnlyRoots: [path.join(cwd, '.git')] },
              })
          : baseExecute;
      const result = await core.config.selfCheckHarness(selfCheckMatch[1], {
        execute,
        cwd,
        // 自检是真实模型调用：思考型模型光是想「只回 OK」也可能要一两分钟，
        // 60 秒会把仍正常的调用判成超时；给足时间，前端请求超时再比它长一点。
        timeoutMs: 180_000,
      });
      if (!result) throw new HttpError(404, '找不到这个 Harness', 'harness_missing');
      sendJson(res, 200, result);
      return true;
    }

    const modelsMatch = /^\/api\/harnesses\/([A-Za-z0-9_-]{1,40})\/models$/.exec(pathname);
    if (modelsMatch && method === 'GET') {
      const harness = core.config.findHarness(modelsMatch[1]);
      if (!harness) throw new HttpError(404, '找不到这个 Harness', 'harness_missing');
      // 探测本身只跑 help / list / 一次 GET，但 codebuddy 的 help 要加载十几 MB
      // 的 bundle，所以默认吃缓存（10 分钟）。?refresh=1 用于用户点「重新读取」时强制重跑。
      // 密钥只进这一次请求头：模型清单接口普遍要鉴权，而它绝不能进日志。
      const result = await listModels(harness, {
        refresh: url.searchParams.get('refresh') === '1',
        secrets: core.config.runtimeSecrets(harness) || {},
        envPassthrough: harness.envPassthrough || [],
      });
      sendJson(res, 200, result);
      return true;
    }

    const loginMatch = /^\/api\/harnesses\/([A-Za-z0-9_-]{1,40})\/login$/.exec(pathname);
    if (loginMatch && method === 'POST') {
      const harness = core.config.findHarness(loginMatch[1]);
      if (!harness) throw new HttpError(404, '找不到这个 Harness', 'harness_missing');
      if (!harness.detected)
        throw new HttpError(400, '先安装并让 icolink 检测到这个 Harness', 'not_detected');
      const cwd = core.config.settings.workspaceRoots[0] || process.cwd();
      await openLoginTerminal(harness, cwd);
      console.log(`[icolink] 打开登录终端 · ${harness.name}`);
      sendJson(res, 200, { opened: true });
      return true;
    }

    const harnessMatch = /^\/api\/harnesses\/([A-Za-z0-9_-]{1,40})$/.exec(pathname);
    if (harnessMatch && method === 'PATCH') {
      const body = await readJsonBody(req);
      const id = harnessMatch[1];
      // 自定义 Harness 改的是配置本体，内置的只记一份覆盖项。
      if (core.config.isCustom(id)) {
        const updated = core.config.updateCustom(id, body);
        if (!updated) throw new HttpError(400, '名称与启动命令不能为空', 'invalid_harness');
        sendJson(res, 200, { harness: publicHarness(core.config.findHarness(id)) });
        return true;
      }
      const dirChanged = Object.prototype.hasOwnProperty.call(body, 'installDir');
      const override = core.config.updateOverride(id, body);
      if (!override) throw new HttpError(404, '找不到这个 Harness', 'harness_missing');
      // 改了安装目录（或清空）就把探测/扫描缓存作废并重算，让响应与界面立即反映新结果。
      if (dirChanged) clearDetectCache();
      const refreshed = dirChanged
        ? (await core.config.listHarnessesAsync()).find((item) => item.id === id)
        : core.config.findHarness(id);
      sendJson(res, 200, { harness: publicHarness(refreshed || core.config.findHarness(id)) });
      return true;
    }
    if (harnessMatch && method === 'DELETE') {
      const removed = core.config.removeCustom(harnessMatch[1]);
      if (!removed) throw new HttpError(404, '找不到这个自定义 Harness', 'harness_missing');
      sendEmpty(res, 204);
      return true;
    }

    return false;
  };
}
