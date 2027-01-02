const app = document.getElementById('app');
let state = null;
let logLines = [];
let logOpen = false;
let settingsOpen = false;
const ACCENTS = { red:['#ff7878','#ffb199','rgba(255,92,92,.20)'], violet:['#a78bfa','#d8b4fe','rgba(150,110,255,.20)'], blue:['#60a5fa','#93c5fd','rgba(80,140,255,.20)'], green:['#4ade80','#86efac','rgba(70,200,120,.18)'], amber:['#fbbf24','#fcd34d','rgba(240,180,60,.18)'] };

// Strings come from the main process (src/i18n.js) inside the state,
// so the renderer and the core always speak the same language.
const S = () => state?.strings ?? {};
const t = (key, params = {}) => {
  const template = S()[key] ?? key;
  if (typeof template !== 'string') return template;
  return template.replace(/\{(\w+)\}/g, (_, name) =>
    params[name] === undefined ? `{${name}}` : String(params[name]));
};
const plural = (n, forms) => {
  if (!forms) return '';
  if (state?.lang !== 'ru') return n === 1 ? forms[0] : forms[1];
  const mod10 = n % 10, mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return forms[0];
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return forms[1];
  return forms[2];
};
const cardsWord = (n) => plural(n, S().cardsForms);
const gamesWord = (n) => plural(n, S().gamesForms);
const minutesWord = (n) => plural(n, S().minutesForms);

const cover = (appid) =>
  `https://cdn.akamai.steamstatic.com/steam/apps/${appid}/capsule_231x87.jpg`;
const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

function estimate(totalCards) {
  if (!totalCards) return '—';
  const hours = (totalCards * 30) / 60;
  if (hours < 1) return t('approxMin');
  return t('approxHours', {
    h: hours.toLocaleString(state?.lang === 'ru' ? 'ru-RU' : 'en-US', {
      maximumFractionDigits: 1,
    }),
  });
}

// Next-card estimate: ~30 min from game start or the last drop,
// whichever is later. An estimate, not a promise.
const DROP_ESTIMATE_MS = 30 * 60_000;
function dropProgress(now = Date.now()) {
  if (!state?.currentGameSince) return null;
  const base = Math.max(state.currentGameSince, state.lastDropAt ?? 0);
  const leftMs = base + DROP_ESTIMATE_MS - now;
  return {
    fraction: Math.min(1, Math.max(0, 1 - leftMs / DROP_ESTIMATE_MS)),
    leftMin: Math.ceil(leftMs / 60_000),
    overdue: leftMs <= 0,
  };
}
function elapsedClock(now = Date.now()) {
  if (!state?.currentGameSince) return null;
  const totalSec = Math.max(0, Math.floor((now - state.currentGameSince) / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}
function timerText(now = Date.now()) {
  if (!state?.currentGameSince) return t('checkEvery');
  const elapsedMs = Math.max(0, now - state.currentGameSince);
  const totalMin = Math.floor(elapsedMs / 60_000);
  const farmed = totalMin >= 60
    ? `${Math.floor(totalMin / 60)} ${t('hoursShort')} ${String(totalMin % 60).padStart(2, '0')} ${t('minutesShort')}`
    : totalMin >= 1
      ? `${totalMin} ${t('minutesShort')}`
      : `${Math.floor(elapsedMs / 1000)} ${t('secondsShort')}`;
  const progress = dropProgress(now);
  const next = progress.overdue
    ? t('nextCardSoonLong')
    : t('nextCardInLong', { n: progress.leftMin, word: minutesWord(progress.leftMin) });
  return `${t('farmingFor', { time: farmed })} · ${next}`;
}

// Status without a pill: text in the account line, colour of the
// progress hairline under the header. Farming needs no label at all —
// the moving line and the clock say it.
const STATUS_LINE = {
  paused: 'statusPaused',
  connecting: 'statusConnecting',
  qr: 'statusQr',
  done: 'statusDone',
  refund: 'statusRefund',
  error: 'statusError',
  stopped: 'statusStopped',
  idle: 'statusStopped',
};
const DOT_CLASS = {
  farming: '',
  paused: 'warn',
  connecting: 'warn',
  qr: 'warn',
  done: '',
  refund: 'warn',
  error: 'warn',
  stopped: 'off',
  idle: 'off',
};

const LOGO = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round"><rect x="3" y="6" width="13" height="15" rx="2.5" transform="rotate(-8 9 13)"/><path d="M16 4l5 2-4 12"/></svg>`;

function metricsHtml() {
  if (!state.queue.length) return '';
  return `<div class="metrics">
    <span><b>${state.queue.length}</b> ${t('gamesInQueue', { word: gamesWord(state.queue.length) })}</span><i></i>
    <span><b>${state.totalCards}</b> ${t('cardsLeft', { word: cardsWord(state.totalCards) })}</span><i></i>
    <span><b>${estimate(state.totalCards)}</b> ${t('approxToEnd')}</span>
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
      <button class="skipbtn" data-blacklist="${game.appid}" data-name="${esc(game.name)}" title="${t('dontFarmTitle')}">${t('dontFarm')}</button>
    </div>`).join('') +
    (rest > 0
      ? `<div class="row more"><span class="meta">${t('andMoreGames', { n: rest, word: gamesWord(rest) })}</span></div>`
      : '');
}

// Games held back by the refund guard: visible, dimmed, with the reason
// as plain text (no pill), so the user sees cards are not lost.
function refundSkippedHtml() {
  const games = state.refundSkipped ?? [];
  if (!games.length) return '';
  return `<div class="sec">${t('refundSkippedSection')}</div>` + games.slice(0, QUEUE_LIMIT).map((game) => `
    <div class="row skipped">
      <span class="icon"><img src="${cover(game.appid)}" alt="" width="72" height="34" loading="lazy" decoding="async"></span>
      <span class="grow">
        <span class="name">${esc(game.name)}</span>
        <span class="sub">${t('refundSkippedNote')}${game.playtimeHours != null ? ` · ${t('playtimeHours', { hours: game.playtimeHours })}` : ''}</span>
      </span>
      <span class="type">${game.dropsRemaining} ${cardsWord(game.dropsRemaining)}</span>
    </div>`).join('');
}

function blacklistNoteHtml() {
  const n = (state.blacklisted ?? []).length;
  if (!n) return '';
  return `<div class="row more"><span class="meta">${t('blacklistNote', { n, word: gamesWord(n) })}</span></div>`;
}

function currentHtml(current, paused) {
  return `
    <div class="sec">${t('nowFarming')}</div>
    <div class="row selected">
      <span class="icon big"><img src="${cover(current.appid)}" alt="" width="96" height="45" decoding="async"></span>
      <span class="grow">
        <span class="name">${esc(current.name)}</span>
        <span class="sub">${paused
          ? t('pausedOtherDevice')
          : `<span id="farmTimer">${timerText()}</span>`}</span>
        <span class="dots">${'<i></i>'.repeat(Math.max(0, current.dropsRemaining ?? 0))}</span>
      </span>
      <button class="glassbtn danger" id="toggle">${t('stop')}</button>
    </div>`;
}

function updateButtonHtml() {
  const update = state.update;
  if (!update) {
    return `<button class="updbtn ghost" id="checkUpdate" title="${t('checkUpdates')}">↻</button>`;
  }
  if (update.status === 'checking') {
    return `<span class="updbtn busy">${t('checkingUpdates')}</span>`;
  }
  if (update.status === 'uptodate') {
    return `<span class="updbtn ready">${t('upToDate')}</span>`;
  }
  if (update.status === 'available') {
    return `<button class="updbtn" id="downloadUpdate" title="${t('updateAvailable', { version: esc(update.version) })}">↓ ${t('updateButton', { version: esc(update.version) })}</button>`;
  }
  if (update.status === 'downloading') {
    return `<span class="updbtn busy">${t('updateDownloading', { version: esc(update.version), percent: update.percent ?? 0 })}</span>`;
  }
  if (update.status === 'downloaded') {
    return `<button class="updbtn ready" id="installUpdate" title="${t('updateAvailable', { version: esc(update.version) })}">${t('updateButton', { version: esc(update.version) })} · ${t('restart')}</button>`;
  }
  return '';
}

function accountsHtml() {
  const pills = (state.accounts ?? []).map((account) => {
    const cls = DOT_CLASS[account.status] ?? 'off';
    const name = account.accountName ?? (account.pending ? t('newAccount') : account.id);
    const game = account.currentGame && ['farming', 'paused'].includes(account.status)
      ? account.currentGame.name : '';
    return `<span class="accpill ${account.id === state.selectedId ? 'sel' : ''}">
      <button class="accmain" data-acc="${esc(account.id)}" title="${esc(name)}${game ? ` · ${esc(game)}` : ''}">
        <span class="dot ${cls}"></span><span class="accname">${esc(name)}</span>
        ${game ? `<span class="accgame">${esc(game)}</span>` : ''}
      </button>
      <button class="accx" data-remove="${esc(account.id)}" title="${t('removeAccount')}" aria-label="${t('removeAccountNamed', { name: esc(name) })}">×</button>
    </span>`;
  }).join('');
  return `<div class="accounts">${pills}
    <button class="accpill add" id="addAccount" title="${t('addAccountTitle')}">${t('addAccount')}</button>
  </div>`;
}

// Header right side while farming: mono clock + next-card estimate.
// Other states show nothing there; the account line carries the status.
function headerClockHtml() {
  if (state.status !== 'farming' || !state.currentGameSince) return '';
  const progress = dropProgress();
  return `<span class="clock">
    <b id="farmClock">${elapsedClock()}</b>
    <span id="farmNext">${progress.overdue ? t('nextCardSoon') : t('nextCardIn', { n: progress.leftMin })}</span>
  </span>`;
}
function progressLineHtml() {
  if (state.status === 'farming' && state.currentGameSince) {
    const pct = Math.round(dropProgress().fraction * 1000) / 10;
    return `<div class="progress"><i id="farmProgress" data-pct="${pct}"></i></div>`;
  }
  const cls = { paused: 'warn', connecting: 'warn', qr: 'warn', refund: 'warn', error: 'err', done: 'done' }[state.status];
  return cls ? `<div class="progress ${cls}"><i class="full"></i></div>` : '';
}

function settingsHtml() {
  if (!settingsOpen) return '';
  const swatches = Object.entries(ACCENTS).map(([name, [a1]]) =>
    `<button class="swatch sw-${name} ${state.accent === name ? 'sel' : ''}" data-accent="${name}" title="${name}"></button>`).join('');
  const blacklisted = state.blacklist ?? [];
  const blacklistRows = blacklisted.length
    ? blacklisted.map((game) => `
      <div class="setrow blrow"><span class="blname">${esc(game.name)} <span class="meta">AppID ${game.appid}</span></span>
        <button class="accx" data-unblacklist="${game.appid}" title="${t('removeFromBlacklist')}" aria-label="${t('removeFromBlacklist')}">×</button></div>`).join('')
    : `<div class="setrow"><span class="sub">${t('blacklistEmpty')}</span></div>`;
  return `<div class="settings">
    <div class="setrow"><span class="grow"><span>${t('refundGuard')}</span>
      <span class="sub">${t('refundGuardHint')}</span></span>
      <button class="toggle ${state.refundGuard ? 'on' : ''}" id="refundGuardToggle"><i></i></button></div>
    <div class="setrow"><span>${t('compactMode')}</span>
      <button class="toggle ${state.compact ? 'on' : ''}" id="compactToggle"><i></i></button></div>
    <div class="setrow"><span>${t('accentColor')}</span><span class="swatches">${swatches}</span></div>
    <div class="setrow"><span>${t('autostart')}</span>
      <button class="toggle ${state.autostart ? 'on' : ''}" id="autostartToggle"><i></i></button></div>
    <div class="setrow"><span>${t('languageTitle')}</span>
      <button class="action" id="langBtn">${state.lang === 'ru' ? 'RU' : 'EN'}<kbd>${state.lang === 'ru' ? 'EN' : 'RU'}</kbd></button></div>
    <div class="sec blsec">${t('blacklistSection')}</div>
    ${blacklistRows}
  </div>`;
}
function compactHtml() {
  const current = state.currentGame;
  const running = ['farming', 'paused'].includes(state.status);
  const progress = dropProgress();
  return `<div class="glass compactbar">
    <div class="glow"></div>
    <span class="logo small">${LOGO}</span>
    <span class="grow">
      <span class="name">${esc(current?.name ?? t('appName') ?? 'Steam Card Farmer')}</span>
      <span class="sub" id="farmTimer">${running ? timerText() : esc(state.accountName ?? '')}</span>
    </span>
    <span class="compactclock">
      <span id="farmClock">${elapsedClock() ?? ''}</span>
      <span class="progress"><i id="farmProgress" data-pct="${progress ? Math.round(progress.fraction * 100) : 0}"></i></span>
    </span>
    <button class="glassbtn ${running ? 'danger' : 'go'}" id="toggle">${running ? t('stop') : t('farm')}</button>
    <button class="winbtn" id="expandBtn" title="${t('expand')}">⤢</button>
    <button class="winbtn" id="winClose" title="${t('closeToTray')}">×</button>
  </div>`;
}
function render() {
  if (!state) return;
  const [a1, a2, aglow] = ACCENTS[state.accent] ?? ACCENTS.red;
  document.documentElement.style.setProperty('--a1', a1);
  document.documentElement.style.setProperty('--a2', a2);
  document.documentElement.style.setProperty('--aglow', aglow);
  document.body.classList.toggle('compact', state.compact);
  if (state.compact) {
    app.innerHTML = compactHtml();
    document.getElementById('toggle')?.addEventListener('click', toggleFarm);
    document.getElementById('expandBtn')?.addEventListener('click', () => window.farmer.setCompact(false));
    document.getElementById('winClose')?.addEventListener('click', () => window.farmer.close?.());
    const cbar = document.getElementById('farmProgress');
    if (cbar) cbar.style.width = `${cbar.dataset.pct ?? 0}%`;
    requestAnimationFrame(() => {
      window.farmer.resize?.(Math.ceil(app.getBoundingClientRect().height) + 52, 660);
    });
    return;
  }
  if (!state) {
    app.innerHTML = '<div class="glass"><div class="empty">…</div></div>';
    return;
  }
  const running = ['qr', 'connecting', 'farming', 'paused'].includes(state.status);
  const current = state.currentGame;
  const rest = state.queue.filter((game) => game.appid !== current?.appid);
  const query = current && (state.status === 'farming' || state.status === 'paused')
    ? current.name
    : state.status === 'qr'
      ? t('qrTitle')
      : 'Steam Card Farmer';
  const statusKey = STATUS_LINE[state.status];
  const accountLine = [
    state.accountName ? esc(state.accountName) : t('localApp'),
    t('invisible'),
    ...(statusKey ? [t(statusKey)] : []),
  ].join(' · ');

  let body = '';
  if (state.status === 'qr') {
    body = `
      <div class="qr">
        <div class="qrbox">${state.qrDataUrl
          ? `<img src="${state.qrDataUrl}" alt="${t('qrAlt')}">`
          : `<div><div class="spinner"></div><div class="qrwait">${t('qrGenerating')}</div></div>`}</div>
        <h3>${state.qrScanned ? t('qrConfirm') : t('qrScan')}</h3>
        <p>${t('qrHint')}</p>
        <div class="scanstate ${state.qrScanned ? 'ok' : ''}"><span class="dot"></span>${
          state.qrScanned ? t('qrScannedWait') : t('qrWaitScan')}</div>
      </div>
      ${metricsHtml()}`;
  } else if (current && (state.status === 'farming' || state.status === 'paused')) {
    body = `${metricsHtml()}
      ${currentHtml(current, state.status === 'paused')}
      ${rest.length ? `<div class="sec">${t('nextInQueue')}</div>` + queueHtml(rest) : ''}
      ${refundSkippedHtml()}${blacklistNoteHtml()}`;
  } else if (state.status === 'refund') {
    body = `
      <div class="sec">${t('queue')}</div>
      <div class="row selected"><span class="grow">
        <span class="name">${t('allRefundableTitle')}</span>
        <span class="sub">${t('allRefundableHint')}</span>
      </span><button class="glassbtn go" id="toggle">${t('checkAgain')}</button></div>
      ${refundSkippedHtml()}${blacklistNoteHtml()}`;
  } else if (state.status === 'done') {
    body = `${metricsHtml()}
      <div class="sec">${t('queue')}</div>
      <div class="row selected"><span class="grow">
        <span class="name">${t('allCardsDone')}</span>
        <span class="sub">${t('queueEmptyHint')}</span>
      </span><button class="glassbtn go" id="toggle">${t('checkAgain')}</button></div>
      ${refundSkippedHtml()}${blacklistNoteHtml()}`;
  } else if (state.status === 'connecting') {
    body = `${metricsHtml()}
      <div class="empty"><div class="spinner"></div><b>${t('connectingTitle')}</b>
      <span>${t('connectingHint')}</span></div>
      ${state.queue.length ? `<div class="sec">${t('queue')}</div>` + queueHtml(state.queue) : ''}
      ${refundSkippedHtml()}${blacklistNoteHtml()}`;
  } else {
    body = `${metricsHtml()}
      <div class="sec">${state.status === 'error' ? t('errorTitle') : t('stoppedTitle')}</div>
      <div class="row selected"><span class="grow">
        <span class="name">${state.status === 'error' ? t('somethingWrong') : t('readyToContinue')}</span>
        <span class="sub">${esc(state.error ?? t('resumeHint'))}</span>
      </span><button class="glassbtn go" id="toggle">${t('farm')}</button></div>
      ${state.queue.length ? `<div class="sec">${t('queue')}</div>` + queueHtml(state.queue) : ''}
      ${refundSkippedHtml()}${blacklistNoteHtml()}`;
  }

  app.innerHTML = `
  <div class="glass">
    <div class="glow"></div>
    <header class="cmd">
      <span class="logo">${LOGO}</span>
      <span class="query">${esc(query)}<span class="caret"></span></span>
      ${headerClockHtml()}
      <span class="winbtns">
        <button id="winMin" title="${t('minimize')}" aria-label="${t('minimize')}"><svg width="11" height="11" viewBox="0 0 12 12"><path d="M2 6h8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg></button>
        <button id="winClose" title="${t('closeToTray')}" aria-label="${t('closeToTray')}"><svg width="11" height="11" viewBox="0 0 12 12"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg></button>
      </span>
    </header>
    ${progressLineHtml()}
    <div class="account">${accountLine}</div>
    ${accountsHtml()}
    ${state.encryptionAvailable ? '' : `<div class="banner">${t('encryptionWarning')}</div>`}
    <main>${body}</main>
    ${settingsHtml()}
    <div class="log ${logOpen ? 'open' : ''}" id="log">${logOpen ? esc(logLines.join('\n')) : ''}</div>
    <footer class="foot">
      <span class="logo small">${LOGO}</span>
      <span class="ver">Steam Card Farmer · v${esc(state.version ?? '')}</span>${updateButtonHtml()}
      <span class="spacer"></span>
      <button class="action" id="logBtn">${logOpen ? t('hideLog') : t('log')}<kbd>Ctrl</kbd><kbd>L</kbd></button>
      <button class="action ${settingsOpen ? 'on' : ''}" id="settingsBtn" title="${t('settings')}">⚙</button>
      ${state.accountName || running ? `<button class="action" id="logout">${t('logout')}</button>` : ''}
    </footer>
  </div>`;

  document.getElementById('toggle')?.addEventListener('click', toggleFarm);
  document.getElementById('logBtn').addEventListener('click', toggleLog);
  document.getElementById('settingsBtn').addEventListener('click', () => {
    settingsOpen = !settingsOpen; render();
  });
  document.getElementById('langBtn')?.addEventListener('click', () =>
    window.farmer.setLanguage(state.lang === 'ru' ? 'en' : 'ru'));
  document.getElementById('compactToggle')?.addEventListener('click', () =>
    window.farmer.setCompact(!state.compact));
  document.getElementById('autostartToggle')?.addEventListener('click', () =>
    window.farmer.setAutostart(!state.autostart));
  document.querySelectorAll('[data-accent]').forEach((el) =>
    el.addEventListener('click', () => window.farmer.setAccent(el.dataset.accent)));
  document.getElementById('refundGuardToggle')?.addEventListener('click', () =>
    window.farmer.setRefundGuard(!state.refundGuard));
  document.querySelectorAll('[data-blacklist]').forEach((el) =>
    el.addEventListener('click', () =>
      window.farmer.blacklistAdd({ appid: Number(el.dataset.blacklist), name: el.dataset.name })));
  document.querySelectorAll('[data-unblacklist]').forEach((el) =>
    el.addEventListener('click', () => window.farmer.blacklistRemove(Number(el.dataset.unblacklist))));
  document.getElementById('winMin').addEventListener('click', () => window.farmer.minimize?.());
  document.getElementById('winClose').addEventListener('click', () => window.farmer.close?.());
  document.querySelectorAll('[data-acc]').forEach((el) =>
    el.addEventListener('click', () => window.farmer.selectAccount(el.dataset.acc)));
  document.querySelectorAll('[data-remove]').forEach((el) =>
    el.addEventListener('click', () => confirmRemove(el.dataset.remove)));
  document.getElementById('addAccount')?.addEventListener('click', () =>
    window.farmer.addAccount());
  document.getElementById('installUpdate')?.addEventListener('click', () =>
    window.farmer.installUpdate());
  document.getElementById('downloadUpdate')?.addEventListener('click', () =>
    window.farmer.downloadUpdate());
  document.getElementById('checkUpdate')?.addEventListener('click', () =>
    window.farmer.checkUpdate());
  document.getElementById('logout')?.addEventListener('click', () =>
    confirmRemove(state.selectedId));
  const bar = document.getElementById('farmProgress');
  if (bar) bar.style.width = `${bar.dataset.pct ?? 0}%`;
  const logEl = document.getElementById('log');
  if (logEl) logEl.scrollTop = logEl.scrollHeight;
  requestAnimationFrame(() => {
    window.farmer.resize?.(Math.ceil(app.getBoundingClientRect().height) + 52, 652);
  });
}

function confirmRemove(id) {
  const account = (state.accounts ?? []).find((a) => a.id === id);
  const name = account?.accountName ?? t('thisAccount');
  if (confirm(t('confirmRemove', { name }))) {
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
    lang: next.lang ?? 'en',
    strings: next.strings ?? {},
    encryptionAvailable: next.encryptionAvailable,
    update: next.update ?? null,
    autostart: next.autostart,
    accent: next.accent ?? 'red',
    compact: next.compact === true,
    refundGuard: next.refundGuard !== false,
    blacklist: next.blacklist ?? [],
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

// One-second tick for the clock/progress/timer — renderer only, and only
// while the window is open: in the tray the window is destroyed, so
// there is no interval and background CPU stays at zero.
setInterval(() => {
  if (document.visibilityState !== 'visible' || !state) return;
  const timer = document.getElementById('farmTimer');
  if (timer) timer.textContent = timerText();
  const clock = document.getElementById('farmClock');
  if (clock) clock.textContent = elapsedClock();
  const progress = dropProgress();
  const bar = document.getElementById('farmProgress');
  if (bar && progress) bar.style.width = `${Math.round(progress.fraction * 1000) / 10}%`;
  const next = document.getElementById('farmNext');
  if (next && progress) {
    next.textContent = progress.overdue
      ? t('nextCardSoon')
      : t('nextCardIn', { n: progress.leftMin });
  }
}, 1000);
window.farmer.onLog((line) => {
  logLines.push(line);
  if (logLines.length > 300) logLines.shift();
  if (!logOpen) return;
  const bar = document.getElementById('farmProgress');
  if (bar) bar.style.width = `${bar.dataset.pct ?? 0}%`;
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
