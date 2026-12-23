import { contextBridge, ipcRenderer } from "electron";
import { CH, type SseDesktopApi, type UiCommand } from "../core/ipc";
import type { ControllerEvent } from "../core/controller";

// Sandboxed preload: no Node APIs, only a fixed set of named calls. Arguments are validated again in the main process.
const call = (channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args);

const api: SseDesktopApi = {
  getState: () => call(CH.state),
  securityStatus: () => call(CH.securityStatus),
  signIn: () => call(CH.signIn),
  cancelSignIn: () => call(CH.cancelSignIn),
  unlock: (pin) => call(CH.unlock, pin),
  lock: () => call(CH.lock),
  signOut: () => call(CH.signOut),
  list: (q, a) => call(CH.list, q, a),
  get: (id) => call(CH.get, id),
  reveal: (id, f) => call(CH.reveal, id, f),
  copy: (id, f) => call(CH.copy, id, f),
  totp: (id) => call(CH.totp, id),
  openUrl: (id) => call(CH.openUrl, id),
  create: (i) => call(CH.create, i),
  update: (id, i) => call(CH.update, id, i),
  trash: (id) => call(CH.trash, id),
  archive: (id, a) => call(CH.archive, id, a),
  refresh: () => call(CH.refresh),
  stepUp: (pin) => call(CH.stepUp, pin),
  stepUpFresh: () => call(CH.stepUpFresh),
  exportSave: (k, p) => call(CH.exportSave, k, p),
  devices: () => call(CH.devices),
  revokeDevice: (id) => call(CH.revokeDevice, id),
  revokeOthers: () => call(CH.revokeOthers),
  updateConfig: (p) => call(CH.updateConfig, p),
  checkUpdate: () => call(CH.checkUpdate),
  openUpdate: (d) => call(CH.openUpdate, d),
  activity: () => ipcRenderer.send(CH.activity),
  onEvent: (cb) => {
    const h = (_e: unknown, ev: ControllerEvent) => cb(ev);
    ipcRenderer.on(CH.event, h);
    return () => ipcRenderer.removeListener(CH.event, h);
  },
  onCommand: (cb) => {
    const h = (_e: unknown, c: UiCommand) => cb(c);
    ipcRenderer.on(CH.command, h);
    return () => ipcRenderer.removeListener(CH.command, h);
  },
};

contextBridge.exposeInMainWorld("sse", api);
