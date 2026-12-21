/**
 * 按平台分流的窗口外壳选项（Windows / Linux / macOS）。
 *
 * 单独成文件是为了能被单测覆盖：main.js 一 import 就要 electron，测试进程
 * 加载不了；而「macOS 不能用 frame:false、必须用原生交通灯」正是本轮最容易
 * 被改回去的一条约定。
 *
 * - macOS：`titleBarStyle: 'hiddenInset'` 保留系统原生红黄绿三个交通灯，
 *   把标题栏隐藏并让网页内容顶到窗口顶部；`trafficLightPosition` 与
 *   public/styles.css 里 `body.is-mac` 的顶部留白配套（x=18, y=20，按钮区
 *   止于约 x=70，侧栏品牌行左侧留 82px）。
 * - Windows / Linux：保持原来的无边框窗口 + 前端自绘的最小化/最大化/关闭按钮。
 */

export const MAC_TRAFFIC_LIGHT_POSITION = Object.freeze({ x: 18, y: 20 });

export function browserWindowChrome(platform = process.platform) {
  if (platform === 'darwin') {
    return {
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { ...MAC_TRAFFIC_LIGHT_POSITION },
    };
  }
  return { frame: false };
}

/** 窗口标题（macOS 隐藏标题栏后仍出现在「窗口」菜单、调度中心与读屏里）。 */
export function windowTitle(platform = process.platform) {
  return platform === 'darwin' ? 'iColink' : 'icolink';
}
