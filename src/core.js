import path from 'node:path';
import { CONFIG_FILE, ConfigStore } from './config.js';
import { Store } from './store.js';
import { Board } from './board.js';
import { Orchestrator } from './orchestrator.js';
import { createBridge } from './bridge.js';
import { HOME_DATA_DIR } from './util.js';

/** HTTP 服务、MCP 服务与 CLI 共用同一套装配，避免三处各写一遍。 */
export function createCore({
  configFile = CONFIG_FILE,
  sessionsFile = path.join(HOME_DATA_DIR, 'sessions.json'),
  boardRoot,
  // 能力画像单独可注入：测试和冒烟不该往真实的 ~/.icolink 里写探测结果。
  capabilitiesFile,
} = {}) {
  const config = new ConfigStore(configFile, capabilitiesFile);
  // 转换层与配置互相需要：它要问 config「这个 Harness 的上游是哪个地址」，
  // config 又要能问它「本机端点是什么」。用闭包把两边接上，谁都不持有对方。
  const bridge = createBridge({ getUpstream: (id) => config.bridgeUpstream(id) });
  config.attachBridge(bridge);
  // 现在就起来：等编排层要发车时再去 listen，第一次运行会赶上「还没端上」的窗口。
  // 端口由系统分配、只听回环，监听本身也 unref 过，不会拖住一次性命令。
  bridge.start().catch((error) => {
    console.error('[icolink] 协议转换层没能启动：', error?.message || error);
  });

  const store = new Store(sessionsFile);
  // 上次退出时还没跑完的运行，这一次不可能还活着：控制器都在旧进程里，
  // 新进程内存中一个都没有。可它落盘的 status 仍是 running/queued，界面上会
  // 一直在「运行中」，发送按钮永远解锁不了，点停止也救不回来（cancel 只写 note，
  // 因为那一步的状态还是 running）。进程启动时统一收敛掉，是唯一能自愈的时机。
  // 注意：页面重载（切换语言）不会走到这里，所以 restoreActiveRun 不受影响。
  store.adoptOrphanRuns('上次退出时这次运行没有收尾');

  const board = new Board(boardRoot ? { root: boardRoot } : {});
  const orchestrator = new Orchestrator({ store, config, board, bridge });
  return { config, store, board, orchestrator, bridge };
}
