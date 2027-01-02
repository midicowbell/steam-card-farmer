import * as cheerio from 'cheerio';
import { t } from './i18n.js';

/**
 * Parsing one Steam badges page (steamcommunity.com/my/badges).
 *
 * Only game rows with cards matter: they have a link
 * like /gamecards/<appid>/ and the text "N card drops remaining".
 * Community badges, years of service etc. have no such links and are skipped.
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
 * One game can have two rows on the page: normal and foil
 * badge. Keep one entry with the maximum drops remaining.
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

/**
 * Steam refunds a game with under 2 hours of playtime bought within
 * 14 days. The badges page shows playtime but not the purchase date,
 * so under-2-hours is the guard signal (same approach as ASF): farming
 * such a game could burn the owner's refund right. Unknown playtime
 * (null) is not treated as refundable — the page normally shows hours,
 * and blocking the whole queue on a parse miss would be worse.
 */
export const REFUND_PLAYTIME_LIMIT_HOURS = 2;

export function isRefundable(game) {
  return game.playtimeHours != null && game.playtimeHours < REFUND_PLAYTIME_LIMIT_HOURS;
}

/**
 * Split badge games into the farm queue and the skipped ones.
 * Blacklist wins over the refund guard: a blacklisted game is
 * reported as blacklisted even if it is also refundable.
 */
export function partitionQueue(games, { blacklist = new Set(), refundGuard = true } = {}) {
  const queue = [];
  const refundSkipped = [];
  const blacklisted = [];
  for (const game of dedupeGames(games)) {
    if (game.dropsRemaining <= 0) continue;
    if (blacklist.has(game.appid)) blacklisted.push(game);
    else if (refundGuard && isRefundable(game)) refundSkipped.push(game);
    else queue.push(game);
  }
  return { queue, refundSkipped, blacklisted };
}

/** Farm queue: only games that still drop cards and are not skipped. */
export function buildQueue(games, blacklistOrOptions = new Set()) {
  const options = blacklistOrOptions instanceof Set
    ? { blacklist: blacklistOrOptions, refundGuard: false }
    : blacklistOrOptions;
  return partitionQueue(games, options).queue;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Downloads all badge pages and returns the farm queue.
 * cookies — array of strings "name=value" from the steam-user webSession event.
 */
export async function fetchBadgeQueue(cookies, { fetchFn = fetch, log = () => {}, lang = 'ru' } = {}) {
  const cookieHeader = cookies.map((c) => c.split(';')[0]).join('; ');
  const all = [];
  const seenAppids = new Set();
  let previousHtml = null;

  for (let page = 1; page <= 100; page++) {
    let url = `https://steamcommunity.com/my/badges/?l=english&p=${page}`;
    let response;
    // /my/badges always redirects to /profiles/<id>/badges — that is normal,
    // follow the redirect. A dead web session redirects to /login.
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
        throw new Error(t(lang, 'badgesHttpNoLocation', { status: response.status }));
      }
      const next = new URL(location, url);
      if (next.pathname.startsWith('/login')) {
        throw new Error(t(lang, 'badgesDeadSession'));
      }
      // The Steam redirect can drop the query (?l=english&p=N) — then every
      // "page" would be the first one. Restore the missing parameters.
      for (const [key, value] of new URL(url).searchParams) {
        if (!next.searchParams.has(key)) next.searchParams.set(key, value);
      }
      url = next.toString();
    }
    if (!response.ok) {
      throw new Error(t(lang, 'badgesHttp', { status: response.status }));
    }

    const html = await response.text();
    if (html === previousHtml) break;
    previousHtml = html;

    const games = parseBadgesPage(html);
    if (games.length === 0) break;
    // A page with no new games — pagination looped or pages ended.
    const newGames = games.filter((game) => !seenAppids.has(game.appid));
    if (newGames.length === 0) break;
    for (const game of games) seenAppids.add(game.appid);
    all.push(...games);
    log(t(lang, 'badgesPageLog', { page, games: games.length }));

    // Do not hammer Steam with back-to-back requests.
    await sleep(400);
  }

  return buildQueue(all);
}
