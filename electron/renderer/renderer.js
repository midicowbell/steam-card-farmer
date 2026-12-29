const app = document.getElementById('app');
let state = null;
let logLines = [];
let logOpen = false;

const cover = (appid) =>
  `https://cdn.akamai.steamstatic.com/steam/apps/${appid}/capsule_231x87.jpg`;
const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
const plural = (n, forms) => {
  const mod10 = n % 10, mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return forms[0];
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return forms[1];
  return forms[2];
};
const cardsWord = (n) => plural(n, ['карточка', 'карточки', 'карточек']);
const gamesWord = (n) => plural(n, ['игра', 'игры', 'игр']);

function estimate(totalCards) {
  if (!totalCards) return '—';
  const hours = (totalCards * 30) / 60;
  if (hours < 1) return '~30 мин';
  return `~${hours.toLocaleString('ru-RU', { maximumFractionDigits: 1 })} ч`;
}

const minutesWord = (n) => plural(n, ['минута', 'минуты', 'минут']);

// Живой таймер текущей игры. Оценка следующей карточки: ~30 мин от
// старта игры или от последнего дропа, что позже. Это оценка, не обещание.
function timerText(now = Date.now()) {
  if (!state?.currentGameSince) return 'Проверка выпадений каждые 5 минут';
  const elapsedMs = Math.max(0, now - state.currentGameSince);
  const totalMin = Math.floor(elapsedMs / 60_000);
  const farmed = totalMin >= 60
    ? `${Math.floor(totalMin / 60)} ч ${String(totalMin % 60).padStart(2, '0')} мин`
    : totalMin >= 1
      ? `${totalMin} мин`
      : `${Math.floor(elapsedMs / 1000)} с`;
  const base = Math.max(state.currentGameSince, state.lastDropAt ?? 0);
  const leftMs = base + 30 * 60_000 - now;
  const next = leftMs <= 0
    ? 'следующая карточка скоро'
    : `следующая карточка ~через ${Math.ceil(leftMs / 60_000)} ${minutesWord(Math.ceil(leftMs / 60_000))}`;
  return `фармится ${farmed} · ${next}`;
}

const STATUS = {
  idle: ['Остановлен', 'off'],
  qr: ['Жду вход по QR', 'warn'],
  connecting: ['Подключаюсь…', 'warn'],
  farming: ['Фарм идёт', ''],
  paused: ['Пауза: ты играешь', 'warn'],
  stopped: ['Остановлен', 'off'],
  done: ['Всё выбито', ''],
  error: ['Ошибка', 'warn'],
};

const LOGO = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round"><rect x="3" y="6" width="13" height="15" rx="2.5" transform="rotate(-8 9 13)"/><path d="M16 4l5 2-4 12"/></svg>`;

function metricsHtml() {
  if (!state.queue.length) return '';
  return `<div class="metrics">
    <span><b>${state.queue.length}</b> ${gamesWord(state.queue.length)} в очереди</span><i></i>
    <span><b>${state.totalCards}</b> ${cardsWord(state.totalCards)} осталось</span><i></i>
    <span><b>${estimate(state.totalCards)}</b> примерно до конца</span>
  </div>`;
}

const QUEUE_LIMIT = 30;
function queueHtml(games) {
  const shown = games.slice(0, QUEUE_LIMIT);
  const rest = games.length - shown.length;
  return shown.map((game) => `
    <div class="row">
      <span class="icon"><img src="${cover(game.appid)}" alt="" width="72" height="34" loading="lazy" decoding="async"></span>
      <span class="name">${esc(game.name)}</span>
      <span class="meta">AppID ${game.appid}</span>
      <span class="type">${game.dropsRemaining} ${cardsWord(game.dropsRemaining)}</span>
    </div>`).join('') +
    (rest > 0
      ? `<div class="row more"><span class="meta">и ещё ${rest} ${gamesWord(rest)} в очереди</span></div>`
      : '');
}

function currentHtml(current, paused) {
  return `
    <div class="sec">Сейчас фармится</div>
    <div class="row selected">
      <span class="icon big"><img src="${cover(current.appid)}" alt="" width="96" height="45" decoding="async"></span>
      <span class="grow">
        <span class="name">${esc(current.name)}</span>
        <span class="sub">${paused
          ? 'Пауза: аккаунт играет с другого устройства'
          : `<span id="farmTimer">${timerText()}</span>`}</span>
        <span class="dots">${'<i></i>'.repeat(Math.max(0, current.dropsRemaining ?? 0))}</span>
      </span>
      <button class="glassbtn danger" id="toggle">Стоп</button>
    </div>`;
}

function updateHtml() {
  const update = state.update;
  if (!update) return '';
  if (update.status === 'downloading') {
    return `<div class="updatebanner">
      <span class="dot warn"></span>
      <span>Скачиваю обновление ${esc(update.version)}… ${update.percent ?? 0}%</span>
    </div>`;
  }
  if (update.status === 'downloaded') {
    return `<div class="updatebanner ready">
      <span class="dot"></span>
      <span>Доступно обновление ${esc(update.version)}</span>
      <button class="glassbtn go" id="installUpdate">Перезапустить</button>
    </div>`;
  }
  return '';
}

function accountsHtml() {
  const pills = (state.accounts ?? []).map((account) => {
    const [, cls] = STATUS[account.status] ?? ['', 'off'];
    const name = account.accountName ?? (account.pending ? 'Новый аккаунт' : account.id);
    const game = account.currentGame && ['farming', 'paused'].includes(account.status)
      ? ` · ${account.currentGame.name}` : '';
    return `<span class="accpill ${account.id === state.selectedId ? 'sel' : ''}">
      <button class="accmain" data-acc="${esc(account.id)}" title="${esc(name)}${esc(game)}">
        <span class="dot ${cls}"></span><span class="accname">${esc(name)}</span>
        ${game ? `<span class="accgame">${esc(game.slice(3))}</span>` : ''}
      </button>
      <button class="accx" data-remove="${esc(account.id)}" title="Удалить аккаунт" aria-label="Удалить аккаунт ${esc(name)}">×</button>
    </span>`;
  }).join('');
  return `<div class="accounts">${pills}
    <button class="accpill add" id="addAccount" title="Добавить аккаунт по QR">+ Добавить аккаунт</button>
  </div>`;
}

function render() {
  if (!state) {
    app.innerHTML = '<div class="glass"><div class="empty">Загружаюсь…</div></div>';
    return;
  }
  const [statusText, statusClass] = STATUS[state.status] ?? [state.status, 'off'];
  const running = ['qr', 'connecting', 'farming', 'paused'].includes(state.status);
  const current = state.currentGame;
  const rest = state.queue.filter((game) => game.appid !== current?.appid);
  const query = current && (state.status === 'farming' || state.status === 'paused')
    ? current.name
    : state.status === 'qr'
      ? 'Вход по QR-коду'
      : 'Steam Card Farmer';

  let body = '';
  if (state.status === 'qr') {
    body = `
      <div class="qr">
        <div class="qrbox">${state.qrDataUrl
          ? `<img src="${state.qrDataUrl}" alt="QR-код входа Steam">`
          : '<div><div class="spinner"></div><div class="qrwait">Генерирую QR-код…</div></div>'}</div>
        <h3>${state.qrScanned ? 'Подтверди вход в приложении Steam' : 'Сканируй код приложением Steam'}</h3>
        <p>Мобильное приложение Steam → значок щита Steam Guard → сканировать QR-код.
        Пароль в программу не попадает, код обновляется сам, если истечёт.</p>
        <div class="scanstate ${state.qrScanned ? 'ok' : ''}"><span class="dot"></span>${
          state.qrScanned ? 'Код отсканирован, жду подтверждения' : 'Жду сканирования'}</div>
      </div>
      ${metricsHtml()}`;
  } else if (current && (state.status === 'farming' || state.status === 'paused')) {
    body = `${metricsHtml()}
      ${currentHtml(current, state.status === 'paused')}
      ${rest.length ? `<div class="sec">Далее в очереди</div>` + queueHtml(rest) : ''}`;
  } else if (state.status === 'done') {
    body = `${metricsHtml()}
      <div class="sec">Очередь</div>
      <div class="row selected"><span class="grow">
        <span class="name">Все карточки выбиты</span>
        <span class="sub">Очередь пуста. Новые игры появятся здесь после следующего запуска.</span>
      </span><button class="glassbtn go" id="toggle">Проверить ещё раз</button></div>`;
  } else if (state.status === 'connecting') {
    body = `${metricsHtml()}
      <div class="empty"><div class="spinner"></div><b>Подключаюсь к Steam</b>
      <span>Читаю страницу значков и собираю очередь…</span></div>
      ${state.queue.length ? `<div class="sec">Очередь</div>` + queueHtml(state.queue) : ''}`;
  } else {
    body = `${metricsHtml()}
      <div class="sec">${state.status === 'error' ? 'Ошибка' : 'Фарм остановлен'}</div>
      <div class="row selected"><span class="grow">
        <span class="name">${state.status === 'error' ? 'Что-то пошло не так' : 'Готов продолжить'}</span>
        <span class="sub">${esc(state.error ?? 'Фарм продолжится с того же места.')}</span>
      </span><button class="glassbtn go" id="toggle">Фармить</button></div>
      ${state.queue.length ? `<div class="sec">Очередь</div>` + queueHtml(state.queue) : ''}`;
  }

  app.innerHTML = `
  <div class="glass">
    <div class="glow"></div>
    <header class="cmd">
      <span class="logo">${LOGO}</span>
      <span class="query">${esc(query)}<span class="caret"></span></span>
      <span class="pill ${statusClass}"><span class="dot"></span>${statusText}</span>
      <span class="winbtns">
        <button id="winMin" title="Свернуть" aria-label="Свернуть"><svg width="11" height="11" viewBox="0 0 12 12"><path d="M2 6h8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg></button>
        <button id="winClose" title="Закрыть в трей" aria-label="Закрыть в трей"><svg width="11" height="11" viewBox="0 0 12 12"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg></button>
      </span>
    </header>
    <div class="account">${state.accountName
      ? `${esc(state.accountName)} · невидимка`
      : 'локальное приложение · невидимка'}</div>
    ${accountsHtml()}
    ${updateHtml()}
    ${state.encryptionAvailable ? '' : `<div class="banner">Шифрование токенов средствами Windows (safeStorage/DPAPI) недоступно на этой системе — токены будут сохранены без шифрования. Не передавай файлы приложения другим людям.</div>`}
    <main>${body}</main>
    <div class="log ${logOpen ? 'open' : ''}" id="log">${logOpen ? esc(logLines.join('\n')) : ''}</div>
    <footer class="foot">
      <span class="logo small">${LOGO}</span>
      <span class="ver">Steam Card Farmer · v${esc(state.version ?? '')}</span>
      <span class="spacer"></span>
      <button class="action" id="logBtn">${logOpen ? 'Скрыть лог' : 'Лог'}<kbd>Ctrl</kbd><kbd>L</kbd></button>
      <button class="action ${state.autostart ? 'on' : ''}" id="autostartBtn" title="Запускать приложение вместе с Windows">Автозапуск<kbd>${state.autostart ? 'вкл' : 'выкл'}</kbd></button>
      ${state.accountName || running ? '<button class="action" id="logout">Выйти из аккаунта</button>' : ''}
    </footer>
  </div>`;

  document.getElementById('toggle')?.addEventListener('click', toggleFarm);
  document.getElementById('logBtn').addEventListener('click', toggleLog);
  document.getElementById('winMin').addEventListener('click', () => window.farmer.minimize?.());
  document.getElementById('winClose').addEventListener('click', () => window.farmer.close?.());
  document.getElementById('autostartBtn').addEventListener('click', async () => {
    await window.farmer.setAutostart(!state.autostart);
  });
  document.querySelectorAll('[data-acc]').forEach((el) =>
    el.addEventListener('click', () => window.farmer.selectAccount(el.dataset.acc)));
  document.querySelectorAll('[data-remove]').forEach((el) =>
    el.addEventListener('click', () => confirmRemove(el.dataset.remove)));
  document.getElementById('addAccount')?.addEventListener('click', () =>
    window.farmer.addAccount());
  document.getElementById('installUpdate')?.addEventListener('click', () =>
    window.farmer.installUpdate());
  document.getElementById('logout')?.addEventListener('click', () =>
    confirmRemove(state.selectedId));
  const logEl = document.getElementById('log');
  if (logEl) logEl.scrollTop = logEl.scrollHeight;
  requestAnimationFrame(() => {
    window.farmer.resize?.(Math.ceil(app.getBoundingClientRect().height));
  });
}

function confirmRemove(id) {
  const account = (state.accounts ?? []).find((a) => a.id === id);
  const name = account?.accountName ?? 'этот аккаунт';
  if (confirm(`Удалить аккаунт ${name}? Фарм для него остановится, сохранённый токен будет удалён, для входа понадобится QR-код.`)) {
    window.farmer.removeAccount(id);
  }
}

function toggleFarm() {
  if (!state) return;
  const running = ['connecting', 'farming', 'paused'].includes(state.status);
  if (running) window.farmer.stop();
  else if (state.status !== 'qr') window.farmer.start();
}
function toggleLog() {
  logOpen = !logOpen;
  render();
}
document.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.code === 'KeyL') {
    event.preventDefault();
    toggleLog();
  } else if ((event.ctrlKey || event.metaKey) && event.code === 'Enter') {
    event.preventDefault();
    toggleFarm();
  }
});

function normalize(next) {
  if (!next) return next;
  return {
    ...(next.selected ?? { status: 'idle', queue: [], totalCards: 0 }),
    accounts: next.accounts ?? [],
    selectedId: next.selectedId,
    encryptionAvailable: next.encryptionAvailable,
    update: next.update ?? null,
    autostart: next.autostart,
    version: next.version,
  };
}

let lastStateJson = '';
window.farmer.onState((next) => {
  const json = JSON.stringify(next);
  if (json === lastStateJson) return;
  lastStateJson = json;
  state = normalize(next);
  render();
});

// Тиканье таймера раз в секунду — только renderer и только пока окно
// открыто: в трее окно уничтожается, интервала нет, CPU в фоне 0.
setInterval(() => {
  if (document.visibilityState !== 'visible') return;
  const el = document.getElementById('farmTimer');
  if (el) el.textContent = timerText();
}, 1000);
window.farmer.onLog((line) => {
  logLines.push(line);
  if (logLines.length > 300) logLines.shift();
  if (!logOpen) return;
  const logEl = document.getElementById('log');
  if (logEl) {
    logEl.textContent = logLines.join('\n');
    logEl.scrollTop = logEl.scrollHeight;
  }
});

window.farmer.getState().then(({ state: initial, log }) => {
  state = normalize(initial);
  logLines = log;
  render();
});
render();
