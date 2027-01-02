import { EventEmitter } from 'node:events';
import SteamUser from 'steam-user';
import { qrLogin } from './auth.js';
import { fetchBadgeQueue, partitionQueue } from './badges.js';
import * as defaultSessionStore from './session-store.js';
import { normalizeLang, t } from './i18n.js';

/**
 * Reusable farmer core: one logic for CLI and Electron.
 *
 * Events:
 *   'log'         (message) — log line without timestamp
 *   'state'       (state)   — state snapshot for the UI
 *   'qr'          (url)     — new QR challenge URL for sign-in
 *   'qrScanned'   ()        — QR scanned, waiting for confirmation
 *   'cardDropped' ({game, remaining})
 *   'queueDone'   ()
 *
 * Games farm strictly one at a time: with several at once
 * Steam barely drops cards then; parallel farming only hurts.
 */
export class SteamCardFarmer extends EventEmitter {
  constructor({
    sessionStore = defaultSessionStore,
    checkIntervalMs = 5 * 60_000,
    blacklist = new Set(),
    refundGuard = true,
    forcedAppid = null,
    createClient = () => new SteamUser({ renewRefreshTokens: true }),
    qrLoginFn = qrLogin,
    fetchQueueFn = fetchBadgeQueue,
    qrHooks = {},
    lang = 'ru',
  } = {}) {
    super();
    this.sessionStore = sessionStore;
    this.checkIntervalMs = checkIntervalMs;
    this.blacklist = new Set(blacklist);
    this.refundGuard = refundGuard !== false;
    this.forcedAppid = forcedAppid;
    this.createClient = createClient;
    this.qrLoginFn = qrLoginFn;
    this.fetchQueueFn = fetchQueueFn;
    this.qrHooks = qrHooks;
    this.lang = normalizeLang(lang);

    this.status = 'idle'; // idle|qr|connecting|farming|paused|stopped|done|refund|error
    this.accountName = null;
    this.queue = [];
    this.refundSkipped = []; // games held back by the refund guard
    this.blacklisted = []; // games held back by the blacklist
    this._lastGames = []; // last badge games with drops, before skipping
    this._skippedSignature = '';
    this.currentGame = null;
    this.currentGameSince = null; // when farming of the current game started (ms)
    this.lastDropAt = null; // last drop in the current game (ms)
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
      refundSkipped: this.refundSkipped,
      blacklisted: this.blacklisted,
      refundGuard: this.refundGuard,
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

  /** Switch the language of future log lines (UI language toggle). */
  setLanguage(lang) {
    this.lang = normalizeLang(lang);
  }

  /**
   * Live settings from the window: refund guard on/off, blacklist.
   * Re-partitions the last known games at once (so the UI updates
   * without a badge refetch) and wakes a farming loop, which reloads
   * the queue and moves off a game that just became skipped.
   */
  setRefundGuard(enabled) {
    this.refundGuard = Boolean(enabled);
    this.#applyPartition();
    this.wakeUp?.();
  }

  setBlacklist(appids) {
    this.blacklist = new Set(appids);
    this.#applyPartition();
    this.wakeUp?.();
  }

  #applyPartition() {
    const { queue, refundSkipped, blacklisted } = partitionQueue(this._lastGames, {
      blacklist: this.blacklist,
      refundGuard: this.refundGuard,
    });
    this.queue = queue;
    this.refundSkipped = refundSkipped;
    this.blacklisted = blacklisted;
    this.#logSkipped();
    this.#emitState();
    return queue;
  }

  // Log skipped games only when the set changes — the queue reloads
  // every few minutes and must not spam the same lines.
  #logSkipped() {
    const signature = [
      ...this.refundSkipped.map((g) => `r${g.appid}`),
      ...this.blacklisted.map((g) => `b${g.appid}`),
    ].join(',');
    if (signature === this._skippedSignature) return;
    this._skippedSignature = signature;
    for (const game of this.refundSkipped) {
      this.log(this.#t('refundSkippedLog', {
        game: game.name, appid: game.appid, hours: game.playtimeHours,
      }));
    }
    for (const game of this.blacklisted) {
      this.log(this.#t('blacklistedLog', { game: game.name, appid: game.appid }));
    }
  }

  #t(key, params) {
    return t(this.lang, key, params);
  }

  async #getSession() {
    const saved = await this.sessionStore.loadSession();
    if (saved) {
      this.log(this.#t('savedLoginFound', { who: saved.accountName ? ` (${saved.accountName})` : '' }));
      return { session: saved, fromDisk: true };
    }
    const session = await this.#qrLogin();
    await this.sessionStore.saveSession(session);
    this.log(this.#t('loginDone', { name: session.accountName }));
    return { session, fromDisk: false };
  }

  async #qrLogin() {
    this.#setStatus('qr');
    return this.qrLoginFn((message) => this.log(message), 5, {
      ...this.qrHooks,
      lang: this.lang,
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
        this.log(this.#t('tokenRenewed'));
      }
    });

    client.on('webSession', (_sessionID, newCookies) => {
      this.cookies = newCookies;
    });

    client.on('playingState', (blocked, playingApp) => {
      this.blocked = blocked;
      if (blocked) {
        this.log(this.#t('blockedPlaying', { appid: playingApp }));
        if (this.status === 'farming') this.#setStatus('paused');
        else this.#emitState();
      } else if (this.connected && this.currentGame && !this.stopping) {
        this.log(this.#t('resumedFarming', { game: this.currentGame.name }));
        client.gamesPlayed(this.currentGame.appid);
        this.#setStatus('farming');
      } else {
        this.#emitState();
      }
    });

    // Permanent handler: without it a fatal Steam error crashes the process.
    client.on('error', (err) => {
      if (this.connected && !this.stopping) {
        this.log(this.#t('steamConnError', { message: err.message }));
      }
    });

    client.on('disconnected', (eresult, message) => {
      if (!this.stopping) {
        this.log(this.#t('steamConnLost', { message: message ?? eresult }));
      }
    });

    // After reconnect steam-user logs in again itself; restore game and cookies.
    client.on('loggedOn', () => {
      if (!this.connected || this.stopping) return;
      client.setPersona(SteamUser.EPersonaState.Invisible);
      client.webLogOn();
      if (this.currentGame && !this.blocked) {
        client.gamesPlayed(this.currentGame.appid);
        this.log(this.#t('reconnected', { game: this.currentGame.name }));
      }
    });
  }

  #waitForConnection(client) {
    return new Promise((resolve, reject) => {
      let loggedOn = false;
      const timeout = setTimeout(
        () => reject(new Error(this.#t('steamNoAnswer'))),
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
      this.log(this.#t('tokenDead'));
      await this.sessionStore.clearSession();
      session = await this.#qrLogin();
      this.sessionData = session;
      this.accountName = session.accountName ?? null;
      await this.sessionStore.saveSession(session);
      this.#setStatus('connecting');
      await this.#connectWithToken(session);
    }

    this.accountName = this.client.accountInfo?.name ?? this.accountName;
    this.log(this.#t('connectedAs', { who: this.accountName ? ` (${this.accountName})` : '' }));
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
        lang: this.lang,
      });
    } catch (err) {
      this.log(this.#t('badgesReadFailed', { message: err.message }));
      await this.#refreshCookies();
      queue = await this.fetchQueueFn(this.cookies, {
        log: (message) => this.log(message),
        lang: this.lang,
      });
    }
    // fetchQueueFn returns every game with drops; skipping is ours.
    // An explicit --appid is the user's own choice and bypasses both
    // the blacklist and the refund guard.
    this._lastGames = queue;
    if (this.forcedAppid) {
      this.refundSkipped = [];
      this.blacklisted = [];
      this._skippedSignature = '';
      return queue;
    }
    return this.#applyPartition();
  }

  #printQueue(queue) {
    if (queue.length === 0) {
      this.log(this.#t(this.refundSkipped.length ? 'queueOnlyRefundable' : 'queueEmpty'));
      return;
    }
    const total = queue.reduce((sum, game) => sum + game.dropsRemaining, 0);
    this.log(this.#t('queueSummary', { games: queue.length, cards: total }));
    for (const game of queue) {
      this.log(this.#t('queueLine', { game: game.name, appid: game.appid, remaining: game.dropsRemaining }));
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
        if (this.refundSkipped.length) {
          // Nothing farmable, but cards remain behind the refund guard:
          // not "done", and no queueDone notification.
          this.log(this.#t('onlyRefundableLog', { games: this.refundSkipped.length }));
          this.#setStatus('refund');
          return;
        }
        this.log(this.#t('allDoneLog'));
        this.#setStatus('done');
        this.emit('queueDone');
        return;
      }
      if (this.currentGame.dropsRemaining === 0) {
        this.log(this.#t('gameNoCards', { game: this.currentGame.name }));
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
      this.log(this.#t('farmingGame', {
        game: this.currentGame.name,
        appid: this.currentGame.appid,
        cards: this.currentGame.dropsRemaining != null
          ? this.#t('farmingCardsLeft', { remaining: this.currentGame.dropsRemaining })
          : '',
        minutes: Math.max(1, Math.round(this.checkIntervalMs / 60_000)),
      }));

      await this.#sleep(this.checkIntervalMs);
      if (this.stopping) return;

      let nextQueue;
      try {
        nextQueue = await this.#loadQueue();
        failures = 0;
      } catch (err) {
        failures += 1;
        this.log(this.#t('badgeCheckFailed', { message: err.message, attempt: failures }));
        if (failures >= 3) {
          throw new Error(this.#t('badgeCheckGaveUp'));
        }
        continue;
      }

      const updated = nextQueue.find((game) => game.appid === this.currentGame.appid);
      const nowSkipped = !updated && (
        this.refundSkipped.some((g) => g.appid === this.currentGame.appid) ||
        this.blacklisted.some((g) => g.appid === this.currentGame.appid)
      );
      const before = this.currentGame.dropsRemaining;
      const after = updated?.dropsRemaining ?? 0;
      if (nowSkipped) {
        this.log(this.#t('currentNowSkipped', { game: this.currentGame.name }));
        queue = nextQueue;
        this.queue = queue;
        this.currentGame = null;
        this.currentGameSince = null;
        this.lastDropAt = null;
        this._timedAppid = null;
        this.#emitState();
        continue;
      }
      if (before != null && after < before) {
        this.lastDropAt = Date.now();
        this.log(this.#t('cardDroppedLog', { game: this.currentGame.name, remaining: after }));
        this.emit('cardDropped', { game: this.currentGame, remaining: after });
      } else {
        this.log(this.#t('checkLog', { game: this.currentGame.name, remaining: after }));
      }
      queue = nextQueue;
      this.queue = queue;
      this.#emitState();
    }
  }

  /** Start: sign in, load the queue, farm until stopped/done. */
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
        if (!['done', 'error', 'refund'].includes(this.status)) {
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
      // The connection may already be gone — normal when stopping.
    }
  }

  /** Clean stop: clear the game, log off Steam, wake the loop. */
  stop() {
    if (this.stopping) return;
    this.stopping = true;
    this.log(this.#t('stopping'));
    this.wakeUp?.();
    this.#disconnect();
    if (this.status === 'farming' || this.status === 'paused') {
      this.#setStatus('stopped');
    }
  }

  /** Sign out: stop farming and delete the saved token. */
  async logout() {
    this.stop();
    // Let the loop finish so it does not save the token back.
    await this.running?.catch(() => {});
    await this.sessionStore.clearSession();
    this.sessionData = null;
    this.accountName = null;
    this.queue = [];
    this.refundSkipped = [];
    this.blacklisted = [];
    this._lastGames = [];
    this._skippedSignature = '';
    this.currentGame = null;
    this.currentGameSince = null;
    this.lastDropAt = null;
    this._timedAppid = null;
    this.error = null;
    this.stopping = false;
    this.#setStatus('idle');
    this.log(this.#t('tokenDeleted'));
  }
}
