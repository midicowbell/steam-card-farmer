import { EAuthTokenPlatformType, LoginSession } from 'steam-session';
import qrcode from 'qrcode-terminal';

/**
 * Вход по QR-коду: пароль в программу вообще не попадает.
 * Пользователь сканирует код мобильным приложением Steam и подтверждает вход,
 * мы получаем refresh token для последующих запусков.
 *
 * @returns {Promise<{refreshToken:string, accountName:string, steamID:string}>}
 */
export function qrLogin(log = console.log) {
  return new Promise((resolve, reject) => {
    const session = new LoginSession(EAuthTokenPlatformType.SteamClient, {
      loginTimeout: 180_000,
    });

    session.on('remoteInteraction', () => {
      log('QR отсканирован. Подтверди вход в мобильном приложении Steam…');
    });
    session.on('timeout', () => {
      reject(new Error('Время входа по QR вышло. Запусти программу ещё раз.'));
    });
    session.on('error', (err) => reject(err));
    session.on('authenticated', () => {
      resolve({
        refreshToken: session.refreshToken,
        accountName: session.accountName,
        steamID: session.steamID?.toString(),
      });
    });

    session
      .startWithQR()
      .then(({ qrChallengeUrl }) => {
        log('Отсканируй QR-код мобильным приложением Steam:');
        qrcode.generate(qrChallengeUrl, { small: true });
        log('Жду подтверждения входа (до 3 минут)…');
      })
      .catch(reject);
  });
}
