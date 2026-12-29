import assert from 'node:assert/strict';
import { access, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAccountsStore } from '../electron/accounts-store.js';
import { createSecureSessionStore } from '../electron/secure-session.js';

const fakeSafeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from([...plain].reverse().join('')),
  decryptString: (buf) => [...buf.toString()].reverse().join(''),
};

async function tempStore() {
  const dir = await mkdtemp(path.join(tmpdir(), 'scf-accounts-'));
  const file = path.join(dir, 'accounts.json');
  const legacyFile = path.join(dir, 'session.json');
  const store = createAccountsStore({
    file, legacyFile, safeStorage: fakeSafeStorage,
  });
  return { dir, file, legacyFile, store };
}

test('accounts: миграция одиночного session.json без повторного QR', async () => {
  const { file, legacyFile, store } = await tempStore();
  const legacy = createSecureSessionStore({ file: legacyFile, safeStorage: fakeSafeStorage });
  await legacy.saveSession({
    refreshToken: 'old-token', accountName: 'carlos', steamID: '76561198000000001',
  });

  const { accounts, selectedId } = await store.load();
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].accountName, 'carlos');
  assert.equal(accounts[0].refreshToken, 'old-token');
  assert.equal(selectedId, '76561198000000001');
  // Токен в accounts.json зашифрован, legacy-файл удалён.
  assert.ok(!(await readFile(file, 'utf8')).includes('old-token'));
  await assert.rejects(access(legacyFile));

  // Повторная загрузка (новый процесс) видит тот же аккаунт.
  const again = createAccountsStore({ file, legacyFile, safeStorage: fakeSafeStorage });
  assert.equal((await again.load()).accounts.length, 1);
});

test('accounts: тот же SteamID обновляет токен, а не плодит дубль', async () => {
  const { store } = await tempStore();
  await store.upsert({ refreshToken: 't1', accountName: 'a', steamID: '111' });
  await store.upsert({ refreshToken: 't2', accountName: 'b', steamID: '222' });
  const updated = await store.upsert({ refreshToken: 't3', accountName: 'a', steamID: '111' });
  const { accounts, selectedId } = await store.load();
  assert.equal(accounts.length, 2);
  assert.equal(updated.refreshToken, 't3');
  assert.equal(accounts.find((a) => a.id === '111').refreshToken, 't3');
  assert.equal(selectedId, '111'); // первый добавленный остаётся выбранным
});

test('accounts: выбор и удаление аккаунта переживают перезапуск', async () => {
  const { file, legacyFile, store } = await tempStore();
  await store.upsert({ refreshToken: 't1', accountName: 'a', steamID: '111' });
  await store.upsert({ refreshToken: 't2', accountName: 'b', steamID: '222' });
  await store.setSelected('222');
  await store.remove('222');

  const again = createAccountsStore({ file, legacyFile, safeStorage: fakeSafeStorage });
  const { accounts, selectedId } = await again.load();
  assert.deepEqual(accounts.map((a) => a.id), ['111']);
  assert.equal(selectedId, '111'); // выбор переехал на оставшийся
});

test('accounts: адаптер farmer с динамическим id (pending -> SteamID)', async () => {
  const { store } = await tempStore();
  let currentId = 'new-123';
  const saved = [];
  const adapter = store.sessionStoreFor(() => currentId, (a) => saved.push(a.id));

  assert.equal(await adapter.loadSession(), null); // pending: будет QR
  await adapter.saveSession({ refreshToken: 'tok', accountName: 'a', steamID: '111' });
  assert.deepEqual(saved, ['111']);
  currentId = '111'; // main переключил entry на настоящий id
  assert.equal((await adapter.loadSession()).refreshToken, 'tok');

  await adapter.clearSession(); // logout удаляет именно этот аккаунт
  assert.equal((await store.load()).accounts.length, 0);
});
