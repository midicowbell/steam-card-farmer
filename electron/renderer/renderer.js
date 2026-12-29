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

function statsHtml() {
  return `
    <div class="stats">
      <div class="stat"><b>${state.queue.length}</b><span>${gamesWord(state.queue.length)} в очереди</span></div>
      <div class="stat"><b>${state.totalCards}</b><span>${cardsWord(state.totalCards)} осталось</span></div>
      <div class="stat"><b>${estimate(state.totalCards)}</b><span>примерно до конца</span></div>
    </div>`;
}
const QUEUE_LIMIT = 30;
function queueHtml(games) {
  const shown = games.slice(0, QUEUE_LIMIT);
  const rest = games.length - shown.length;
  return shown.map((game) => `
    <div class="row">
      <img src="${cover(game.appid)}" alt="" width="92" height="35" loading="lazy" decoding="async">
      <div><div class="name">${esc(game.name)}</div><div class="meta">AppID ${game.appid}</div></div>
      <div class="cards">${game.dropsRemaining} ${cardsWord(game.dropsRemaining)}</div>
    </div>`).join('') +
    (rest > 0
      ? `<div class="row more"><div class="meta">и ещё ${rest} ${gamesWord(rest)} в очереди</div></div>`
      : '');
}

function render() {
  if (!state) {
    app.innerHTML = '<div class="empty">Загружаюсь…</div>';
    return;
  }
  const [statusText, statusClass] = STATUS[state.status] ?? [state.status, 'off'];
  const running = ['qr', 'connecting', 'farming', 'paused'].includes(state.status);
  const current = state.currentGame;
  const rest = state.queue.filter((game) => game.appid !== current?.appid);

  let body = '';
  if (state.status === 'qr') {
    body = `
      <div class="qr">
        <div class="qrbox">${state.qrDataUrl
          ? `<img src="${state.qrDataUrl}" alt="QR-код входа Steam">`
          : '<div><div class="spinner"></div><div class="qrwait">Генерирую QR-код…</div></div>'}</div>
        <h3>${state.qrScanned ? 'Подтверди вход в приложении Steam' : 'Вход по QR-коду'}</h3>
        <p>Открой мобильное приложение Steam → значок щита Steam Guard → сканировать QR-код.
        Пароль в программу не попадает, код обновляется сам, если истечёт.</p>
        <div class="scanstate ${state.qrScanned ? 'ok' : ''}"><span class="dot"></span>${
          state.qrScanned ? 'Код отсканирован, жду подтверждения' : 'Жду сканирования'}</div>
      </div>
      ${state.queue.length ? statsHtml() : ''}`;
  } else if (current && (state.status === 'farming' || state.status === 'paused')) {
    body = `
      ${statsHtml()}
      <div class="sec">Сейчас фармится</div>
      <div class="now">
        <img src="${cover(current.appid)}" alt="" width="120" height="45" decoding="async">
        <div>
          <h3>${esc(current.name)}</h3>
          <p>${state.status === 'paused'
            ? 'Пауза: аккаунт играет с другого устройства'
            : 'Проверка выпадений каждые 5 минут'}</p>
          <div class="dots">${'<i></i>'.repeat(Math.max(0, current.dropsRemaining ?? 0))}</div>
        </div>
        <button class="btn" id="toggle">Стоп</button>
      </div>
      ${rest.length ? `<div class="sec">Далее в очереди</div>` + queueHtml(rest) : ''}`;
  } else if (state.status === 'done') {
    body = `${statsHtml()}
      <div class="empty"><b>Все карточки выбиты</b>Очередь пуста. Новые игры с карточками появятся здесь после следующего запуска.</div>
      <div class="now"><div><h3>Фармить больше нечего</h3><p>Можно закрыть окно — приложение останется в трее.</p></div>
      <button class="btn start" id="toggle">Проверить ещё раз</button></div>`;
  } else if (state.status === 'connecting') {
    body = `${state.queue.length ? statsHtml() : ''}
      <div class="empty"><div class="spinner"></div><b>Подключаюсь к Steam</b>Читаю страницу значков и собираю очередь…</div>
      ${state.queue.length ? `<div class="sec">Очередь</div>` + queueHtml(state.queue) : ''}`;
  } else {
    body = `
      ${state.queue.length ? statsHtml() : ''}
      <div class="now">
        <div><h3>${state.status === 'error' ? 'Что-то пошло не так' : 'Фарм остановлен'}</h3>
        <p>${esc(state.error ?? 'Нажми «Фармить», чтобы продолжить с того же места.')}</p></div>
        <button class="btn start" id="toggle">Фармить</button>
      </div>
      ${state.queue.length ? `<div class="sec">Очередь</div>` + queueHtml(state.queue) : ''}`;
  }

  app.innerHTML = `
    <div class="top">
      <div class="logo"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round"><rect x="3" y="6" width="13" height="15" rx="2.5" transform="rotate(-8 9 13)"/><path d="M16 4l5 2-4 12"/></svg></div>
      <div>
        <div class="title">Steam Card Farmer</div>
        <div class="sub">${state.accountName ? `${esc(state.accountName)} · невидимка` : 'локальное приложение · невидимка'}</div>
      </div>
      <div class="pill ${statusClass}"><span class="dot"></span>${statusText}</div>
    </div>
    ${state.encryptionAvailable ? '' : `<div class="banner">Шифрование токена средствами Windows (safeStorage/DPAPI) недоступно на этой системе — токен будет сохранён без шифрования. Не передавай файлы приложения другим людям.</div>`}
    ${body}
    <div class="foot">
      <button id="logBtn">${logOpen ? 'Скрыть лог' : 'Показать лог'}</button>
      <label title="Запускать приложение вместе с Windows"><input type="checkbox" id="autostart" ${state.autostart ? 'checked' : ''}> Автозапуск</label>
      ${state.accountName || running ? '<button id="logout">Выйти</button>' : ''}
      <span class="spacer"></span>
      <span>v${esc(state.version ?? '')}</span>
    </div>
    <div class="log ${logOpen ? 'open' : ''}" id="log">${logOpen ? esc(logLines.join('\n')) : ''}</div>`;

  document.getElementById('toggle')?.addEventListener('click', async () => {
    if (running && state.status !== 'qr') await window.farmer.stop();
    else await window.farmer.start();
  });
  document.getElementById('logBtn').addEventListener('click', () => {
    logOpen = !logOpen;
    render();
  });
  document.getElementById('autostart').addEventListener('change', async (event) => {
    await window.farmer.setAutostart(event.target.checked);
  });
  document.getElementById('logout')?.addEventListener('click', async () => {
    if (confirm('Выйти из аккаунта? Сохранённый токен будет удалён, для входа понадобится QR-код.')) {
      await window.farmer.logout();
    }
  });
  const logEl = document.getElementById('log');
  if (logEl) logEl.scrollTop = logEl.scrollHeight;
  // Окно подгоняется под высоту карточки, как компактный Raycast-попап.
  requestAnimationFrame(() => {
    window.farmer.resize?.(Math.ceil(app.getBoundingClientRect().height) + 28);
  });
}

let lastStateJson = '';
window.farmer.onState((next) => {
  const json = JSON.stringify(next);
  if (json === lastStateJson) return;
  lastStateJson = json;
  state = next;
  render();
});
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
  state = initial;
  logLines = log;
  render();
});
render();
