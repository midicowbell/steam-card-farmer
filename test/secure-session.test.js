import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSecureSessionStore } from '../electron/secure-session.js';

const fakeSafeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from([...plain].reverse().join('')),
  decryptString: (buf) => [...buf.toString()].reverse().join(''),
};

test('secure-session: token is encrypted and read back', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'scf-secure-'));
  const file = path.join(dir, 'session.json');
  const store = createSecureSessionStore({ file, safeStorage: fakeSafeStorage });
  await store.saveSession({ refreshToken: 'secret-token', accountName: 'tester' });

  const raw = await readFile(file, 'utf8');
  assert.ok(!raw.includes('secret-token'), 'token must not be stored in plain text');
  assert.equal(JSON.parse(raw).encrypted, true);
  assert.deepEqual(await store.loadSession(), {
    refreshToken: 'secret-token',
    accountName: 'tester',
  });

  await store.clearSession();
  assert.equal(await store.loadSession(), null);
});

test('secure-session: without safeStorage honestly marks encrypted:false', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'scf-plain-'));
  const file = path.join(dir, 'session.json');
  const warnings = [];
  const store = createSecureSessionStore({
    file,
    safeStorage: { isEncryptionAvailable: () => false },
    log: (m) => warnings.push(m),
  });
  assert.equal(store.encryptionAvailable(), false);
  await store.saveSession({ refreshToken: 'tok' });
  assert.equal(JSON.parse(await readFile(file, 'utf8')).encrypted, false);
  assert.ok(warnings.length > 0);
  assert.deepEqual(await store.loadSession(), { refreshToken: 'tok' });
});
