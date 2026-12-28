import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { saveQrPng } from '../src/auth.js';

test('saveQrPng пишет настоящий PNG-файл', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'scf-qr-'));
  const file = path.join(dir, 'qr-login.png');
  await saveQrPng('https://s.team/q/test-challenge', file);
  const bytes = await readFile(file);
  // PNG signature
  assert.deepEqual([...bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.ok(bytes.length > 500);
});
