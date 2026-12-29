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
const cardsWord = (n) => (n === 1 ? 'карточка' : n >= 2 && n <= 4 ? 'карточки' : 'карточек');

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
        ${state.qrDataUrl ? `<img src="${state.qrDataUrl}" alt="QR-код входа Steam">` : '<p>Генерирую QR-код…</p>'}
        <h3>${state.qrScanned ? 'Подтверди вход в приложении Steam' : 'Вход по QR-коду'}</h3>
        <p>Открой мобильное приложение Steam → значок щита Steam Guard → сканировать QR-код.
        Пароль в программу не попадает. Код обновляется сам, если истечёт.</p>
      </div>`;
  } else if (current && (state.status === 'farming' || state.status === 'paused')) {
    body = `
      <div class="stats">
        <div class="stat"><b>${state.queue.length}</b><span>игр в очереди</span></div>
        <div class="stat"><b>${state.totalCards}</b><span>карточек осталось</span></div>
        <div class="stat"><b>${estimate(state.totalCards)}</b><span>примерно до конца</span></div>
      </div>
      <div class="sec">Сейчас фармится</div>
      <div class="now">
        <img src="${cover(current.appid)}" alt="">
        <div>
          <h3>${esc(current.name)}</h3>
          <p>${state.status === 'paused'
            ? 'Пауза: аккаунт играет с другого устройства'
            : 'Проверка выпадений каждые 5 минут'}</p>
          <div class="dots">${'<i></i>'.repeat(Math.max(0, current.dropsRemaining ?? 0))}</div>
        </div>
        <button class="btn" id="toggle">Стоп</button>
      </div>
      ${rest.length ? `<div class="sec">Далее в очереди</div>` + rest.map((game) => `
        <div class="row">
          <img src="${cover(game.appid)}" alt="">
          <div><div class="name">${esc(game.name)}</div><div class="meta">AppID ${game.appid}</div></div>
          <div class="cards">${game.dropsRemaining} ${cardsWord(game.dropsRemaining)}</div>
        </div>`).join('') : ''}`;
  } else if (state.status === 'done') {
    body = `<div class="empty">Все карточки выбиты, очередь пуста.<br>Новые игры с карточками появятся здесь после следующего запуска.</div>
      <div class="now"><div><h3>Фармить больше нечего</h3><p>Можно закрыть окно — приложение останется в трее.</p></div>
      <button class="btn start" id="toggle">Проверить ещё раз</button></div>`;
  } else if (state.status === 'connecting') {
    body = `<div class="empty">Подключаюсь к Steam и читаю страницу значков…</div>`;
  } else {
    body = `
      ${state.queue.length ? `
      <div class="stats">
        <div class="stat"><b>${state.queue.length}</b><span>игр в очереди</span></div>
        <div class="stat"><b>${state.totalCards}</b><span>карточек осталось</span></div>
        <div class="stat"><b>${estimate(state.totalCards)}</b><span>примерно до конца</span></div>
      </div>` : ''}
      <div class="now">
        <div><h3>${state.status === 'error' ? 'Что-то пошло не так' : 'Фарм остановлен'}</h3>
        <p>${esc(state.error ?? 'Нажми «Фармить», чтобы продолжить с того же места.')}</p></div>
        <button class="btn start" id="toggle">Фармить</button>
      </div>
      ${state.queue.map((game) => `
        <div class="row">
          <img src="${cover(game.appid)}" alt="">
          <div><div class="name">${esc(game.name)}</div><div class="meta">AppID ${game.appid}</div></div>
          <div class="cards">${game.dropsRemaining} ${cardsWord(game.dropsRemaining)}</div>
        </div>`).join('')}`;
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
      <label><input type="checkbox" id="autostart" ${state.autostart ? 'checked' : ''}> Автозапуск с Windows</label>
      ${state.accountName || running ? '<button id="logout">Выйти из аккаунта</button>' : ''}
      <span style="margin-left:auto">v${esc(state.version ?? '')}</span>
    </div>
    <div class="log ${logOpen ? 'open' : ''}" id="log">${esc(logLines.join('\n'))}</div>`;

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
}

window.farmer.onState((next) => {
  state = next;
  render();
});
window.farmer.onLog((line) => {
  logLines.push(line);
  if (logLines.length > 300) logLines.shift();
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
