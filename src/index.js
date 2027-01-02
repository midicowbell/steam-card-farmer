import { SteamCardFarmer } from './farmer.js';
import { clearSession } from './session-store.js';
import { detectLang, t } from './i18n.js';

// CLI language follows LANG/LANGUAGE (ru* -> Russian, otherwise English).
const lang = detectLang(process.env.LANGUAGE ?? process.env.LANG ?? 'ru');

const args = process.argv.slice(2);
const listOnly = args.includes('--list');
const intervalArg = args.indexOf('--interval');
const checkIntervalMs =
  intervalArg >= 0 ? Math.max(1, Number(args[intervalArg + 1]) || 5) * 60_000 : 5 * 60_000;
const appidArg = args.indexOf('--appid');
const forcedAppid = appidArg >= 0 ? Number(args[appidArg + 1]) : null;
// Refund guard is on unless explicitly disabled: FARM_REFUND_GUARD=0
const refundGuard = process.env.FARM_REFUND_GUARD !== '0';
const blacklist = new Set(
  (process.env.FARM_BLACKLIST ?? '')
    .split(',')
    .map((value) => Number(value.trim()))
    .filter(Boolean),
);

function log(message) {
  const time = new Date().toLocaleTimeString(lang === 'ru' ? 'ru-RU' : 'en-GB');
  console.log(`[${time}] ${message}`);
}

if (args.includes('--help')) {
  console.log(lang === 'ru' ? `Steam Card Farmer — фарм карточек Steam

Использование:
  npm start                  вход по QR (первый раз) и фарм по очереди значков
  npm run list               только показать очередь игр и выйти
  npm run logout             удалить сохранённый токен входа
  node src/index.js --appid 570        фармить конкретную игру
  node src/index.js --interval 10      проверять выпадения каждые 10 минут
  npm run app                Electron-приложение с окном (нужен npm install)

Переменные окружения:
  FARM_BLACKLIST=570,730     AppID игр, которые пропускать
  FARM_REFUND_GUARD=0        отключить защиту возврата (по умолчанию игры
                             с наигранным временем меньше 2 часов пропускаются)

Остановка: Ctrl+C. Папку data/ никому не отправляй — там токен сессии Steam.`
  : `Steam Card Farmer — Steam trading card farming

Usage:
  npm start                  QR sign-in (first time) and farm the badge queue
  npm run list               only show the game queue and exit
  npm run logout             delete the saved sign-in token
  node src/index.js --appid 570        farm one specific game
  node src/index.js --interval 10      check for drops every 10 minutes
  npm run app                Electron app with a window (needs npm install)

Environment:
  FARM_BLACKLIST=570,730     AppIDs to skip
  FARM_REFUND_GUARD=0        disable the refund guard (by default games with
                             under 2 hours of playtime are skipped)

Stop with Ctrl+C. Never share the data/ folder — it holds your Steam session token.`);
  process.exit(0);
}

if (args.includes('--logout')) {
  await clearSession();
  log(t(lang, 'tokenDeleted'));
  process.exit(0);
}

const farmer = new SteamCardFarmer({ checkIntervalMs, blacklist, refundGuard, forcedAppid, lang });
farmer.on('log', log);

let stopping = false;
process.on('SIGINT', () => {
  if (stopping) process.exit(1);
  stopping = true;
  farmer.stop();
  setTimeout(() => process.exit(0), 500);
});

try {
  await farmer.start({ listOnly });
  process.exit(0);
} catch (err) {
  if (!stopping) {
    console.error(t(lang, 'errorPrefix', { message: err.message }));
    process.exit(1);
  }
  process.exit(0);
}
