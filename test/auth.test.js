import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createLoginSession,
  saveQrPng,
  WebSocketCMTransport,
} from '../src/auth.js';

test('_disconnectIfApplicable не падает, когда сокет уже закрыт (баг steam-session)', () => {
  const transport = Object.create(WebSocketCMTransport.prototype);
  transport._websocket = null;
  assert.doesNotThrow(() => transport._disconnectIfApplicable());
});

test('createLoginSession ставит loginTimeout 3 минуты, а не дефолтные 30 секунд', () => {
  const session = createLoginSession();
  assert.equal(session.loginTimeout, 180_000);
});

test('saveQrPng пишет настоящий PNG-файл', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'scf-qr-'));
  const file = path.join(dir, 'qr-login.png');
  await saveQrPng('https://s.team/q/test-challenge', file);
  const bytes = await readFile(file);
  // PNG signature
  assert.deepEqual([...bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.ok(bytes.length > 500);
});
