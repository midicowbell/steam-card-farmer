import { access, rm } from 'node:fs/promises';
import {
  createSecureSessionStore,
  encryptionAvailable,
  readSecureJson,
  writeSecureJson,
} from './secure-session.js';
import { t } from '../src/i18n.js';

/**
 * Electron app account list: accounts.json in userData,
 * tokens inside are encrypted with safeStorage/DPAPI, like before with
 * the single session.json.
 *
 * Format (after decryption):
 *   { accounts: [{id, accountName, steamID, refreshToken}], selectedId }
 * id — steamID if known, otherwise the account name.
 *
 * Migration: if accounts.json does not exist yet but legacy session.json does,
 * it becomes the only account — no need to scan QR again
 * after updating. The legacy file is deleted after migration
 * so a removed account does not come back on the next launch.
 *
 * All writes go through a queue: several accounts farm
 * in parallel and may refresh tokens at the same time.
 */
export function accountIdOf(session) {
  return String(session.steamID ?? session.accountName ?? 'main');
}

export function createAccountsStore({ file, legacyFile, safeStorage, log = () => {}, lang = 'ru' }) {
  const currentLang = () => (typeof lang === 'function' ? lang() : lang);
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
      const data = await readSecureJson(file, safeStorage, log, currentLang);
      cache = {
        accounts: Array.isArray(data?.accounts)
          ? data.accounts.filter((a) => a?.refreshToken)
          : [],
        selectedId: data?.selectedId ?? null,
      };
      return cache;
    }
    // Migration of the single session.json from versions <= 0.2.5.
    cache = { accounts: [], selectedId: null };
    if (legacyFile) {
      const legacy = createSecureSessionStore({ file: legacyFile, safeStorage, log, lang: currentLang });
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
        await writeSecureJson(file, cache, safeStorage, log, currentLang);
        await rm(legacyFile, { force: true });
        log(t(currentLang(), 'migratedAccount', { name: account.accountName ?? account.id }));
      }
    }
    return cache;
  }

  async function persistLocked() {
    await writeSecureJson(file, cache, safeStorage, log, currentLang);
  }

  return {
    encryptionAvailable: () => encryptionAvailable(safeStorage),

    /** {accounts, selectedId}; migrates on first call. */
    load: () => enqueue(loadLocked),

    /**
     * Add an account or refresh the token of an existing one (the same
     * SteamID creates no duplicates). Returns the saved account.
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
     * sessionStore adapter for one SteamCardFarmer: the core thinks
     * it has its own single token, while really it is a list entry.
     * onSave(account) — after QR sign-in / token refresh.
     */
    sessionStoreFor(idOrGetter, onSave = () => {}) {
      // id can change after QR sign-in (pending -> SteamID),
      // so main passes a getter, not a string.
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
