import { app, BrowserWindow, Menu, Tray, clipboard, dialog, globalShortcut, ipcMain, nativeImage, nativeTheme, powerMonitor, safeStorage, session, shell, type MenuItemConstructorOptions } from "electron";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { API_BASE, DEV_API_ENV } from "../core/build-config";
import { AutoLockTimer } from "../core/autolock";
import { ClipboardGuard } from "../core/clipboard-guard";
import { ControllerError, DesktopController, type ControllerEvent } from "../core/controller";
import { VaultApiClient, ApiError } from "../core/api-client";
import { CH, type IpcResult, type UiCommand } from "../core/ipc";
import { startLoopback } from "../core/oauth-loopback";
import { SessionStore, persistenceStatus, type SecretBox } from "../core/session-store";
import { contentSecurityPolicy, isAllowedNavigation, normalizeApiBase } from "../core/security-policy";
import { StepUpGate } from "../core/stepup";
import { VaultStore } from "../core/vault-store";
import { ValidationError } from "../core/validators";
import type { DesktopConfig } from "../core/types";
import { ConfigStore, fileSessionStore, writeFileAtomic } from "./storage";

const isDev = !app.isPackaged;
const DEV_SERVER = isDev ? process.env.VITE_DEV_SERVER_URL || null : null;
const GLOBAL_SHORTCUT = "CommandOrControl+Shift+Space";

// ---------------------------------------------------------------- hardening before ready
app.enableSandbox(); // every renderer process runs in the OS sandbox
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

// ---------------------------------------------------------------- composition
let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
let controller: DesktopController;
let config: ConfigStore;

function apiBase(): { base: string; insecureLocal: boolean } {
  const override = isDev ? process.env[DEV_API_ENV] : undefined;
  if (override) return { base: normalizeApiBase(override, true), insecureLocal: true };
  return { base: API_BASE, insecureLocal: false };
}

const secretBox: SecretBox = {
  isAvailable: () => safeStorage.isEncryptionAvailable(),
  backend: () => {
    const s = safeStorage as unknown as { getSelectedStorageBackend?: () => string };
    return process.platform === "linux" && typeof s.getSelectedStorageBackend === "function" ? s.getSelectedStorageBackend() : null;
  },
  encrypt: (plain) => safeStorage.encryptString(plain),
  decrypt: (data) => safeStorage.decryptString(Buffer.from(data)),
};

const timers = { now: () => Date.now(), setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimeout: (h: unknown) => clearTimeout(h as NodeJS.Timeout) };

function emit(e: ControllerEvent) {
  if (win && !win.isDestroyed()) win.webContents.send(CH.event, e);
  if (e.type === "state") {
    applyConfigEffects(e.state.config);
    refreshTray();
  }
}

function build() {
  const userData = app.getPath("userData");
  config = new ConfigStore(path.join(userData, "config.json"));
  const { base, insecureLocal } = apiBase();
  const api = new VaultApiClient({ baseUrl: base, appVersion: app.getVersion(), allowInsecureLocal: insecureLocal });
  const sessions = new SessionStore(secretBox, fileSessionStore(path.join(userData, "session.bin")));
  const clip = new ClipboardGuard(
    { readText: () => clipboard.readText(), writeText: (t) => clipboard.writeText(t), clear: () => clipboard.clear() },
    timers,
    (s) => emit({ type: "clipboard", active: s.active, expiresAt: s.expiresAt })
  );
  const autolock = new AutoLockTimer(timers, () => controller.lock("inactivity"));
  controller = new DesktopController({
    api, sessions, vault: new VaultStore(), clipboard: clip, autolock, stepUp: new StepUpGate(),
    getConfig: () => config.get(), saveConfig: (c) => config.set(c),
    openExternal: (url) => shell.openExternal(url),
    startLoopback: (state) => startLoopback(http, { state }),
    host: { hostname: os.hostname(), nodePlatform: process.platform, arch: process.arch, appVersion: app.getVersion() },
    emit, newRequestId: () => `d_${crypto.randomBytes(12).toString("hex")}`,
  });
}

// ---------------------------------------------------------------- IPC
function toErr(e: unknown): IpcResult<never> {
  if (e instanceof ControllerError) return { ok: false, error: { code: e.code, message: e.message } };
  if (e instanceof ValidationError) return { ok: false, error: { code: "BAD_REQUEST", message: e.message } };
  if (e instanceof ApiError) return { ok: false, error: { code: "API", message: e.message, status: e.status } };
  return { ok: false, error: { code: "INTERNAL", message: "Something went wrong." } }; // details are never forwarded
}
function handle<T>(channel: string, fn: (...args: any[]) => T | Promise<T>) {
  ipcMain.handle(channel, async (event, ...args) => {
    // Only our own window may call in.
    if (!win || event.sender !== win.webContents) return { ok: false, error: { code: "FORBIDDEN", message: "Forbidden." } };
    try {
      return { ok: true, data: await fn(...args) };
    } catch (e) {
      return toErr(e);
    }
  });
}

function registerIpc() {
  handle(CH.state, () => controller.state());
  handle(CH.securityStatus, () => ({
    persistence: persistenceStatus(secretBox),
    sessionSaved: controller.state().sessionPersisted,
    contentProtection: config.get().hideFromScreenCapture,
    appVersion: app.getVersion(),
    platform: `${process.platform}-${process.arch}`,
  }));
  handle(CH.signIn, async () => { await controller.signIn(); return null; });
  handle(CH.cancelSignIn, () => { controller.cancelSignIn(); return null; });
  handle(CH.unlock, async (pin) => { await controller.unlock(pin); return null; });
  handle(CH.lock, () => { controller.lock("manual"); return null; });
  handle(CH.signOut, async () => { await controller.signOut(); return null; });
  handle(CH.list, (q, a) => controller.list(q, a === true));
  handle(CH.get, (id) => controller.get(id));
  handle(CH.reveal, (id, f) => controller.reveal(id, f));
  handle(CH.copy, (id, f) => controller.copy(id, f));
  handle(CH.totp, (id) => controller.totp(id));
  handle(CH.openUrl, async (id) => { await controller.openEntryUrl(id); return null; });
  handle(CH.create, (i) => controller.create(i));
  handle(CH.update, (id, i) => controller.update(id, i));
  handle(CH.trash, async (id) => { await controller.trash(id); return null; });
  handle(CH.archive, async (id, a) => { await controller.setArchived(id, a === true); return null; });
  handle(CH.refresh, async () => { await controller.refresh(); return null; });
  handle(CH.stepUp, async (pin) => { await controller.stepUp(pin); return null; });
  handle(CH.stepUpFresh, () => controller.stepUpFresh());
  handle(CH.devices, () => controller.devices());
  handle(CH.revokeDevice, (id) => controller.revokeDevice(id));
  handle(CH.revokeOthers, () => controller.revokeOtherDevices());
  handle(CH.updateConfig, (p) => controller.updateConfig(p));
  handle(CH.checkUpdate, () => controller.checkForUpdates());
  handle(CH.openUpdate, async (d) => { await controller.openUpdate(d === true); return null; });
  handle(CH.exportSave, async (kind, passphrase) => {
    if (kind !== "encrypted" && kind !== "json" && kind !== "csv") throw new ValidationError("Invalid export type.");
    const text = await controller.exportVault(kind, passphrase); // step-up enforced inside
    const ext = kind === "encrypted" ? "ssevault" : kind;
    const r = await dialog.showSaveDialog(win!, { defaultPath: `sse-vault-export.${ext}`, filters: [{ name: "Export", extensions: [ext] }] });
    if (r.canceled || !r.filePath) return { saved: false, path: null };
    writeFileAtomic(r.filePath, text, 0o600); // owner-only
    return { saved: true, path: r.filePath };
  });
  ipcMain.on(CH.activity, (event) => {
    if (win && event.sender === win.webContents) controller.noteActivity();
  });
}

// ---------------------------------------------------------------- window
function appUrlPrefix() {
  return `file://${path.join(__dirname, "..", "renderer").replace(/\\/g, "/")}`;
}

function createWindow() {
  const cfg = config.get();
  win = new BrowserWindow({
    width: 1040, height: 700, minWidth: 780, minHeight: 520, show: false,
    title: "SSE Vault",
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#09090b" : "#fafafa",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    webPreferences: {
      preload: path.join(__dirname, "..", "preload", "index.js"),
      contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true,
      allowRunningInsecureContent: false, devTools: isDev, spellcheck: false, navigateOnDragDrop: false,
    },
  });
  win.setContentProtection(cfg.hideFromScreenCapture);
  win.once("ready-to-show", () => { if (!(cfg.startMinimized && tray)) win?.show(); });
  win.on("minimize", () => controller.onMinimize());
  win.on("close", (e) => {
    if (!quitting && config.get().minimizeToTray && tray) {
      e.preventDefault();
      win?.hide();
      controller.onMinimize();
    }
  });
  win.on("closed", () => { win = null; });

  const prefix = appUrlPrefix();
  win.webContents.on("will-navigate", (e, url) => { if (!isAllowedNavigation(url, prefix, DEV_SERVER)) e.preventDefault(); });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  if (DEV_SERVER) void win.loadURL(DEV_SERVER);
  else void win.loadFile(path.join(__dirname, "..", "renderer", "index.html"));
}

function hardenSession() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  ses.setPermissionCheckHandler(() => false);
  // The renderer never talks to the network. Everything remote goes through the main process.
  ses.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, (d, cb) => {
    const dev = DEV_SERVER && d.url.startsWith(DEV_SERVER);
    cb({ cancel: !dev });
  });
  ses.webRequest.onHeadersReceived((d, cb) => {
    cb({ responseHeaders: { ...d.responseHeaders, "Content-Security-Policy": [contentSecurityPolicy(DEV_SERVER)] } });
  });
  app.on("web-contents-created", (_e, contents) => {
    contents.on("will-attach-webview", (e) => e.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
  });
}

function showWindow() {
  if (!win) createWindow();
  if (win?.isMinimized()) win.restore();
  win?.show();
  win?.focus();
}

// ---------------------------------------------------------------- tray, menu, shortcuts
function sendCommand(c: UiCommand) {
  showWindow();
  win?.webContents.send(CH.command, c);
}

function trayImage() {
  const file = process.platform === "darwin" ? "trayTemplate.png" : "tray.png";
  const img = nativeImage.createFromPath(path.join(process.resourcesPath ?? "", "tray", file));
  return img.isEmpty() ? nativeImage.createFromPath(path.join(__dirname, "..", "..", "build", "tray", file)) : img;
}

function createTray() {
  try {
    tray = new Tray(trayImage());
    tray.on("click", () => (win?.isVisible() ? win.hide() : showWindow()));
    refreshTray();
  } catch {
    tray = null; // some Linux desktops have no tray: the app then closes normally
  }
}

function refreshTray() {
  if (!tray) return;
  const st = controller.state();
  tray.setToolTip(st.phase === "unlocked" ? "SSE Vault (unlocked)" : st.phase === "locked" ? "SSE Vault (locked)" : "SSE Vault");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open SSE Vault", click: showWindow },
      { label: "Lock now", enabled: st.phase === "unlocked", click: () => controller.lock("manual") },
      { type: "separator" },
      { label: "Quit", click: () => app.quit() },
    ])
  );
}

function buildMenu() {
  const mac = process.platform === "darwin";
  const tpl: MenuItemConstructorOptions[] = [
    ...(mac ? [{ role: "appMenu" } as MenuItemConstructorOptions] : []),
    {
      label: "Vault",
      submenu: [
        { label: "New Entry", accelerator: "CmdOrCtrl+N", click: () => sendCommand("new-entry") },
        { label: "Find", accelerator: "CmdOrCtrl+F", click: () => sendCommand("find") },
        { type: "separator" },
        { label: "Copy Password", accelerator: "CmdOrCtrl+Shift+C", click: () => sendCommand("copy-password") },
        { label: "Copy Username", accelerator: "CmdOrCtrl+Shift+U", click: () => sendCommand("copy-username") },
        { label: "Copy One-Time Code", accelerator: "CmdOrCtrl+Shift+T", click: () => sendCommand("copy-totp") },
        { label: "Open Website", accelerator: "CmdOrCtrl+Shift+O", click: () => sendCommand("open-website") },
        { type: "separator" },
        { label: "Lock Vault", accelerator: "CmdOrCtrl+L", click: () => controller.lock("manual") },
        { label: "Settings", accelerator: "CmdOrCtrl+,", click: () => sendCommand("settings") },
        ...(mac ? [] : [{ type: "separator" } as MenuItemConstructorOptions, { label: "Quit", accelerator: "CmdOrCtrl+Q", click: () => app.quit() } as MenuItemConstructorOptions]),
      ],
    },
    { role: "editMenu" }, // needed so copy/paste/undo work inside text fields on macOS
    { label: "View", submenu: [{ role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { role: "togglefullscreen" }, ...(isDev ? [{ role: "toggleDevTools" } as MenuItemConstructorOptions] : [])] },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(tpl));
}

let registeredShortcut = false;
function applyConfigEffects(cfg: DesktopConfig) {
  nativeTheme.themeSource = cfg.theme;
  win?.setContentProtection(cfg.hideFromScreenCapture);
  if (process.platform === "win32" || process.platform === "darwin") {
    app.setLoginItemSettings({ openAtLogin: cfg.launchAtLogin, openAsHidden: true });
  }
  if (cfg.globalShortcutEnabled && !registeredShortcut) {
    registeredShortcut = globalShortcut.register(GLOBAL_SHORTCUT, showWindow); // may fail (e.g. Wayland): then it is simply off
  } else if (!cfg.globalShortcutEnabled && registeredShortcut) {
    globalShortcut.unregister(GLOBAL_SHORTCUT);
    registeredShortcut = false;
  }
}

// ---------------------------------------------------------------- lifecycle
app.on("second-instance", showWindow);
app.on("window-all-closed", () => { if (process.platform !== "darwin" && (quitting || !config.get().minimizeToTray || !tray)) app.quit(); });
app.on("activate", showWindow);
app.on("before-quit", () => { quitting = true; controller?.shutdown(); });
app.on("will-quit", () => globalShortcut.unregisterAll());

app.whenReady().then(async () => {
  build();
  hardenSession();
  registerIpc();
  buildMenu();
  createTray();
  applyConfigEffects(config.get());
  createWindow();

  powerMonitor.on("suspend", () => controller.onSystemSleepOrLock());
  powerMonitor.on("lock-screen", () => controller.onSystemSleepOrLock());

  await controller.init();
  // Update notices: shortly after start and then every 6 hours.
  setTimeout(() => void controller.checkForUpdates(), 10_000);
  setInterval(() => void controller.checkForUpdates(), 6 * 60 * 60 * 1000);
});
