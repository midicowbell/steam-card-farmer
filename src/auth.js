import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import QRCode from 'qrcode';
import qrcodeTerminal from 'qrcode-terminal';
import { EAuthTokenPlatformType, LoginSession } from 'steam-session';
import WebSocketCMTransportModule from 'steam-session/dist/transports/WebSocketCMTransport.js';
import { dataDir } from './session-store.js';
import { t } from './i18n.js';

// steam-session 1.9.4 bug (latest version): _disconnectIfApplicable does not
// null-check _websocket. If the connection already closed (the
// disconnected sets _websocket = null) and then a
// ClientLogOnResponse, the library crashes with an unhandled
// "Cannot read properties of null (reading 'state')" and takes down the whole
// app. Patch the prototype: no socket — nothing to disconnect.
const WebSocketCMTransport =
  WebSocketCMTransportModule.default ?? WebSocketCMTransportModule;
if (
  WebSocketCMTransport?.prototype &&
  !WebSocketCMTransport.prototype.__scfNullGuard
) {
  const original = WebSocketCMTransport.prototype._disconnectIfApplicable;
  WebSocketCMTransport.prototype._disconnectIfApplicable = function () {
    if (!this._websocket) return;
    return original.call(this);
  };
  WebSocketCMTransport.prototype.__scfNullGuard = true;
}

export { WebSocketCMTransport };

export const qrPngFile = path.join(dataDir, 'qr-login.png');

/**
 * Saves the QR code as a picture. In some consoles (PowerShell with an old
 * font) QR block characters are invisible, while a PNG opens in any
 * viewer and scans without trouble.
 */
export async function saveQrPng(qrChallengeUrl, file = qrPngFile) {
  await mkdir(path.dirname(file), { recursive: true });
  await QRCode.toFile(file, qrChallengeUrl, { width: 512, margin: 2 });
  return file;
}

/**
 * QR sign-in: the password never enters the program.
 * The user scans the code with the Steam mobile app and confirms,
 * we get a refresh token for later launches.
 *
 * @returns {Promise<{refreshToken:string, accountName:string, steamID:string}>}
 */
export function createLoginSession() {
  const session = new LoginSession(EAuthTokenPlatformType.SteamClient);
  // loginTimeout is a session property, not a constructor option.
  // The default is 30 seconds, too little to open the picture and scan.
  session.loginTimeout = 180_000;
  return session;
}

function qrLoginAttempt(log, hooks = {}) {
  return new Promise((resolve, reject) => {
    const session = createLoginSession();
    const cleanupPng = () => rm(qrPngFile, { force: true }).catch(() => {});

    session.on('remoteInteraction', () => {
      log(t(hooks.lang, 'qrScannedLog'));
      hooks.onScanned?.();
    });
    session.on('timeout', () => {
      const err = new Error(t(hooks.lang, 'qrTimeout'));
      err.code = 'QR_TIMEOUT';
      reject(err);
    });
    session.on('error', async (err) => {
      await cleanupPng();
      reject(err);
    });
    session.on('authenticated', async () => {
      await cleanupPng();
      resolve({
        refreshToken: session.refreshToken,
        accountName: session.accountName,
        steamID: session.steamID?.toString(),
      });
    });

    session
      .startWithQR()
      .then(async ({ qrChallengeUrl }) => {
        // Electron shows the QR right in the window via this hook.
        await hooks.onQr?.(qrChallengeUrl);
        if (hooks.terminal === false) {
          log(t(hooks.lang, 'qrWaitWindow'));
          return;
        }
        log(t(hooks.lang, 'qrScanTerminal'));
        qrcodeTerminal.generate(qrChallengeUrl, { small: true });
        try {
          await saveQrPng(qrChallengeUrl);
          log(t(hooks.lang, 'qrPngHint'));
        } catch {
          // The picture is only a fallback; console QR sign-in matters more.
        }
        log(t(hooks.lang, 'qrWaitTerminal'));
      })
      .catch(reject);
  });
}

/**
 * QR sign-in with auto-retry: if the code expires, generate a new one
 * so the container does not need a restart.
 */
export async function qrLogin(log = console.log, maxAttempts = 5, hooks = {}) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await qrLoginAttempt(log, hooks);
    } catch (err) {
      // Steam may drop the CM connection (TryAnotherCM,
      // ServiceUnavailable etc.) — not a reason to give up, retry
      // with a fresh QR, same as on code expiry.
      const transient =
        err.code === 'QR_TIMEOUT' ||
        [2, 3, 10, 20, 48, 87].includes(err.eresult) ||
        /ServiceUnavailable|TryAnotherCM|timed out|ECONNRESET|ETIMEDOUT/i.test(
          err.message ?? '',
        );
      if (!transient || attempt === maxAttempts) {
        await rm(qrPngFile, { force: true }).catch(() => {});
        throw err;
      }
      if (err.code !== 'QR_TIMEOUT') {
        log(t(hooks.lang, 'qrConnDropped', { message: err.message, attempt: attempt + 1, max: maxAttempts }));
        await new Promise((resolve) => setTimeout(resolve, 2000));
        continue;
      }
      log(t(hooks.lang, hooks.terminal === false ? 'qrExpiredWindow' : 'qrExpiredPng', { attempt: attempt + 1, max: maxAttempts }));
    }
  }
  throw new Error(t(hooks.lang, 'qrFailed'));
}
