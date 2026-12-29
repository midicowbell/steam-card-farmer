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

test('ядро: фарм по одной, выпадение, автопереход и конец очереди', async () => {
  const queues = [
    [game(1, 1), game(2, 1)],
    [game(2, 1)],          // карточка из игры 1 выпала
    [],                    // карточка из игры 2 выпала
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
  // Игры запускались строго по одной, в конце — снятие игры.
  assert.deepEqual(client.played.filter((a) => a !== undefined), [1, 2, []]);
  assert.equal(client.persona, SteamUser.EPersonaState.Invisible);
  // Таймер текущей игры: старт и последний дроп отдаются в state.
  const farming = snapshots.filter((st) => st.status === 'farming');
  assert.ok(farming.length >= 2);
  assert.ok(farming.every((st) => st.currentGameSince > 0));
  const afterDrop = snapshots.find((st) => st.lastDropAt != null);
  assert.ok(afterDrop.lastDropAt >= afterDrop.currentGameSince);
});

test('ядро: мёртвый сохранённый токен ведёт к входу по QR', async () => {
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

test('ядро: пауза при игре с другого устройства и стоп', async () => {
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

test('ядро: logout удаляет токен', async () => {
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
