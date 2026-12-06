/**
 * 渲染进程与主进程之间唯一的桥。
 *
 * 只暴露四个动作和一个只读状态，不暴露 ipcRenderer 本身，
 * 这样界面即使被注入脚本也无法任意发消息给主进程。
 */
const { contextBridge, ipcRenderer } = require('electron');

const listeners = new Set();

ipcRenderer.on('icolink:maximized', (_event, value) => {
  for (const fn of listeners) {
    try {
      fn(Boolean(value));
    } catch {
      /* 单个回调出错不影响其他监听者 */
    }
  }
});

contextBridge.exposeInMainWorld('icolinkDesktop', {
  minimize: () => ipcRenderer.send('icolink:minimize'),
  toggleMaximize: () => ipcRenderer.send('icolink:toggle-maximize'),
  close: () => ipcRenderer.send('icolink:close'),
  ready: () => ipcRenderer.send('icolink:renderer-ready'),
  onMaximizedChange: (callback) => {
    if (typeof callback !== 'function') return () => {};
    listeners.add(callback);
    return () => listeners.delete(callback);
  },
});
