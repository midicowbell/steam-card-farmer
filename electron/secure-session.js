import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { t } from '../src/i18n.js';

const resolveLang = (lang) => (typeof lang === 'function' ? lang() : lang);

/**
 * Secret storage for Electron in a {encrypted, data} JSON wrapper.
 * If safeStorage is available (DPAPI on Windows, key bound to the
 * Windows user) the contents are encrypted. If not, we write them
 * as-is but honestly marked encrypted:false so the UI can warn.
 */
export function encryptionAvailable(safeStorage) {
  try {
    return Boolean(safeStorage?.isEncryptionAvailable());
  } catch {
    return false;
  }
}

/** Reads encrypted JSON. null — missing or unreadable file. */
export async function readSecureJson(file, safeStorage, log = () => {}, lang = 'ru') {
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    return null;
  }
  try {
    const wrapper = JSON.parse(raw);
    if (wrapper.encrypted) {
      if (!encryptionAvailable(safeStorage)) {
        log(t(resolveLang(lang), 'encryptedNoSafeStorage'));
        return null;
      }
      const plain = safeStorage.decryptString(Buffer.from(wrapper.data, 'base64'));
      return JSON.parse(plain);
    }
    return wrapper.data ?? null;
  } catch {
    return null;
  }
}

export async function writeSecureJson(file, data, safeStorage, log = () => {}, lang = 'ru') {
  await mkdir(path.dirname(file), { recursive: true });
  let wrapper;
  if (encryptionAvailable(safeStorage)) {
    wrapper = {
      encrypted: true,
      data: safeStorage.encryptString(JSON.stringify(data)).toString('base64'),
    };
  } else {
    log(t(resolveLang(lang), 'savedUnencrypted'));
    wrapper = { encrypted: false, data };
  }
  const tmpFile = `${file}.tmp`;
  await writeFile(tmpFile, JSON.stringify(wrapper), 'utf8');
  await rename(tmpFile, file);
}

/** Single-account token store (legacy session.json, migration). */
export function createSecureSessionStore({ file, safeStorage, log = () => {}, lang = 'ru' }) {
  return {
    encryptionAvailable: () => encryptionAvailable(safeStorage),

    async loadSession() {
      const session = await readSecureJson(file, safeStorage, log, lang);
      return session?.refreshToken ? session : null;
    },

    async saveSession(session) {
      await writeSecureJson(file, session, safeStorage, log, lang);
    },

    async clearSession() {
      await rm(file, { force: true });
    },
  };
}
