import { SteamCardFarmer } from './farmer.js';
import { clearSession } from './session-store.js';

const args = process.argv.slice(2);
const listOnly = args.includes('--list');
const intervalArg = args.indexOf('--interval');
const checkIntervalMs =
  intervalArg >= 0 ? Math.max(1, Number(args[intervalArg + 1]) || 5) * 60_000 : 5 * 60_000;
const appidArg = args.indexOf('--appid');
const forcedAppid = appidArg >= 0 ? Number(args[appidArg + 1]) : null;
const blacklist = new Set(
  (process.env.FARM_BLACKLIST ?? '')
    .split(',')
    .map((value) => Number(value.trim()))
    .filter(Boolean),
);

function log(message) {
  const time = new Date().toLocaleTimeString('ru-RU');
  console.log(`[${time}] ${message}`);
}

if (args.includes('--help')) {
  console.log(`Steam Card Farmer — фарм карточек Steam

Использование:
  npm start                  вход по QR (первый раз) и фарм по очереди значков
  npm run list               только показать очередь игр и выйти
  npm run logout             удалить сохранённый токен входа
  node src/index.js --appid 570        фармить конкретную игру
  node src/index.js --interval 10      проверять выпадения каждые 10 минут
  npm run app                Electron-приложение с окном (нужен npm install)

Переменные окружения:
  FARM_BLACKLIST=570,730     AppID игр, которые пропускать

Остановка: Ctrl+C. Папку data/ никому не отправляй — там токен сессии Steam.`);
  process.exit(0);
}

if (args.includes('--logout')) {
  await clearSession();
  log('Сохранённый токен удалён. Следующий запуск попросит вход по QR.');
  process.exit(0);
}

const farmer = new SteamCardFarmer({ checkIntervalMs, blacklist, forcedAppid });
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
    console.error(`Ошибка: ${err.message}`);
    process.exit(1);
  }
  process.exit(0);
}
