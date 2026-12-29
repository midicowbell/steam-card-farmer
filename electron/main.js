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
import { SteamCardFarmer } from '../src/farmer.js';
import { createSecureSessionStore } from './secure-session.js';

// UI простой и статичный: GPU-процесс не нужен, экономим память в фоне.
app.disableHardwareAcceleration();

const here = path.dirname(fileURLToPath(import.meta.url));
const iconPath = path.join(here, '..', 'assets', 'icon.png');

let window = null;
let tray = null;
let quitting = false;
const logLines = [];

const sessionStore = createSecureSessionStore({
  file: path.join(app.getPath('userData'), 'session.json'),
  safeStorage,
  log: (message) => pushLog(message),
});

const farmer = new SteamCardFarmer({
  sessionStore,
  qrHooks: { terminal: false },
});

let qrDataUrl = null;
let qrScanned = false;

function uiState() {
  return {
    ...farmer.getState(),
    qrDataUrl,
    qrScanned,
    encryptionAvailable: sessionStore.encryptionAvailable(),
    autostart: app.getLoginItemSettings().openAtLogin,
    version: app.getVersion(),
  };
}

function pushLog(message) {
  const line = `[${new Date().toLocaleTimeString('ru-RU')}] ${message}`;
  logLines.push(line);
  if (logLines.length > 300) logLines.shift();
  window?.webContents.send('farmer:log', line);
}

function pushState() {
  window?.webContents.send('farmer:state', uiState());
  updateTrayMenu();
}

farmer.on('log', pushLog);
farmer.on('state', pushState);
farmer.on('qr', async (url) => {
  qrScanned = false;
  try {
    qrDataUrl = await QRCode.toDataURL(url, { width: 280, margin: 2 });
  } catch {
    qrDataUrl = null;
  }
  pushState();
});
farmer.on('qrScanned', () => {
  qrScanned = true;
  pushState();
});
farmer.on('cardDropped', ({ game, remaining }) => {
  notify('Выпала карточка!', `${game.name}: осталось карточек — ${remaining}.`);
});
farmer.on('queueDone', () => {
  notify('Фарм завершён', 'Все карточки выбиты, очередь пуста.');
});

function notify(title, body) {
  if (Notification.isSupported()) {
    new Notification({ title, body, icon: iconPath }).show();
  }
}

async function startFarming() {
  qrDataUrl = null;
  qrScanned = false;
  try {
    await farmer.start();
  } catch (err) {
    pushLog(`Ошибка: ${err.message}`);
  } finally {
    pushState();
  }
}

function createWindow() {
  window = new BrowserWindow({
    width: 620,
    height: 640,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    minHeight: 340,
    // Liquid glass как у Raycast: безрамочное прозрачное окно, на Windows 11
    // размытие фона делает сама ОС (acrylic), на Win10/Linux стекло рисует CSS.
    frame: false,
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

function updateTrayMenu() {
  if (!tray) return;
  const farming = ['farming', 'paused', 'connecting', 'qr'].includes(farmer.status);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Открыть', click: showWindow },
      farming
        ? { label: 'Стоп', click: () => farmer.stop() }
        : { label: 'Фармить', click: () => startFarming() },
      { type: 'separator' },
      {
        label: 'Выход',
        click: () => {
          quitting = true;
          farmer.stop();
          app.quit();
        },
      },
    ]),
  );
  const current = farmer.currentGame;
  tray.setToolTip(
    farming && current
      ? `Steam Card Farmer — фармлю ${current.name}`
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
  startFarming();
  return uiState();
});
ipcMain.handle('farmer:stop', () => {
  farmer.stop();
  return uiState();
});
ipcMain.handle('farmer:logout', async () => {
  await farmer.logout();
  qrDataUrl = null;
  qrScanned = false;
  pushState();
  // Сразу показываем новый QR для входа.
  startFarming();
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

  app.whenReady().then(() => {
    app.setAppUserModelId('com.midicowbell.steam-card-farmer');
    Menu.setApplicationMenu(null);
    createWindow();
    createTray();
    if (!sessionStore.encryptionAvailable()) {
      pushLog('ВНИМАНИЕ: шифрование токена (safeStorage) недоступно на этой системе.');
    }
    startFarming();
  });

  app.on('window-all-closed', () => {
    // Живём в трее, не выходим.
  });

  app.on('before-quit', () => {
    quitting = true;
    farmer.stop();
  });
}
