import SteamUser from 'steam-user';
import { qrLogin } from './auth.js';
import { fetchBadgeQueue } from './badges.js';
import { clearSession, loadSession, saveSession } from './session-store.js';

const args = process.argv.slice(2);
const listOnly = args.includes('--list');
const intervalArg = args.indexOf('--interval');
const checkIntervalMs =
  intervalArg >= 0 ? Math.max(1, Number(args[intervalArg + 1]) || 5) * 60_000 : 5 * 60_000;
const appidArg = args.indexOf('--appid');
const forcedAppid = appidArg >= 0 ? Number(args[appidArg + 1]) : null;
const blacklist = new Set(
  (process.env.FARM_BLACKLIST ?? '')
    .split(',')
    .map((value) => Number(value.trim()))
    .filter(Boolean),
);

function log(message) {
  const time = new Date().toLocaleTimeString('ru-RU');
  console.log(`[${time}] ${message}`);
}

if (args.includes('--help')) {
  console.log(`Steam Card Farmer — прототип ядра

Использование:
  npm start                  вход по QR (первый раз) и фарм по очереди значков
  npm run list               только показать очередь игр и выйти
  npm run logout             удалить сохранённый токен входа
  node src/index.js --appid 570        фармить конкретную игру
  node src/index.js --interval 10      проверять выпадения каждые 10 минут

Переменные окружения:
  FARM_BLACKLIST=570,730     AppID игр, которые пропускать

Остановка: Ctrl+C. Папку data/ никому не отправляй — там токен сессии Steam.`);
  process.exit(0);
}

if (args.includes('--logout')) {
  await clearSession();
  log('Сохранённый токен удалён. Следующий запуск попросит вход по QR.');
  process.exit(0);
}

let stopping = false;
let wakeUp = null;

function interruptibleSleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    wakeUp = () => {
      clearTimeout(timer);
      resolve();
    };
  });
}

async function getSession() {
  const saved = await loadSession();
  if (saved) {
    log(`Нашёл сохранённый вход${saved.accountName ? ` (${saved.accountName})` : ''}.`);
    return { session: saved, fromDisk: true };
  }
  const session = await qrLogin(log);
  await saveSession(session);
  log(`Вход выполнен: ${session.accountName}. Токен сохранён в data/session.json.`);
  return { session, fromDisk: false };
}

const client = new SteamUser({ renewRefreshTokens: true });
let cookies = null;
let currentGame = null;
let blockedByOtherSession = false;
let connected = false;
let sessionData = null;

client.on('refreshToken', async (refreshToken) => {
  if (sessionData) {
    sessionData = { ...sessionData, refreshToken };
    await saveSession(sessionData).catch(() => {});
    log('Steam выдал обновлённый токен, сохранил его.');
  }
});

client.on('webSession', (_sessionID, newCookies) => {
  cookies = newCookies;
});

client.on('playingState', (blocked, playingApp) => {
  blockedByOtherSession = blocked;
  if (blocked) {
    log(
      `Аккаунт уже играет в другую игру (AppID ${playingApp}) с другого входа. ` +
        'Фарм на паузе, твою игру не трогаю.',
    );
  } else if (connected && currentGame && !stopping) {
    log(`Пауза снята, продолжаю фарм: ${currentGame.name}.`);
    client.gamesPlayed(currentGame.appid);
  }
});

// Постоянный обработчик: без него фатальная ошибка Steam уронит процесс.
client.on('error', (err) => {
  if (connected && !stopping) {
    log(`Ошибка соединения со Steam: ${err.message}`);
  }
});

client.on('disconnected', (eresult, message) => {
  if (!stopping) {
    log(`Соединение со Steam потеряно (${message ?? eresult}). Переподключаюсь…`);
  }
});

function waitForConnection() {
  return new Promise((resolve, reject) => {
    let loggedOn = false;
    const timeout = setTimeout(
      () => reject(new Error('Steam не ответил за 60 секунд. Проверь интернет и запусти ещё раз.')),
      60_000,
    );

    const cleanup = () => {
      clearTimeout(timeout);
      client.removeListener('loggedOn', onLoggedOn);
      client.removeListener('webSession', maybeDone);
      client.removeListener('error', onError);
    };
    const maybeDone = () => {
      if (loggedOn && cookies) {
        cleanup();
        resolve();
      }
    };
    const onLoggedOn = () => {
      loggedOn = true;
      connected = true;
      client.setPersona(SteamUser.EPersonaState.Invisible);
      maybeDone();
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };

    client.once('loggedOn', onLoggedOn);
    client.once('webSession', maybeDone);
    client.once('error', onError);
  });
}

async function connect() {
  let { session, fromDisk } = await getSession();
  sessionData = session;

  try {
    const waiting = waitForConnection();
    client.logOn({ refreshToken: session.refreshToken });
    await waiting;
  } catch (err) {
    const tokenDead = [5, 15, 27].includes(err.eresult); // InvalidPassword / AccessDenied / Expired
    if (!fromDisk || !tokenDead) throw err;
    log('Сохранённый токен больше не работает. Зайдём по QR заново.');
    await clearSession();
    session = await qrLogin(log);
    sessionData = session;
    await saveSession(session);
    const waiting = waitForConnection();
    client.logOn({ refreshToken: session.refreshToken });
    await waiting;
  }

  log(
    `Подключён к Steam${client.accountInfo?.name ? ` как ${client.accountInfo.name}` : ''}. ` +
      'Статус: невидимка.',
  );
}

// После переподключения steam-user сам входит заново; возвращаем игру и куки.
client.on('loggedOn', () => {
  if (!connected || stopping) return;
  client.setPersona(SteamUser.EPersonaState.Invisible);
  client.webLogOn();
  if (currentGame && !blockedByOtherSession) {
    client.gamesPlayed(currentGame.appid);
    log(`Переподключился, фарм продолжен: ${currentGame.name}.`);
  }
});

async function refreshCookies() {
  await new Promise((resolve) => {
    const timeout = setTimeout(resolve, 15_000);
    client.once('webSession', () => {
      clearTimeout(timeout);
      resolve();
    });
    client.webLogOn();
  });
}

async function loadQueue() {
  let queue;
  try {
    queue = await fetchBadgeQueue(cookies, { log });
  } catch (err) {
    log(`Не удалось прочитать значки (${err.message}). Обновляю веб-сессию и пробую ещё раз…`);
    await refreshCookies();
    queue = await fetchBadgeQueue(cookies, { log });
  }
  return queue.filter((game) => !blacklist.has(game.appid));
}

function printQueue(queue) {
  if (queue.length === 0) {
    log('Очередь пуста: игр с оставшимися карточками нет.');
    return;
  }
  const total = queue.reduce((sum, game) => sum + game.dropsRemaining, 0);
  log(`Игр в очереди: ${queue.length}, карточек осталось всего: ${total}`);
  for (const game of queue) {
    log(`  ${game.name} (AppID ${game.appid}) — осталось карточек: ${game.dropsRemaining}`);
  }
}

async function farm() {
  let queue = await loadQueue();
  printQueue(queue);
  if (listOnly) return;

  let failures = 0;
  while (!stopping) {
    if (forcedAppid) {
      currentGame =
        queue.find((game) => game.appid === forcedAppid) ??
        { appid: forcedAppid, name: `App ${forcedAppid}`, dropsRemaining: null };
    } else {
      currentGame = queue[0] ?? null;
    }

    if (!currentGame) {
      log('Все карточки выбиты. Фармить больше нечего, выхожу.');
      return;
    }
    if (currentGame.dropsRemaining === 0) {
      log(`У игры ${currentGame.name} карточек не осталось. Выхожу.`);
      return;
    }

    if (!blockedByOtherSession) {
      client.gamesPlayed(currentGame.appid);
    }
    log(
      `Фармлю: ${currentGame.name} (AppID ${currentGame.appid})` +
        (currentGame.dropsRemaining != null
          ? `, осталось карточек: ${currentGame.dropsRemaining}`
          : '') +
        `. Проверка каждые ${Math.round(checkIntervalMs / 60_000)} мин, остановка — Ctrl+C.`,
    );

    await interruptibleSleep(checkIntervalMs);
    if (stopping) return;

    let nextQueue;
    try {
      nextQueue = await loadQueue();
      failures = 0;
    } catch (err) {
      failures += 1;
      log(`Проверка значков не удалась (${err.message}). Попытка ${failures} из 3.`);
      if (failures >= 3) {
        throw new Error(
          'Три раза подряд не удалось прочитать значки. ' +
            'Удали data/session.json и зайди по QR заново.',
        );
      }
      continue;
    }

    const updated = nextQueue.find((game) => game.appid === currentGame.appid);
    const before = currentGame.dropsRemaining;
    const after = updated?.dropsRemaining ?? 0;
    if (before != null && after < before) {
      log(`Выпала карточка из ${currentGame.name}! Осталось: ${after}.`);
    } else {
      log(`Проверка: ${currentGame.name}, осталось карточек: ${after}.`);
    }
    queue = nextQueue;
  }
}

process.on('SIGINT', () => {
  if (stopping) process.exit(1);
  stopping = true;
  log('Останавливаю фарм…');
  wakeUp?.();
  try {
    client.gamesPlayed([]);
    client.logOff();
  } catch {
    // Соединения могло уже не быть — это нормально при остановке.
  }
  setTimeout(() => process.exit(0), 500);
});

try {
  await connect();
  await farm();
  client.gamesPlayed([]);
  client.logOff();
  process.exit(0);
} catch (err) {
  console.error(`Ошибка: ${err.message}`);
  process.exit(1);
}
