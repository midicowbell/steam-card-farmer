import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import QRCode from 'qrcode';
import qrcodeTerminal from 'qrcode-terminal';
import { EAuthTokenPlatformType, LoginSession } from 'steam-session';
import WebSocketCMTransportModule from 'steam-session/dist/transports/WebSocketCMTransport.js';
import { dataDir } from './session-store.js';

// Баг steam-session 1.9.4 (последняя версия): _disconnectIfApplicable не
// проверяет _websocket на null. Если соединение уже закрылось (обработчик
// disconnected ставит _websocket = null), а следом приходит
// ClientLogOnResponse, библиотека падает с необработанным
// "Cannot read properties of null (reading 'state')" и уносит всё
// приложение. Чиним прототип: нет сокета — отключать нечего.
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
 * Сохраняет QR-код картинкой. В некоторых консолях (PowerShell со старым
 * шрифтом) блочные символы QR не видны, а PNG открывается обычным
 * просмотрщиком Windows и сканируется без проблем.
 */
export async function saveQrPng(qrChallengeUrl, file = qrPngFile) {
  await mkdir(path.dirname(file), { recursive: true });
  await QRCode.toFile(file, qrChallengeUrl, { width: 512, margin: 2 });
  return file;
}

/**
 * Вход по QR-коду: пароль в программу вообще не попадает.
 * Пользователь сканирует код мобильным приложением Steam и подтверждает вход,
 * мы получаем refresh token для последующих запусков.
 *
 * @returns {Promise<{refreshToken:string, accountName:string, steamID:string}>}
 */
export function createLoginSession() {
  const session = new LoginSession(EAuthTokenPlatformType.SteamClient);
  // loginTimeout — свойство сессии, а не опция конструктора.
  // По умолчанию там 30 секунд, этого мало, чтобы открыть картинку и отсканировать.
  session.loginTimeout = 180_000;
  return session;
}

function qrLoginAttempt(log, hooks = {}) {
  return new Promise((resolve, reject) => {
    const session = createLoginSession();
    const cleanupPng = () => rm(qrPngFile, { force: true }).catch(() => {});

    session.on('remoteInteraction', () => {
      log('QR отсканирован. Подтверди вход в мобильном приложении Steam…');
      hooks.onScanned?.();
    });
    session.on('timeout', () => {
      const err = new Error('Время входа по QR вышло.');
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
        // Electron показывает QR прямо в окне через этот хук.
        await hooks.onQr?.(qrChallengeUrl);
        if (hooks.terminal === false) {
          log('Жду подтверждения входа по QR (до 3 минут)…');
          return;
        }
        log('Отсканируй QR-код мобильным приложением Steam:');
        qrcodeTerminal.generate(qrChallengeUrl, { small: true });
        try {
          await saveQrPng(qrChallengeUrl);
          log(
            'Если QR в консоли не видно, открой картинку data/qr-login.png ' +
              '(в Docker она лежит в папке data рядом с образом) и сканируй её.',
          );
        } catch {
          // Картинка — только запасной вариант, вход по консольному QR важнее.
        }
        log('Жду подтверждения входа (до 3 минут)…');
      })
      .catch(reject);
  });
}

/**
 * Вход по QR с автоповтором: если код истёк, сразу генерируем новый,
 * чтобы не приходилось перезапускать контейнер.
 */
export async function qrLogin(log = console.log, maxAttempts = 5, hooks = {}) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await qrLoginAttempt(log, hooks);
    } catch (err) {
      // Steam может отбросить соединение с CM-сервером (TryAnotherCM,
      // ServiceUnavailable и т.п.) — это не повод сдаваться, пробуем ещё раз
      // с новым QR, как при истечении кода.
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
        log(
          `Steam оборвал соединение при входе (${err.message}), пробую ещё раз ` +
            `(попытка ${attempt + 1} из ${maxAttempts})…`,
        );
        await new Promise((resolve) => setTimeout(resolve, 2000));
        continue;
      }
      log(
        `QR-код истёк, генерирую новый (попытка ${attempt + 1} из ${maxAttempts}).` +
          (hooks.terminal === false
            ? ' Код в окне обновится сам.'
            : ' Картинка data/qr-login.png обновится — переоткрой её.'),
      );
    }
  }
  throw new Error('Не удалось войти по QR.');
}
