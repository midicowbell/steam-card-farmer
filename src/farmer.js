import { EventEmitter } from 'node:events';
import SteamUser from 'steam-user';
import { qrLogin } from './auth.js';
import { fetchBadgeQueue } from './badges.js';
import * as defaultSessionStore from './session-store.js';

/**
 * Переиспользуемое ядро фармера: одна логика для CLI и Electron.
 *
 * События:
 *   'log'         (message) — строка лога без времени
 *   'state'       (state)   — снимок состояния для UI
 *   'qr'          (url)     — новый QR challenge URL для входа
 *   'qrScanned'   ()        — QR отсканировали, ждём подтверждение
 *   'cardDropped' ({game, remaining})
 *   'queueDone'   ()
 *
 * Игры фармятся строго по одной: при нескольких играх одновременно
 * Steam почти не даёт карточки, параллельный фарм только вредит.
 */
export class SteamCardFarmer extends EventEmitter {
  constructor({
    sessionStore = defaultSessionStore,
    checkIntervalMs = 5 * 60_000,
    blacklist = new Set(),
    forcedAppid = null,
    createClient = () => new SteamUser({ renewRefreshTokens: true }),
    qrLoginFn = qrLogin,
    fetchQueueFn = fetchBadgeQueue,
    qrHooks = {},
  } = {}) {
    super();
    this.sessionStore = sessionStore;
    this.checkIntervalMs = checkIntervalMs;
    this.blacklist = blacklist;
    this.forcedAppid = forcedAppid;
    this.createClient = createClient;
    this.qrLoginFn = qrLoginFn;
    this.fetchQueueFn = fetchQueueFn;
    this.qrHooks = qrHooks;

    this.status = 'idle'; // idle|qr|connecting|farming|paused|stopped|done|error
    this.accountName = null;
    this.queue = [];
    this.currentGame = null;
    this.currentGameSince = null; // когда начали фармить текущую игру (ms)
    this.lastDropAt = null; // последний дроп в текущей игре (ms)
    this.blocked = false;
    this.error = null;

    this.client = null;
    this.cookies = null;
    this.connected = false;
    this.sessionData = null;
    this.stopping = false;
    this.running = null;
    this.wakeUp = null;
  }

  getState() {
    const totalCards = this.queue.reduce(
      (sum, game) => sum + (game.dropsRemaining ?? 0),
      0,
    );
    return {
      status: this.status,
      accountName: this.accountName,
      queue: this.queue,
      currentGame: this.currentGame,
      currentGameSince: this.currentGameSince,
      lastDropAt: this.lastDropAt,
      blocked: this.blocked,
      totalCards,
      error: this.error,
    };
  }

  #setStatus(status) {
    this.status = status;
    this.emit('state', this.getState());
  }

  #emitState() {
    this.emit('state', this.getState());
  }

  log(message) {
    this.emit('log', message);
  }

  async #getSession() {
    const saved = await this.sessionStore.loadSession();
    if (saved) {
      this.log(`Нашёл сохранённый вход${saved.accountName ? ` (${saved.accountName})` : ''}.`);
      return { session: saved, fromDisk: true };
    }
    const session = await this.#qrLogin();
    await this.sessionStore.saveSession(session);
    this.log(`Вход выполнен: ${session.accountName}. Токен сохранён.`);
    return { session, fromDisk: false };
  }

  async #qrLogin() {
    this.#setStatus('qr');
    return this.qrLoginFn((message) => this.log(message), 5, {
      ...this.qrHooks,
      onQr: async (url) => {
        this.emit('qr', url);
        await this.qrHooks.onQr?.(url);
      },
      onScanned: () => {
        this.emit('qrScanned');
        this.qrHooks.onScanned?.();
      },
    });
  }

  #attachClientHandlers(client) {
    client.on('refreshToken', async (refreshToken) => {
      if (this.sessionData) {
        this.sessionData = { ...this.sessionData, refreshToken };
        await this.sessionStore.saveSession(this.sessionData).catch(() => {});
        this.log('Steam выдал обновлённый токен, сохранил его.');
      }
    });

    client.on('webSession', (_sessionID, newCookies) => {
      this.cookies = newCookies;
    });

    client.on('playingState', (blocked, playingApp) => {
      this.blocked = blocked;
      if (blocked) {
        this.log(
          `Аккаунт уже играет в другую игру (AppID ${playingApp}) с другого входа. ` +
            'Фарм на паузе, твою игру не трогаю.',
        );
        if (this.status === 'farming') this.#setStatus('paused');
        else this.#emitState();
      } else if (this.connected && this.currentGame && !this.stopping) {
        this.log(`Пауза снята, продолжаю фарм: ${this.currentGame.name}.`);
        client.gamesPlayed(this.currentGame.appid);
        this.#setStatus('farming');
      } else {
        this.#emitState();
      }
    });

    // Постоянный обработчик: без него фатальная ошибка Steam уронит процесс.
    client.on('error', (err) => {
      if (this.connected && !this.stopping) {
        this.log(`Ошибка соединения со Steam: ${err.message}`);
      }
    });

    client.on('disconnected', (eresult, message) => {
      if (!this.stopping) {
        this.log(`Соединение со Steam потеряно (${message ?? eresult}). Переподключаюсь…`);
      }
    });

    // После переподключения steam-user сам входит заново; возвращаем игру и куки.
    client.on('loggedOn', () => {
      if (!this.connected || this.stopping) return;
      client.setPersona(SteamUser.EPersonaState.Invisible);
      client.webLogOn();
      if (this.currentGame && !this.blocked) {
        client.gamesPlayed(this.currentGame.appid);
        this.log(`Переподключился, фарм продолжен: ${this.currentGame.name}.`);
      }
    });
  }

  #waitForConnection(client) {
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
        if (loggedOn && this.cookies) {
          cleanup();
          resolve();
        }
      };
      const onLoggedOn = () => {
        loggedOn = true;
        this.connected = true;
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

  async #connectWithToken(session) {
    this.cookies = null;
    this.connected = false;
    const client = this.createClient();
    this.client = client;
    this.#attachClientHandlers(client);
    const waiting = this.#waitForConnection(client);
    client.logOn({ refreshToken: session.refreshToken });
    await waiting;
  }

  async #connect() {
    let { session, fromDisk } = await this.#getSession();
    this.sessionData = session;
    this.accountName = session.accountName ?? null;
    this.#setStatus('connecting');

    try {
      await this.#connectWithToken(session);
    } catch (err) {
      const tokenDead = [5, 15, 27].includes(err.eresult); // InvalidPassword / AccessDenied / Expired
      if (!fromDisk || !tokenDead) throw err;
      this.log('Сохранённый токен больше не работает. Зайдём по QR заново.');
      await this.sessionStore.clearSession();
      session = await this.#qrLogin();
      this.sessionData = session;
      this.accountName = session.accountName ?? null;
      await this.sessionStore.saveSession(session);
      this.#setStatus('connecting');
      await this.#connectWithToken(session);
    }

    this.accountName = this.client.accountInfo?.name ?? this.accountName;
    this.log(
      `Подключён к Steam${this.accountName ? ` как ${this.accountName}` : ''}. ` +
        'Статус: невидимка.',
    );
    this.#emitState();
  }

  async #refreshCookies() {
    await new Promise((resolve) => {
      const timeout = setTimeout(resolve, 15_000);
      this.client.once('webSession', () => {
        clearTimeout(timeout);
        resolve();
      });
      this.client.webLogOn();
    });
  }

  async #loadQueue() {
    let queue;
    try {
      queue = await this.fetchQueueFn(this.cookies, {
        log: (message) => this.log(message),
      });
    } catch (err) {
      this.log(`Не удалось прочитать значки (${err.message}). Обновляю веб-сессию и пробую ещё раз…`);
      await this.#refreshCookies();
      queue = await this.fetchQueueFn(this.cookies, {
        log: (message) => this.log(message),
      });
    }
    return queue.filter((game) => !this.blacklist.has(game.appid));
  }

  #printQueue(queue) {
    if (queue.length === 0) {
      this.log('Очередь пуста: игр с оставшимися карточками нет.');
      return;
    }
    const total = queue.reduce((sum, game) => sum + game.dropsRemaining, 0);
    this.log(`Игр в очереди: ${queue.length}, карточек осталось всего: ${total}`);
    for (const game of queue) {
      this.log(`  ${game.name} (AppID ${game.appid}) — осталось карточек: ${game.dropsRemaining}`);
    }
  }

  #sleep(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.wakeUp = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  async #farmLoop(listOnly) {
    let queue = await this.#loadQueue();
    this.queue = queue;
    this.#printQueue(queue);
    this.#emitState();
    if (listOnly) return;

    let failures = 0;
    while (!this.stopping) {
      if (this.forcedAppid) {
        this.currentGame =
          queue.find((game) => game.appid === this.forcedAppid) ??
          { appid: this.forcedAppid, name: `App ${this.forcedAppid}`, dropsRemaining: null };
      } else {
        this.currentGame = queue[0] ?? null;
      }

      if (!this.currentGame) {
        this.currentGameSince = null;
        this.lastDropAt = null;
        this.log('Все карточки выбиты. Фармить больше нечего.');
        this.#setStatus('done');
        this.emit('queueDone');
        return;
      }
      if (this.currentGame.dropsRemaining === 0) {
        this.log(`У игры ${this.currentGame.name} карточек не осталось.`);
        this.#setStatus('done');
        this.emit('queueDone');
        return;
      }

      if (this.currentGameSince == null || this._timedAppid !== this.currentGame.appid) {
        this._timedAppid = this.currentGame.appid;
        this.currentGameSince = Date.now();
        this.lastDropAt = null;
      }
      if (!this.blocked) {
        this.client.gamesPlayed(this.currentGame.appid);
      }
      this.#setStatus(this.blocked ? 'paused' : 'farming');
      this.log(
        `Фармлю: ${this.currentGame.name} (AppID ${this.currentGame.appid})` +
          (this.currentGame.dropsRemaining != null
            ? `, осталось карточек: ${this.currentGame.dropsRemaining}`
            : '') +
          `. Проверка каждые ${Math.max(1, Math.round(this.checkIntervalMs / 60_000))} мин.`,
      );

      await this.#sleep(this.checkIntervalMs);
      if (this.stopping) return;

      let nextQueue;
      try {
        nextQueue = await this.#loadQueue();
        failures = 0;
      } catch (err) {
        failures += 1;
        this.log(`Проверка значков не удалась (${err.message}). Попытка ${failures} из 3.`);
        if (failures >= 3) {
          throw new Error(
            'Три раза подряд не удалось прочитать значки. ' +
              'Выйди из аккаунта и зайди по QR заново.',
          );
        }
        continue;
      }

      const updated = nextQueue.find((game) => game.appid === this.currentGame.appid);
      const before = this.currentGame.dropsRemaining;
      const after = updated?.dropsRemaining ?? 0;
      if (before != null && after < before) {
        this.lastDropAt = Date.now();
        this.log(`Выпала карточка из ${this.currentGame.name}! Осталось: ${after}.`);
        this.emit('cardDropped', { game: this.currentGame, remaining: after });
      } else {
        this.log(`Проверка: ${this.currentGame.name}, осталось карточек: ${after}.`);
      }
      queue = nextQueue;
      this.queue = queue;
      this.#emitState();
    }
  }

  /** Запуск: вход, очередь и фарм до остановки/конца очереди. */
  start({ listOnly = false } = {}) {
    if (this.running) return this.running;
    this.currentGameSince = null;
    this.lastDropAt = null;
    this._timedAppid = null;
    this.stopping = false;
    this.error = null;
    this.running = (async () => {
      try {
        await this.#connect();
        if (this.stopping) return;
        await this.#farmLoop(listOnly);
      } catch (err) {
        if (!this.stopping) {
          this.error = err.message;
          this.#setStatus('error');
        }
        throw err;
      } finally {
        this.running = null;
        if (this.status !== 'done' && this.status !== 'error') {
          this.#setStatus(this.stopping ? 'stopped' : 'idle');
        }
        this.#disconnect();
      }
    })();
    return this.running;
  }

  #disconnect() {
    this.connected = false;
    try {
      this.client?.gamesPlayed([]);
      this.client?.logOff();
    } catch {
      // Соединения могло уже не быть — это нормально при остановке.
    }
  }

  /** Корректная остановка: снять игру, выйти из Steam, разбудить цикл. */
  stop() {
    if (this.stopping) return;
    this.stopping = true;
    this.log('Останавливаю фарм…');
    this.wakeUp?.();
    this.#disconnect();
    if (this.status === 'farming' || this.status === 'paused') {
      this.#setStatus('stopped');
    }
  }

  /** Выход из аккаунта: остановить фарм и удалить сохранённый токен. */
  async logout() {
    this.stop();
    // Даём циклу завершиться, чтобы он не сохранил токен обратно.
    await this.running?.catch(() => {});
    await this.sessionStore.clearSession();
    this.sessionData = null;
    this.accountName = null;
    this.queue = [];
    this.currentGame = null;
    this.currentGameSince = null;
    this.lastDropAt = null;
    this._timedAppid = null;
    this.error = null;
    this.stopping = false;
    this.#setStatus('idle');
    this.log('Сохранённый токен удалён. Следующий запуск попросит вход по QR.');
  }
}
