import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import SteamUser from 'steam-user';
import { SteamCardFarmer } from '../src/farmer.js';

class FakeClient extends EventEmitter {
  constructor({ failFirstLogOn = false } = {}) {
    super();
    this.played = [];
    this.persona = null;
    this.accountInfo = { name: 'tester' };
    this.failFirstLogOn = failFirstLogOn;
    this.logOnCalls = 0;
  }
  logOn() {
    this.logOnCalls += 1;
    queueMicrotask(() => {
      if (this.failFirstLogOn && this.logOnCalls === 1) {
        const err = new Error('expired');
        err.eresult = 27;
        this.emit('error', err);
        return;
      }
      this.emit('loggedOn');
      this.emit('webSession', 'sid', ['steamLoginSecure=abc']);
    });
  }
  setPersona(state) { this.persona = state; }
  gamesPlayed(apps) { this.played.push(apps); }
  webLogOn() {
    queueMicrotask(() => this.emit('webSession', 'sid', ['steamLoginSecure=abc']));
  }
  logOff() { this.loggedOff = true; }
}

function memoryStore(initial = null) {
  return {
    data: initial,
    async loadSession() { return this.data; },
    async saveSession(session) { this.data = session; },
    async clearSession() { this.data = null; },
  };
}

const game = (appid, dropsRemaining) => ({
  appid, name: `Game ${appid}`, dropsRemaining, playtimeHours: 5,
});

test('core: one game at a time, drop, auto-advance, queue end', async () => {
  const queues = [
    [game(1, 1), game(2, 1)],
    [game(2, 1)],          // card from game 1 dropped
    [],                    // card from game 2 dropped
  ];
  let calls = 0;
  const client = new FakeClient();
  const farmer = new SteamCardFarmer({
    sessionStore: memoryStore({ refreshToken: 'tok', accountName: 'tester' }),
    checkIntervalMs: 5,
    createClient: () => client,
    fetchQueueFn: async () => queues[Math.min(calls++, queues.length - 1)],
  });
  const drops = [];
  const snapshots = [];
  farmer.on('state', (st) => snapshots.push(st));
  farmer.on('cardDropped', ({ game: g }) => drops.push(g.appid));
  let done = false;
  farmer.on('queueDone', () => { done = true; });

  await farmer.start();

  assert.deepEqual(drops, [1, 2]);
  assert.equal(done, true);
  assert.equal(farmer.status, 'done');
  // Games ran strictly one at a time, cleared at the end.
  assert.deepEqual(client.played.filter((a) => a !== undefined), [1, 2, []]);
  assert.equal(client.persona, SteamUser.EPersonaState.Invisible);
  // Current-game timer: start and last drop are exposed in state.
  const farming = snapshots.filter((st) => st.status === 'farming');
  assert.ok(farming.length >= 2);
  assert.ok(farming.every((st) => st.currentGameSince > 0));
  const afterDrop = snapshots.find((st) => st.lastDropAt != null);
  assert.ok(afterDrop.lastDropAt >= afterDrop.currentGameSince);
});

test('core: dead saved token leads to QR sign-in', async () => {
  const store = memoryStore({ refreshToken: 'dead', accountName: 'tester' });
  const clients = [new FakeClient({ failFirstLogOn: true }), new FakeClient()];
  let qrShown = null;
  const farmer = new SteamCardFarmer({
    sessionStore: store,
    checkIntervalMs: 5,
    createClient: () => clients.shift(),
    qrLoginFn: async (log, attempts, hooks) => {
      await hooks.onQr('https://s.team/q/test');
      return { refreshToken: 'fresh', accountName: 'tester', steamID: '1' };
    },
    fetchQueueFn: async () => [],
  });
  farmer.on('qr', (url) => { qrShown = url; });

  await farmer.start();

  assert.equal(qrShown, 'https://s.team/q/test');
  assert.equal(store.data.refreshToken, 'fresh');
  assert.equal(farmer.status, 'done');
});

test('core: pause while playing elsewhere, and stop', async () => {
  const client = new FakeClient();
  const farmer = new SteamCardFarmer({
    sessionStore: memoryStore({ refreshToken: 'tok', accountName: 'tester' }),
    checkIntervalMs: 60_000,
    createClient: () => client,
    fetchQueueFn: async () => [game(1, 2)],
  });

  const running = farmer.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(farmer.status, 'farming');
  assert.deepEqual(client.played, [1]);

  client.emit('playingState', true, 730);
  assert.equal(farmer.status, 'paused');
  client.emit('playingState', false, 0);
  assert.equal(farmer.status, 'farming');
  assert.deepEqual(client.played, [1, 1]);

  farmer.stop();
  await running;
  assert.equal(farmer.status, 'stopped');
  assert.deepEqual(client.played.at(-1), []);
});

test('core: logout deletes the token', async () => {
  const store = memoryStore({ refreshToken: 'tok', accountName: 'tester' });
  const farmer = new SteamCardFarmer({
    sessionStore: store,
    createClient: () => new FakeClient(),
    fetchQueueFn: async () => [],
  });
  await farmer.logout();
  assert.equal(store.data, null);
  assert.equal(farmer.status, 'idle');
});

test('core: refund guard skips fresh games, farms the rest', async () => {
  const fresh = { appid: 1, name: 'Fresh', dropsRemaining: 3, playtimeHours: 0.5 };
  const old = { appid: 2, name: 'Old', dropsRemaining: 1, playtimeHours: 30 };
  const queues = [[fresh, old], [fresh]];
  let calls = 0;
  const client = new FakeClient();
  const farmer = new SteamCardFarmer({
    sessionStore: memoryStore({ refreshToken: 'tok', accountName: 'tester' }),
    checkIntervalMs: 5,
    createClient: () => client,
    fetchQueueFn: async () => queues[Math.min(calls++, queues.length - 1)],
  });
  const logs = [];
  farmer.on('log', (m) => logs.push(m));
  await farmer.start();
  assert.deepEqual(client.played.filter((a) => a !== undefined), [2, []]);
  assert.equal(farmer.status, 'refund');
  assert.deepEqual(farmer.refundSkipped.map((g) => g.appid), [1]);
  assert.ok(logs.some((m) => m.includes('Fresh') && m.includes('вернуть')));
});

test('core: all games refundable — nothing farmed, clear status, no queueDone', async () => {
  const client = new FakeClient();
  const farmer = new SteamCardFarmer({
    sessionStore: memoryStore({ refreshToken: 'tok', accountName: 'tester' }),
    checkIntervalMs: 5,
    createClient: () => client,
    fetchQueueFn: async () => [
      { appid: 1, name: 'Fresh', dropsRemaining: 3, playtimeHours: 1 },
    ],
  });
  let done = false;
  farmer.on('queueDone', () => { done = true; });
  await farmer.start();
  assert.equal(farmer.status, 'refund');
  assert.equal(done, false);
  assert.deepEqual(client.played.filter((a) => a !== undefined), [[]]);
});

test('core: refund guard off farms fresh games; blacklist filters queue', async () => {
  const games = [
    { appid: 1, name: 'Fresh', dropsRemaining: 1, playtimeHours: 0.5 },
    { appid: 2, name: 'Banned', dropsRemaining: 1, playtimeHours: 30 },
  ];
  const queues = [games, [games[1]], []];
  let calls = 0;
  const client = new FakeClient();
  const farmer = new SteamCardFarmer({
    sessionStore: memoryStore({ refreshToken: 'tok', accountName: 'tester' }),
    checkIntervalMs: 5,
    refundGuard: false,
    blacklist: new Set([2]),
    createClient: () => client,
    fetchQueueFn: async () => queues[Math.min(calls++, queues.length - 1)],
  });
  await farmer.start();
  assert.deepEqual(client.played.filter((a) => a !== undefined), [1, []]);
  assert.equal(farmer.status, 'done');
  assert.deepEqual(farmer.blacklisted.map((g) => g.appid), [2]);
});

test('core: blacklisting the current game moves to the next, no fake drop', async () => {
  const games = [game(1, 2), game(2, 1)];
  const client = new FakeClient();
  const farmer = new SteamCardFarmer({
    sessionStore: memoryStore({ refreshToken: 'tok', accountName: 'tester' }),
    checkIntervalMs: 60_000,
    createClient: () => client,
    fetchQueueFn: async () => games,
  });
  const drops = [];
  farmer.on('cardDropped', ({ game: g }) => drops.push(g.appid));
  const running = farmer.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(farmer.currentGame.appid, 1);
  farmer.setBlacklist([1]); // wakes the loop, reloads, advances
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(farmer.currentGame.appid, 2);
  assert.deepEqual(drops, []);
  assert.deepEqual(farmer.blacklisted.map((g) => g.appid), [1]);
  farmer.stop();
  await running;
});
