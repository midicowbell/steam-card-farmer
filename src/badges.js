import * as cheerio from 'cheerio';

/**
 * Разбор одной страницы значков Steam (steamcommunity.com/my/badges).
 *
 * Нас интересуют только строки игр с карточками: у них есть ссылка
 * вида /gamecards/<appid>/ и текст "N card drops remaining".
 * Значки сообщества, лет службы и т.п. таких ссылок не имеют и пропускаются.
 *
 * @param {string} html
 * @returns {{appid:number, name:string, dropsRemaining:number, playtimeHours:number|null}[]}
 */
export function parseBadgesPage(html) {
  const $ = cheerio.load(html);
  const games = [];

  $('.badge_row').each((_, row) => {
    const $row = $(row);

    const href = $row.find('a[href*="/gamecards/"]').first().attr('href') ?? '';
    const appidMatch = href.match(/\/gamecards\/(\d+)/);
    if (!appidMatch) return;
    const appid = Number(appidMatch[1]);

    const text = $row.text().replace(/\s+/g, ' ');
    let dropsRemaining = null;
    const dropsMatch = text.match(/(\d+)\s+card drops? remaining/i);
    if (dropsMatch) {
      dropsRemaining = Number(dropsMatch[1]);
    } else if (/no card drops remaining/i.test(text)) {
      dropsRemaining = 0;
    }
    if (dropsRemaining === null) return;

    const name = $row
      .find('.badge_title')
      .first()
      .clone()
      .find('.badge_view_details')
      .remove()
      .end()
      .text()
      .replace(/\s+/g, ' ')
      .trim();

    const playtimeMatch = text.match(/([\d,.]+)\s*hrs on record/i);
    const playtimeHours = playtimeMatch
      ? Number(playtimeMatch[1].replace(',', ''))
      : null;

    games.push({ appid, name: name || `App ${appid}`, dropsRemaining, playtimeHours });
  });

  return games;
}

/**
 * У одной игры на странице может быть две строки: обычный и фольгированный
 * значок. Оставляем одну запись с максимальным числом оставшихся выпадений.
 */
export function dedupeGames(games) {
  const byAppid = new Map();
  for (const game of games) {
    const existing = byAppid.get(game.appid);
    if (!existing || game.dropsRemaining > existing.dropsRemaining) {
      byAppid.set(game.appid, game);
    }
  }
  return [...byAppid.values()];
}

/** Очередь фарма: только игры, где карточки ещё выпадают. */
export function buildQueue(games, blacklist = new Set()) {
  return dedupeGames(games).filter(
    (game) => game.dropsRemaining > 0 && !blacklist.has(game.appid),
  );
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Скачивает все страницы значков и возвращает очередь фарма.
 * cookies — массив строк "name=value" из события webSession steam-user.
 */
export async function fetchBadgeQueue(cookies, { fetchFn = fetch, log = () => {} } = {}) {
  const cookieHeader = cookies.map((c) => c.split(';')[0]).join('; ');
  const all = [];
  const seenAppids = new Set();
  let previousHtml = null;

  for (let page = 1; page <= 100; page++) {
    let url = `https://steamcommunity.com/my/badges/?l=english&p=${page}`;
    let response;
    // /my/badges всегда редиректит на /profiles/<id>/badges — это норма,
    // идём за редиректом. Мёртвая веб-сессия редиректит на /login.
    for (let redirectCount = 0; ; redirectCount++) {
      response = await fetchFn(url, {
        headers: {
          Cookie: cookieHeader,
          'User-Agent': 'steam-card-farmer/0.1 (local prototype)',
        },
        redirect: 'manual',
      });
      if (response.status < 300 || response.status >= 400) break;
      const location = response.headers?.get?.('location');
      if (!location || redirectCount >= 5) {
        throw new Error(`Страница значков ответила HTTP ${response.status} без адреса перехода`);
      }
      const next = new URL(location, url);
      if (next.pathname.startsWith('/login')) {
        throw new Error(
          'Steam отправил на страницу входа — веб-сессия недействительна. ' +
            'Удали data/session.json и зайди по QR заново.',
        );
      }
      // Редирект Steam может потерять query (?l=english&p=N) — тогда каждая
      // «страница» окажется первой. Возвращаем недостающие параметры.
      for (const [key, value] of new URL(url).searchParams) {
        if (!next.searchParams.has(key)) next.searchParams.set(key, value);
      }
      url = next.toString();
    }
    if (!response.ok) {
      throw new Error(`Страница значков ответила HTTP ${response.status}`);
    }

    const html = await response.text();
    if (html === previousHtml) break;
    previousHtml = html;

    const games = parseBadgesPage(html);
    if (games.length === 0) break;
    // Страница без новых игр — пагинация зациклилась или страницы кончились.
    const newGames = games.filter((game) => !seenAppids.has(game.appid));
    if (newGames.length === 0) break;
    for (const game of games) seenAppids.add(game.appid);
    all.push(...games);
    log(`Страница значков ${page}: найдено игр с карточками — ${games.length}`);

    // Не долбим Steam запросами подряд.
    await sleep(400);
  }

  return buildQueue(all);
}
