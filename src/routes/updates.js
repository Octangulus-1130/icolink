/**
 * 更新检查与应用路由（Batch 2 第九组）。
 *
 * 检查结果缓存 30 秒；应用更新用模块内状态做单飞，闸门在查网络之前关闭，
 * 避免两次并发各自通过判断后叠在同一个 appDir 上。重启时锁保持到进程退出。
 */

import { HttpError } from '../security.js';
import { APP_VERSION } from '../appinfo.js';
import { applyUpdate, checkForUpdate } from '../update.js';
import { sendJson } from '../http/response.js';

export function createUpdateRoutes({ appRuntime, getChecker = () => null }) {
  let updateChecked = null;
  let updateCheckAt = 0;
  let updateApplying = false;

  // eslint-disable-next-line complexity -- 更新状态查询与手动检查/应用分派集中在此
  return async function handleUpdates(req, res, { url, pathname, method }) {
    // P1-4：自动检查更新的当前状态（只读、不触网；只提示，不自动安装）。
    if (pathname === '/api/update/status' && method === 'GET') {
      const checker = getChecker();
      const status =
        checker && typeof checker.status === 'function'
          ? checker.status()
          : {
              enabled: false,
              checking: false,
              hasUpdate: false,
              current: APP_VERSION,
              latest: null,
              checkedAt: '',
              nextCheckAt: '',
              error: '',
              autoInstall: false,
            };
      sendJson(res, 200, { ...status, autoInstall: false, app: { version: APP_VERSION } });
      return true;
    }

    if (pathname === '/api/update/check' && method === 'GET') {
      const now = Date.now();
      const force = url.searchParams.get('refresh') === '1';
      if (!force && updateChecked && now - updateCheckAt < 30_000) {
        sendJson(res, 200, { ...updateChecked, app: { version: APP_VERSION } });
        return true;
      }
      try {
        updateChecked = await checkForUpdate(APP_VERSION);
        updateCheckAt = now;
      } catch (error) {
        // 网络失败不是致命错误：界面只需要一句可读的原因，不要把 GitHub 的
        // 原始响应或本机网络细节拼进去。
        throw new HttpError(502, `检查更新失败：${error?.message || '网络不可用'}`, 'update_check_failed');
      }
      sendJson(res, 200, { ...updateChecked, app: { version: APP_VERSION } });
      return true;
    }

    if (pathname === '/api/update/apply' && method === 'POST') {
      if (!appRuntime.canUpdate) {
        throw new HttpError(501, '当前运行方式不支持自动更新', 'update_unsupported');
      }
      if (updateApplying) {
        throw new HttpError(409, '更新正在进行中', 'update_busy');
      }
      // 闸门必须在这里就关上，不能等到「查完最新版」之后。
      // 检查更新要打一次网络；两个请求同时到达时都能通过上面那行判断，
      // 等它们各自回来再置位，两次 cpSync 就叠在同一个 appDir 上，
      // 而先完成的那次会在 600ms 后 app.exit(0)——把另一次正写到一半的进程
      // 直接杀掉，留下既不是旧版也不是新版、还没有回滚的目录。
      updateApplying = true;
      // 重启时锁要一直保持到进程退出，不然后台窗口在这 600ms 里还能再进来一次。
      let releaseLock = true;
      try {
        // 不信任客户端传来的版本号：重新查一次 GitHub，确保要装的就是最新版。
        const info = await checkForUpdate(APP_VERSION).catch((error) => {
          throw new HttpError(502, `检查更新失败：${error?.message || '网络不可用'}`, 'update_check_failed');
        });
        if (!info.hasUpdate || !info.latest) {
          throw new HttpError(409, '当前已是最新版本', 'already_latest');
        }
        const applied = await applyUpdate({
          packaged: appRuntime.packaged,
          appRoot: appRuntime.appRoot,
          appDir: appRuntime.appDir,
          release: info.latest,
          log: (line) => console.log(`[icolink] 更新：${line}`),
        });
        updateChecked = null;
        if (appRuntime.restart) releaseLock = false;
        sendJson(res, 200, {
          ok: true,
          version: applied.version,
          mode: applied.mode,
          restarting: Boolean(appRuntime.restart),
        });
        // 先把响应写出去，再重启；否则前端只会看到连接被重置。
        if (appRuntime.restart) setTimeout(() => appRuntime.restart(), 600);
        return true;
      } catch (error) {
        if (error instanceof HttpError) throw error;
        if (error?.code === 'update_mac_manual') {
          throw new HttpError(409, error.message, 'update_mac_manual');
        }
        throw new HttpError(500, `更新失败：${error?.message || error}`, 'update_failed');
      } finally {
        if (releaseLock) updateApplying = false;
      }
    }

    return false;
  };
}
