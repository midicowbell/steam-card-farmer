import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const dataDir = path.join(projectRoot, 'data');
const sessionFile = path.join(dataDir, 'session.json');

/**
 * Local refresh-token storage.
 *
 * WARNING: in the CLI the token sits in plain JSON. That equals a
 * logged-in Steam session: never send the data/ folder to anyone
 * and never commit it to git. The Electron build encrypts it
 * with OS facilities (safeStorage / DPAPI).
 */
export async function loadSession() {
  try {
    const raw = await readFile(sessionFile, 'utf8');
    const data = JSON.parse(raw);
    if (!data.refreshToken) return null;
    return data;
  } catch {
    return null;
  }
}

export async function saveSession(session) {
  await mkdir(dataDir, { recursive: true });
  const tmpFile = `${sessionFile}.tmp`;
  await writeFile(tmpFile, JSON.stringify(session, null, 2), 'utf8');
  await rename(tmpFile, sessionFile);
  if (process.platform !== 'win32') {
    await chmod(sessionFile, 0o600).catch(() => {});
  }
}

export async function clearSession() {
  await rm(sessionFile, { force: true });
}
