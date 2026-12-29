import { access, rm } from 'node:fs/promises';
import {
  createSecureSessionStore,
  encryptionAvailable,
  readSecureJson,
  writeSecureJson,
} from './secure-session.js';

/**
 * Список аккаунтов Electron-приложения: accounts.json в userData,
 * токены внутри шифруются safeStorage/DPAPI так же, как раньше
 * одиночный session.json.
 *
 * Формат (после расшифровки):
 *   { accounts: [{id, accountName, steamID, refreshToken}], selectedId }
 * id — steamID, если известен, иначе имя аккаунта.
 *
 * Миграция: если accounts.json ещё нет, а старый session.json есть,
 * он становится единственным аккаунтом — заново сканировать QR
 * после обновления не нужно. Legacy-файл после миграции удаляется,
 * чтобы удалённый аккаунт не «воскрес» при следующем запуске.
 *
 * Все записи идут через очередь: несколько аккаунтов фармят
 * параллельно и могут обновлять токены одновременно.
 */
export function accountIdOf(session) {
  return String(session.steamID ?? session.accountName ?? 'main');
}

export function createAccountsStore({ file, legacyFile, safeStorage, log = () => {} }) {
  let cache = null; // {accounts, selectedId}
  let queue = Promise.resolve();
  const enqueue = (fn) => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };

  async function loadLocked() {
    if (cache) return cache;
    const exists = await access(file).then(() => true, () => false);
    if (exists) {
      const data = await readSecureJson(file, safeStorage, log);
      cache = {
        accounts: Array.isArray(data?.accounts)
          ? data.accounts.filter((a) => a?.refreshToken)
          : [],
        selectedId: data?.selectedId ?? null,
      };
      return cache;
    }
    // Миграция одиночного session.json версий <= 0.2.5.
    cache = { accounts: [], selectedId: null };
    if (legacyFile) {
      const legacy = createSecureSessionStore({ file: legacyFile, safeStorage, log });
      const session = await legacy.loadSession();
      if (session) {
        const account = {
          id: accountIdOf(session),
          accountName: session.accountName ?? null,
          steamID: session.steamID ?? null,
          refreshToken: session.refreshToken,
        };
        cache.accounts.push(account);
        cache.selectedId = account.id;
        await writeSecureJson(file, cache, safeStorage, log);
        await rm(legacyFile, { force: true });
        log(`Перенёс сохранённый вход (${account.accountName ?? account.id}) в список аккаунтов.`);
      }
    }
    return cache;
  }

  async function persistLocked() {
    await writeSecureJson(file, cache, safeStorage, log);
  }

  return {
    encryptionAvailable: () => encryptionAvailable(safeStorage),

    /** {accounts, selectedId}; при первом вызове делает миграцию. */
    load: () => enqueue(loadLocked),

    /**
     * Добавить аккаунт или обновить токен существующего (тот же
     * SteamID не плодит дублей). Возвращает сохранённый аккаунт.
     */
    upsert(session, { select = false } = {}) {
      return enqueue(async () => {
        await loadLocked();
        const id = accountIdOf(session);
        let account = cache.accounts.find((a) => a.id === id);
        if (!account) {
          account = { id };
          cache.accounts.push(account);
        }
        account.accountName = session.accountName ?? account.accountName ?? null;
        account.steamID = session.steamID ?? account.steamID ?? null;
        account.refreshToken = session.refreshToken;
        if (select || !cache.selectedId) cache.selectedId = id;
        await persistLocked();
        return { ...account };
      });
    },

    remove(id) {
      return enqueue(async () => {
        await loadLocked();
        cache.accounts = cache.accounts.filter((a) => a.id !== id);
        if (cache.selectedId === id) {
          cache.selectedId = cache.accounts[0]?.id ?? null;
        }
        await persistLocked();
      });
    },

    setSelected(id) {
      return enqueue(async () => {
        await loadLocked();
        if (cache.accounts.some((a) => a.id === id)) {
          cache.selectedId = id;
          await persistLocked();
        }
      });
    },

    /**
     * Адаптер sessionStore для одного SteamCardFarmer: ядро думает,
     * что у него свой одиночный токен, а на деле это запись в списке.
     * onSave(account) — после входа по QR / обновления токена.
     */
    sessionStoreFor(idOrGetter, onSave = () => {}) {
      // id может смениться после входа по QR (pending -> SteamID),
      // поэтому main передаёт геттер, а не строку.
      const getId = typeof idOrGetter === 'function' ? idOrGetter : () => idOrGetter;
      return {
        loadSession: () =>
          enqueue(async () => {
            await loadLocked();
            const account = cache.accounts.find((a) => a.id === getId());
            return account
              ? {
                  refreshToken: account.refreshToken,
                  accountName: account.accountName,
                  steamID: account.steamID,
                }
              : null;
          }),
        saveSession: async (session) => {
          const account = await this.upsert(session);
          onSave(account);
        },
        clearSession: () => this.remove(getId()),
      };
    },
  };
}
