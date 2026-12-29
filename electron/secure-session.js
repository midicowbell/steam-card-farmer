import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Хранение секретов для Electron в JSON-обёртке {encrypted, data}.
 * Если safeStorage доступен (на Windows это DPAPI, ключ привязан к
 * пользователю Windows) — содержимое шифруется. Если нет — пишем как
 * есть, но честно помечаем encrypted:false, чтобы UI показал предупреждение.
 */
export function encryptionAvailable(safeStorage) {
  try {
    return Boolean(safeStorage?.isEncryptionAvailable());
  } catch {
    return false;
  }
}

/** Читает зашифрованный JSON. null — файла нет или он нечитаем. */
export async function readSecureJson(file, safeStorage, log = () => {}) {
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
        log('Данные зашифрованы, но safeStorage сейчас недоступен — нужен вход по QR.');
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

export async function writeSecureJson(file, data, safeStorage, log = () => {}) {
  await mkdir(path.dirname(file), { recursive: true });
  let wrapper;
  if (encryptionAvailable(safeStorage)) {
    wrapper = {
      encrypted: true,
      data: safeStorage.encryptString(JSON.stringify(data)).toString('base64'),
    };
  } else {
    log('ВНИМАНИЕ: safeStorage недоступен, данные сохранены без шифрования.');
    wrapper = { encrypted: false, data };
  }
  const tmpFile = `${file}.tmp`;
  await writeFile(tmpFile, JSON.stringify(wrapper), 'utf8');
  await rename(tmpFile, file);
}

/** Одноаккаунтное хранилище токена (legacy session.json, миграция). */
export function createSecureSessionStore({ file, safeStorage, log = () => {} }) {
  return {
    encryptionAvailable: () => encryptionAvailable(safeStorage),

    async loadSession() {
      const session = await readSecureJson(file, safeStorage, log);
      return session?.refreshToken ? session : null;
    },

    async saveSession(session) {
      await writeSecureJson(file, session, safeStorage, log);
    },

    async clearSession() {
      await rm(file, { force: true });
    },
  };
}
