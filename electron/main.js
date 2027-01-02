import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  Notification,
  safeStorage,
  Tray,
  nativeImage,
} from 'electron';
import electronUpdater from 'electron-updater';
import { SteamCardFarmer } from '../src/farmer.js';
import { STRINGS, detectLang, normalizeLang, t } from '../src/i18n.js';

const { autoUpdater } = electronUpdater;
import { createAccountsStore } from './accounts-store.js';

// The UI is simple and static: no GPU process needed, save background RAM.
app.disableHardwareAcceleration();

const here = path.dirname(fileURLToPath(import.meta.url));
const iconPath = path.join(here, '..', 'assets', 'icon.png');

// UI language: saved choice wins, otherwise the system locale.
const settingsFile = path.join(app.getPath('userData'), 'settings.json');
const savedSettings = (() => {
  try { return JSON.parse(readFileSync(settingsFile, 'utf8')); } catch { return {}; }
})();
let lang = savedSettings.lang === 'ru' || savedSettings.lang === 'en' ? savedSettings.lang : null;
const ACCENTS = ['red', 'violet', 'blue', 'green', 'amber'];
let accent = ACCENTS.includes(savedSettings.accent) ? savedSettings.accent : 'red';
let compact = savedSettings.compact === true;
// Refund guard defaults ON: only an explicit false turns it off.
let refundGuard = savedSettings.refundGuard !== false;
// Global blacklist: [{appid, name}] — name kept so settings can list
// games even when no account queue currently contains them.
let blacklist = Array.isArray(savedSettings.blacklist)
  ? savedSettings.blacklist
      .filter((g) => Number.isInteger(g?.appid) && g.appid > 0)
      .map((g) => ({ appid: g.appid, name: String(g.name ?? `App ${g.appid}`) }))
  : [];
function saveSettings() {
  try {
    writeFileSync(settingsFile, JSON.stringify({ lang, accent, compact, refundGuard, blacklist }), 'utf8');
  } catch { /* settings are best-effort */ }
}
const blacklistAppids = () => blacklist.map((g) => g.appid);
const L = (key, params) => t(lang ?? 'en', key, params);

let window = null;
let tray = null;
let quitting = false;
// Auto-update: {status: 'downloading'|'downloaded', version, percent} | null
let updateState = null;
const logLines = [];

const accountsStore = createAccountsStore({
  file: path.join(app.getPath('userData'), 'accounts.json'),
  legacyFile: path.join(app.getPath('userData'), 'session.json'),
  safeStorage,
  log: (message) => pushLog(message),
  lang: () => lang ?? 'en',
});

/**
 * Accounts like ASF bots: each has its own SteamCardFarmer, farming
 * in parallel (different accounts are fine, unlike games of one).
 * entry: {id, pending, farmer, qrDataUrl, qrScanned}
 * pending — not signed in via QR yet, not in storage.
 */
const entries = new Map();
let selectedId = null;

const selectedEntry = () => entries.get(selectedId) ?? entries.values().next().value ?? null;
const entryName = (entry) =>
  entry.farmer.accountName ?? (entry.pending ? L('newAccount') : entry.id);
const isRunning = (entry) =>
  ['qr', 'connecting', 'farming', 'paused'].includes(entry.farmer.status);

function uiState() {
  const selected = selectedEntry();
  return {
    accounts: [...entries.values()].map((entry) => ({
      id: entry.id,
      pending: entry.pending,
      accountName: entry.farmer.accountName,
      status: entry.farmer.status,
      currentGame: entry.farmer.currentGame
        ? { appid: entry.farmer.currentGame.appid, name: entry.farmer.currentGame.name }
        : null,
      totalCards: entry.farmer.getState().totalCards,
    })),
    selectedId: selected?.id ?? null,
    selected: selected
      ? {
          id: selected.id,
          pending: selected.pending,
          ...selected.farmer.getState(),
          qrDataUrl: selected.qrDataUrl,
          qrScanned: selected.qrScanned,
        }
      : null,
    lang: lang ?? 'en',
    strings: STRINGS[lang ?? 'en'],
    encryptionAvailable: accountsStore.encryptionAvailable(),
    update: updateState,
    autostart: app.getLoginItemSettings().openAtLogin,
    accent,
    compact,
    refundGuard,
    blacklist,
    version: app.getVersion(),
  };
}

function pushLog(message, entry = null) {
  const prefix = entry && entries.size > 1 ? `[${entryName(entry)}] ` : '';
  const line = `[${new Date().toLocaleTimeString(lang === 'ru' ? 'ru-RU' : 'en-GB')}] ${prefix}${message}`;
  logLines.push(line);
  if (logLines.length > 300) logLines.shift();
  window?.webContents.send('farmer:log', line);
}

function pushState() {
  window?.webContents.send('farmer:state', uiState());
  updateTrayMenu();
}

function notify(title, body) {
  if (Notification.isSupported()) {
    new Notification({ title, body, icon: iconPath }).show();
  }
}

function createEntry(account = null) {
  const entry = {
    id: account?.id ?? `new-${Date.now()}`,
    pending: !account,
    qrDataUrl: null,
    qrScanned: false,
    farmer: null,
  };
  const farmer = new SteamCardFarmer({
    sessionStore: accountsStore.sessionStoreFor(() => entry.id, (saved) =>
      onAccountSaved(entry, saved),
    ),
    qrHooks: { terminal: false },
    lang: lang ?? 'en',
    refundGuard,
    blacklist: new Set(blacklistAppids()),
  });
  entry.farmer = farmer;
  if (account?.accountName) farmer.accountName = account.accountName;

  farmer.on('log', (message) => pushLog(message, entry));
  farmer.on('state', pushState);
  farmer.on('qr', async (url) => {
    entry.qrScanned = false;
    try {
      entry.qrDataUrl = await QRCode.toDataURL(url, { width: 280, margin: 2 });
    } catch {
      entry.qrDataUrl = null;
    }
    pushState();
  });
  farmer.on('qrScanned', () => {
    entry.qrScanned = true;
    pushState();
  });
  farmer.on('cardDropped', ({ game, remaining }) => {
    notify(L('cardDroppedTitle'), L('cardDroppedBody', { name: entryName(entry), game: game.name, remaining }));
  });
  farmer.on('queueDone', () => {
    notify(L('queueDoneTitle'), L('queueDoneBody', { name: entryName(entry) }));
  });

  entries.set(entry.id, entry);
  return entry;
}

/**
 * QR sign-in / token refresh saved the account. If it was a
 * pending account, it gets its real id (SteamID); if such an
 * account already exists — no duplicate: token updated, pending stopped.
 */
function onAccountSaved(entry, saved) {
  if (entry.id === saved.id) {
    entry.pending = false;
    if (selectedId === entry.id) accountsStore.setSelected(entry.id);
    pushState();
    return;
  }
  const duplicate = entries.get(saved.id);
  entries.delete(entry.id);
  if (duplicate && duplicate !== entry) {
    pushLog(L('accountAlreadyAdded', { name: saved.accountName ?? saved.id }), entry);
    if (selectedId === entry.id) selectedId = duplicate.id;
    queueMicrotask(() => entry.farmer.stop());
  } else {
    entry.id = saved.id;
    entry.pending = false;
    entries.set(entry.id, entry);
    if (selectedId == null || !entries.has(selectedId)) selectedId = entry.id;
    if (selectedId === entry.id) accountsStore.setSelected(entry.id);
  }
  pushState();
}

async function startEntry(entry) {
  entry.qrDataUrl = null;
  entry.qrScanned = false;
  try {
    await entry.farmer.start();
  } catch (err) {
    pushLog(L('errorPrefix', { message: err.message }), entry);
  } finally {
    pushState();
  }
}

function selectEntry(id) {
  if (!entries.has(id)) return;
  selectedId = id;
  if (!entries.get(id).pending) accountsStore.setSelected(id);
  pushState();
}

function addAccount() {
  const pending = [...entries.values()].find((entry) => entry.pending);
  if (pending) {
    selectEntry(pending.id);
    return pending;
  }
  const entry = createEntry();
  selectedId = entry.id;
  pushState();
  startEntry(entry);
  return entry;
}

async function removeAccount(id) {
  const entry = entries.get(id);
  if (!entry) return;
  const name = entryName(entry);
  entries.delete(id);
  await entry.farmer.logout().catch(() => {}); // stop + remove the token from the list
  await accountsStore.remove(id).catch(() => {});
  pushLog(L('accountRemoved', { name }));
  if (selectedId === id) {
    selectedId = entries.keys().next().value ?? null;
  }
  if (entries.size === 0) {
    // Like before when signing out of the only account: straight to QR.
    addAccount();
    return;
  }
  pushState();
}

/**
 * Auto-update via GitHub Releases (electron-updater).
 * Only works in the installed NSIS build: in dev and portable
 * exe there is nothing to update; skip quietly. Downloads happen in the background,
 * installing happens only via the button in the window or on normal quit,
 * farming is never interrupted silently. Check errors go to the log only.
 */
function setupAutoUpdate() {
  if (!app.isPackaged || process.env.PORTABLE_EXECUTABLE_DIR) return;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = null;

  autoUpdater.on('update-not-available', () => {
    if (updateState?.status === 'checking') {
      updateState = { status: 'uptodate', version: app.getVersion(), percent: 0 };
      pushState();
      setTimeout(() => {
        if (updateState?.status === 'uptodate') { updateState = null; pushState(); }
      }, 4000).unref();
    }
  });
  autoUpdater.on('update-available', (info) => {
    if (updateState?.status === 'downloading' || updateState?.status === 'downloaded') return;
    updateState = { status: 'available', version: info.version, percent: 0 };
    pushLog(L('updateFound', { version: info.version }));
    pushState();
  });
  autoUpdater.on('download-progress', (progress) => {
    if (updateState?.status !== 'downloading') return;
    const percent = Math.floor(progress.percent);
    if (percent === updateState.percent) return;
    updateState = { ...updateState, percent };
    pushState();
  });
  autoUpdater.on('update-downloaded', (info) => {
    updateState = { status: 'downloaded', version: info.version, percent: 100 };
    pushLog(L('updateDownloaded', { version: info.version }));
    notify(L('updateReadyTitle'), L('updateReadyBody', { version: info.version }));
    pushState();
  });
  autoUpdater.on('error', (err) => {
    // No network / release not published yet — no scare, just log.
    pushLog(L('updateCheckFailed', { message: err.message }));
    if (updateState?.status === 'downloading') {
      updateState = null;
      pushState();
    }
  });

  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  check();
  // Every 4 hours is enough: the app lives in the tray for days.
  setInterval(check, 4 * 60 * 60 * 1000).unref();
}

function createWindow() {
  // compact mode floats above other windows
  window = new BrowserWindow({
    width: 652,
    height: 640,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    minHeight: 120,
    alwaysOnTop: compact,
    // Raycast-style liquid glass: frameless transparent window; on Windows 11
    // the OS does the background blur (acrylic); on Win10/Linux CSS draws the glass.
    frame: false,
    roundedCorners: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    title: 'Steam Card Farmer',
    icon: iconPath,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: true,
    },
  });
  window.loadFile(path.join(here, 'renderer', 'index.html'));

  // Closing the window = to tray: the window is fully destroyed, the renderer
  // exits and eats no CPU or RAM. Farming lives in the main process,
  // state and log accumulate here and are handed over on next open.
  window.on('close', (event) => {
    if (!quitting) {
      event.preventDefault();
      window.destroy();
    }
  });
  window.on('closed', () => {
    window = null;
  });
}

function showWindow() {
  if (!window) createWindow();
  window.show();
  window.focus();
}

const TRAY_STATUS_KEYS = {
  farming: 'trayStatusFarming',
  paused: 'trayStatusPaused',
  connecting: 'trayStatusConnecting',
  qr: 'trayStatusQr',
  done: 'trayStatusDone',
  error: 'trayStatusError',
  refund: 'trayStatusRefund',
  stopped: 'trayStatusStopped',
  idle: 'trayStatusStopped',
};

function updateTrayMenu() {
  if (!tray) return;
  const list = [...entries.values()];
  const anyRunning = list.some(isRunning);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: L('trayOpen'), click: showWindow },
      { type: 'separator' },
      ...list.map((entry) => ({
        label:
          `${entryName(entry)} — ${TRAY_STATUS_KEYS[entry.farmer.status] ? L(TRAY_STATUS_KEYS[entry.farmer.status]) : entry.farmer.status}` +
          (entry.farmer.currentGame && isRunning(entry)
            ? `: ${entry.farmer.currentGame.name}`
            : ''),
        click: () => {
          selectEntry(entry.id);
          showWindow();
        },
      })),
      { type: 'separator' },
      anyRunning
        ? { label: L('trayStopAll'), click: () => list.forEach((e) => e.farmer.stop()) }
        : { label: L('trayFarmAll'), click: () => list.forEach((e) => startEntry(e)) },
      { type: 'separator' },
      {
        label: L('trayQuit'),
        click: () => {
          quitting = true;
          list.forEach((e) => e.farmer.stop());
          app.quit();
        },
      },
    ]),
  );
  const farming = list.filter(
    (e) => e.farmer.status === 'farming' && e.farmer.currentGame,
  );
  tray.setToolTip(
    farming.length
      ? `Steam Card Farmer — ${L('trayFarming', {
          n: farming.length,
          list: farming.map((e) => `${entryName(e)} (${e.farmer.currentGame.name})`).join(', '),
        })}`
      : 'Steam Card Farmer',
  );
}

function createTray() {
  const image = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
  tray = new Tray(image);
  tray.on('click', showWindow);
  updateTrayMenu();
}

ipcMain.handle('farmer:resize', (_event, height, width) => {
  if (!window || window.isMaximized() || !Number.isFinite(height)) return;
  const targetH = Math.max(120, Math.min(1150, Math.round(height)));
  const [currentW, currentH] = window.getContentSize();
  const targetW = Number.isFinite(width) ? Math.round(width) : currentW;
  if (Math.abs(currentH - targetH) > 2 || Math.abs(currentW - targetW) > 2) {
    window.setContentSize(targetW, targetH);
  }
});
ipcMain.handle('farmer:minimize', () => window?.minimize());
ipcMain.handle('farmer:close', () => window?.close());
ipcMain.handle('farmer:get-state', () => ({ state: uiState(), log: logLines }));
ipcMain.handle('farmer:start', () => {
  const entry = selectedEntry();
  if (entry) startEntry(entry);
  return uiState();
});
ipcMain.handle('farmer:stop', () => {
  selectedEntry()?.farmer.stop();
  return uiState();
});
ipcMain.handle('farmer:select-account', (_event, id) => {
  selectEntry(id);
  return uiState();
});
ipcMain.handle('farmer:add-account', () => {
  addAccount();
  return uiState();
});
ipcMain.handle('farmer:remove-account', async (_event, id) => {
  await removeAccount(id ?? selectedId);
  return uiState();
});
ipcMain.handle('farmer:check-update', () => {
  if (!app.isPackaged || process.env.PORTABLE_EXECUTABLE_DIR) return;
  if (updateState && updateState.status !== 'uptodate') return;
  updateState = { status: 'checking', version: app.getVersion(), percent: 0 };
  pushState();
  autoUpdater.checkForUpdates().catch((err) => {
    pushLog(L('updateCheckFailed', { message: err.message }));
    if (updateState?.status === 'checking') { updateState = null; pushState(); }
  });
});
ipcMain.handle('farmer:download-update', () => {
  if (updateState?.status !== 'available') return;
  updateState = { ...updateState, status: 'downloading', percent: 0 };
  pushState();
  autoUpdater.downloadUpdate().catch((err) => {
    pushLog(L('updateCheckFailed', { message: err.message }));
    updateState = { ...updateState, status: 'available', percent: 0 };
    pushState();
  });
});
ipcMain.handle('farmer:install-update', () => {
  if (updateState?.status !== 'downloaded') return;
  quitting = true;
  for (const entry of entries.values()) entry.farmer.stop();
  // Silent install, then launch the new version.
  autoUpdater.quitAndInstall(true, true);
});
ipcMain.handle('farmer:set-language', (_event, next) => {
  lang = normalizeLang(next);
  saveSettings();
  for (const entry of entries.values()) entry.farmer.setLanguage(lang);
  pushState();
  return uiState();
});
ipcMain.handle('farmer:set-accent', (_event, next) => {
  if (ACCENTS.includes(next)) { accent = next; saveSettings(); pushState(); }
  return uiState();
});
ipcMain.handle('farmer:set-compact', (_event, enabled) => {
  compact = Boolean(enabled);
  saveSettings();
  window?.setAlwaysOnTop(compact);
  pushState();
  return uiState();
});
ipcMain.handle('farmer:set-refund-guard', (_event, enabled) => {
  refundGuard = Boolean(enabled);
  saveSettings();
  for (const entry of entries.values()) {
    entry.farmer.setRefundGuard(refundGuard);
    // An account parked on "only refundable games" can farm again now.
    if (!refundGuard && entry.farmer.status === 'refund') startEntry(entry);
  }
  pushState();
  return uiState();
});
ipcMain.handle('farmer:blacklist-add', (_event, game) => {
  const appid = Number(game?.appid);
  if (Number.isInteger(appid) && appid > 0 && !blacklist.some((g) => g.appid === appid)) {
    blacklist = [...blacklist, { appid, name: String(game?.name ?? `App ${appid}`) }];
    saveSettings();
    for (const entry of entries.values()) entry.farmer.setBlacklist(blacklistAppids());
  }
  pushState();
  return uiState();
});
ipcMain.handle('farmer:blacklist-remove', (_event, appidRaw) => {
  const appid = Number(appidRaw);
  blacklist = blacklist.filter((g) => g.appid !== appid);
  saveSettings();
  for (const entry of entries.values()) {
    entry.farmer.setBlacklist(blacklistAppids());
    if (entry.farmer.status === 'refund' && entry.farmer.queue.length) startEntry(entry);
  }
  pushState();
  return uiState();
});
ipcMain.handle('farmer:set-autostart', (_event, enabled) => {
  app.setLoginItemSettings({ openAtLogin: Boolean(enabled) });
  pushState();
  return uiState();
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', showWindow);

  app.whenReady().then(async () => {
    lang ??= detectLang(app.getLocale());
    app.setAppUserModelId('com.midicowbell.steam-card-farmer');
    Menu.setApplicationMenu(null);
    createWindow();
    createTray();
    setupAutoUpdate();
    if (!accountsStore.encryptionAvailable()) {
      pushLog(L('encryptionUnavailableLog'));
    }
    const { accounts, selectedId: savedSelected } = await accountsStore.load();
    for (const account of accounts) createEntry(account);
    selectedId =
      savedSelected && entries.has(savedSelected)
        ? savedSelected
        : (entries.keys().next().value ?? null);
    pushState();
    if (entries.size === 0) {
      addAccount(); // first launch: QR for the first account
    } else {
      for (const entry of entries.values()) startEntry(entry);
    }
  });

  app.on('window-all-closed', () => {
    // Live in the tray, do not quit.
  });

  app.on('before-quit', () => {
    quitting = true;
    for (const entry of entries.values()) entry.farmer.stop();
  });
}
