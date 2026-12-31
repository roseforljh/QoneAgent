import { contextBridge, ipcRenderer, webUtils } from "electron";

const listeners = new Map<string, Set<(...args: any[]) => void>>();

for (const event of ["runtime-event", "terminal:data", "terminal:exit", "browser:navigated", "browser:loaded", "browser:state", "browser:shortcut", "browser:new-tab", "update:progress", "notification:clicked"]) {
  ipcRenderer.on(event, (_event, payload) => listeners.get(event)?.forEach((callback) => callback({ payload })));
}

for (const event of ["window:resized", "window:moved"]) {
  ipcRenderer.on(event, () => listeners.get(event)?.forEach((callback) => callback()));
}

const bridge = {
  invoke: (cmd: string, args: Record<string, any> = {}) => {
    return ipcRenderer.invoke("desktop_invoke", cmd, args);
  },
  listen: (event: string, callback: (...args: any[]) => void) => {
    let set = listeners.get(event);
    if (!set) {
      set = new Set();
      listeners.set(event, set);
    }
    set.add(callback);
    return Promise.resolve(() => {
      set?.delete(callback);
    });
  },
  convertFileSrc: (filePath: string) => {
    const normalized = filePath.replace(/\\/g, "/");
    return `asset://localhost/${normalized.startsWith("/") ? normalized.slice(1) : normalized}`;
  },
  getPathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },
};

// 暴露到 window
contextBridge.exposeInMainWorld("electronBridge", bridge);
