import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Хранение токена сессии для Electron.
 * Если safeStorage доступен (на Windows это DPAPI, ключ привязан к
 * пользователю Windows) — токен шифруется. Если нет — пишем как есть,
 * но честно помечаем encrypted:false, чтобы UI показал предупреждение.
 */
export function createSecureSessionStore({ file, safeStorage, log = () => {} }) {
  const encryptionAvailable = () => {
    try {
      return Boolean(safeStorage?.isEncryptionAvailable());
    } catch {
      return false;
    }
  };

  return {
    encryptionAvailable,

    async loadSession() {
      try {
        const raw = await readFile(file, 'utf8');
        const wrapper = JSON.parse(raw);
        if (wrapper.encrypted) {
          if (!encryptionAvailable()) {
            log('Токен зашифрован, но safeStorage сейчас недоступен — нужен вход по QR.');
            return null;
          }
          const plain = safeStorage.decryptString(Buffer.from(wrapper.data, 'base64'));
          const session = JSON.parse(plain);
          return session.refreshToken ? session : null;
        }
        const session = wrapper.data;
        return session?.refreshToken ? session : null;
      } catch {
        return null;
      }
    },

    async saveSession(session) {
      await mkdir(path.dirname(file), { recursive: true });
      let wrapper;
      if (encryptionAvailable()) {
        wrapper = {
          encrypted: true,
          data: safeStorage.encryptString(JSON.stringify(session)).toString('base64'),
        };
      } else {
        log('ВНИМАНИЕ: safeStorage недоступен, токен сохранён без шифрования.');
        wrapper = { encrypted: false, data: session };
      }
      const tmpFile = `${file}.tmp`;
      await writeFile(tmpFile, JSON.stringify(wrapper), 'utf8');
      await rename(tmpFile, file);
    },

    async clearSession() {
      await rm(file, { force: true });
    },
  };
}
