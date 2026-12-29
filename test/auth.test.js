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

test('_disconnectIfApplicable does not crash on a closed socket (steam-session bug)', () => {
  const transport = Object.create(WebSocketCMTransport.prototype);
  transport._websocket = null;
  assert.doesNotThrow(() => transport._disconnectIfApplicable());
});

test('createLoginSession sets loginTimeout to 3 minutes, not the 30s default', () => {
  const session = createLoginSession();
  assert.equal(session.loginTimeout, 180_000);
});

test('saveQrPng writes a real PNG file', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'scf-qr-'));
  const file = path.join(dir, 'qr-login.png');
  await saveQrPng('https://s.team/q/test-challenge', file);
  const bytes = await readFile(file);
  // PNG signature
  assert.deepEqual([...bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.ok(bytes.length > 500);
});
