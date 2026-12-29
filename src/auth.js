import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import QRCode from 'qrcode';
import qrcodeTerminal from 'qrcode-terminal';
import { EAuthTokenPlatformType, LoginSession } from 'steam-session';
import { dataDir } from './session-store.js';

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
      if (err.code !== 'QR_TIMEOUT' || attempt === maxAttempts) {
        await rm(qrPngFile, { force: true }).catch(() => {});
        throw err;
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
