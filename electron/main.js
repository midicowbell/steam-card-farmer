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

const { autoUpdater } = electronUpdater;
import { createAccountsStore } from './accounts-store.js';

// UI простой и статичный: GPU-процесс не нужен, экономим память в фоне.
app.disableHardwareAcceleration();

const here = path.dirname(fileURLToPath(import.meta.url));
const iconPath = path.join(here, '..', 'assets', 'icon.png');

let window = null;
let tray = null;
let quitting = false;
// Автообновление: {status: 'downloading'|'downloaded', version, percent} | null
let updateState = null;
const logLines = [];

const accountsStore = createAccountsStore({
  file: path.join(app.getPath('userData'), 'accounts.json'),
  legacyFile: path.join(app.getPath('userData'), 'session.json'),
  safeStorage,
  log: (message) => pushLog(message),
});

/**
 * Аккаунты как боты в ASF: у каждого свой SteamCardFarmer, фармят
 * параллельно (разные аккаунты — можно, в отличие от игр одного).
 * entry: {id, pending, farmer, qrDataUrl, qrScanned}
 * pending — ещё не вошёл по QR, в хранилище его пока нет.
 */
const entries = new Map();
let selectedId = null;

const selectedEntry = () => entries.get(selectedId) ?? entries.values().next().value ?? null;
const entryName = (entry) =>
  entry.farmer.accountName ?? (entry.pending ? 'Новый аккаунт' : entry.id);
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
    encryptionAvailable: accountsStore.encryptionAvailable(),
    update: updateState,
    autostart: app.getLoginItemSettings().openAtLogin,
    version: app.getVersion(),
  };
}

function pushLog(message, entry = null) {
  const prefix = entry && entries.size > 1 ? `[${entryName(entry)}] ` : '';
  const line = `[${new Date().toLocaleTimeString('ru-RU')}] ${prefix}${message}`;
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
    notify(
      'Выпала карточка!',
      `${entryName(entry)} · ${game.name}: осталось карточек — ${remaining}.`,
    );
  });
  farmer.on('queueDone', () => {
    notify('Фарм завершён', `${entryName(entry)}: все карточки выбиты, очередь пуста.`);
  });

  entries.set(entry.id, entry);
  return entry;
}

/**
 * Вход по QR / обновление токена сохранили аккаунт. Если это был
 * pending-аккаунт, он получает настоящий id (SteamID); если такой
 * аккаунт уже есть — дубль не плодим: обновили токен, pending гасим.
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
    pushLog(`Аккаунт ${saved.accountName ?? saved.id} уже добавлен, токен обновлён.`, entry);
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
    pushLog(`Ошибка: ${err.message}`, entry);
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
  await entry.farmer.logout().catch(() => {}); // стоп + удаление токена из списка
  await accountsStore.remove(id).catch(() => {});
  pushLog(`Аккаунт ${name} удалён.`);
  if (selectedId === id) {
    selectedId = entries.keys().next().value ?? null;
  }
  if (entries.size === 0) {
    // Как раньше при выходе из единственного аккаунта: сразу QR.
    addAccount();
    return;
  }
  pushState();
}

/**
 * Автообновление через GitHub Releases (electron-updater).
 * Работает только в установленной NSIS-версии: в dev и в portable
 * exe обновлять нечего, тихо пропускаем. Скачивание в фоне само,
 * установка — только по кнопке в окне или при обычном выходе,
 * фарм молча не прерываем. Ошибки проверки — только в лог.
 */
function setupAutoUpdate() {
  if (!app.isPackaged || process.env.PORTABLE_EXECUTABLE_DIR) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = null;

  autoUpdater.on('update-available', (info) => {
    updateState = { status: 'downloading', version: info.version, percent: 0 };
    pushLog(`Доступно обновление ${info.version}, скачиваю в фоне…`);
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
    pushLog(`Обновление ${info.version} скачано. Установится при перезапуске.`);
    notify(
      'Обновление готово',
      `Steam Card Farmer ${info.version} скачан. Перезапусти приложение, чтобы установить.`,
    );
    pushState();
  });
  autoUpdater.on('error', (err) => {
    // Нет сети / релиз ещё не опубликован — не пугаем, просто лог.
    pushLog(`Проверка обновлений не удалась: ${err.message}`);
    if (updateState?.status === 'downloading') {
      updateState = null;
      pushState();
    }
  });

  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  check();
  // Раз в 4 часа достаточно: приложение живёт в трее сутками.
  setInterval(check, 4 * 60 * 60 * 1000).unref();
}

function createWindow() {
  window = new BrowserWindow({
    width: 600,
    height: 640,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    minHeight: 340,
    // Liquid glass как у Raycast: безрамочное прозрачное окно, на Windows 11
    // размытие фона делает сама ОС (acrylic), на Win10/Linux стекло рисует CSS.
    frame: false,
    roundedCorners: true,
    transparent: true,
    backgroundColor: '#00000000',
    ...(process.platform === 'win32' ? { backgroundMaterial: 'acrylic' } : {}),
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

  // Закрытие окна = в трей: окно полностью уничтожается, renderer-процесс
  // завершается и не ест ни CPU, ни RAM. Фарм живёт в main-процессе,
  // состояние и лог копятся здесь и отдадутся при следующем открытии.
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

const TRAY_STATUS = {
  farming: 'фарм идёт',
  paused: 'пауза',
  connecting: 'подключаюсь',
  qr: 'жду QR',
  done: 'всё выбито',
  error: 'ошибка',
  stopped: 'остановлен',
  idle: 'остановлен',
};

function updateTrayMenu() {
  if (!tray) return;
  const list = [...entries.values()];
  const anyRunning = list.some(isRunning);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Открыть', click: showWindow },
      { type: 'separator' },
      ...list.map((entry) => ({
        label:
          `${entryName(entry)} — ${TRAY_STATUS[entry.farmer.status] ?? entry.farmer.status}` +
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
        ? { label: 'Стоп все', click: () => list.forEach((e) => e.farmer.stop()) }
        : { label: 'Фармить все', click: () => list.forEach((e) => startEntry(e)) },
      { type: 'separator' },
      {
        label: 'Выход',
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
      ? `Steam Card Farmer — фармят ${farming.length}: ` +
          farming.map((e) => `${entryName(e)} (${e.farmer.currentGame.name})`).join(', ')
      : 'Steam Card Farmer',
  );
}

function createTray() {
  const image = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
  tray = new Tray(image);
  tray.on('click', showWindow);
  updateTrayMenu();
}

ipcMain.handle('farmer:resize', (_event, height) => {
  if (!window || window.isMaximized() || !Number.isFinite(height)) return;
  const target = Math.max(340, Math.min(940, Math.round(height)));
  const [width, current] = window.getContentSize();
  if (Math.abs(current - target) > 2) window.setContentSize(width, target);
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
ipcMain.handle('farmer:install-update', () => {
  if (updateState?.status !== 'downloaded') return;
  quitting = true;
  for (const entry of entries.values()) entry.farmer.stop();
  // Тихая установка и запуск новой версии после неё.
  autoUpdater.quitAndInstall(true, true);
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
    app.setAppUserModelId('com.midicowbell.steam-card-farmer');
    Menu.setApplicationMenu(null);
    createWindow();
    createTray();
    setupAutoUpdate();
    if (!accountsStore.encryptionAvailable()) {
      pushLog('ВНИМАНИЕ: шифрование токенов (safeStorage) недоступно на этой системе.');
    }
    const { accounts, selectedId: savedSelected } = await accountsStore.load();
    for (const account of accounts) createEntry(account);
    selectedId =
      savedSelected && entries.has(savedSelected)
        ? savedSelected
        : (entries.keys().next().value ?? null);
    pushState();
    if (entries.size === 0) {
      addAccount(); // первый запуск: QR для первого аккаунта
    } else {
      for (const entry of entries.values()) startEntry(entry);
    }
  });

  app.on('window-all-closed', () => {
    // Живём в трее, не выходим.
  });

  app.on('before-quit', () => {
    quitting = true;
    for (const entry of entries.values()) entry.farmer.stop();
  });
}
