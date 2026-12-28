import assert from 'node:assert/strict';
import test from 'node:test';
import { buildQueue, dedupeGames, fetchBadgeQueue, parseBadgesPage } from '../src/badges.js';

// Упрощённая копия реальной разметки steamcommunity.com/my/badges
const pageHtml = `
<div class="badges_sheet">
  <div class="badge_row is_link">
    <a class="badge_row_overlay" href="https://steamcommunity.com/id/tester/gamecards/570/"></a>
    <div class="badge_row_inner">
      <div class="badge_title_row">
        <div class="badge_title">Dota 2 <span class="badge_view_details">View details</span></div>
      </div>
      <div class="badge_title_stats">
        <div class="badge_title_stats_drops">
          <span class="progress_info_bold">3 card drops remaining</span>
        </div>
        <div class="badge_title_stats_playtime">12.5 hrs on record</div>
      </div>
    </div>
  </div>
  <div class="badge_row is_link">
    <a class="badge_row_overlay" href="https://steamcommunity.com/id/tester/gamecards/570/?border=1"></a>
    <div class="badge_row_inner">
      <div class="badge_title">Dota 2 Foil <span class="badge_view_details">View details</span></div>
      <span class="progress_info_bold">3 card drops remaining</span>
    </div>
  </div>
  <div class="badge_row is_link">
    <a class="badge_row_overlay" href="https://steamcommunity.com/id/tester/gamecards/440/"></a>
    <div class="badge_row_inner">
      <div class="badge_title">Team Fortress 2 <span class="badge_view_details">View details</span></div>
      <span class="progress_info_bold">1 card drop remaining</span>
      <div class="badge_title_stats_playtime">1,234 hrs on record</div>
    </div>
  </div>
  <div class="badge_row is_link">
    <a class="badge_row_overlay" href="https://steamcommunity.com/id/tester/gamecards/730/"></a>
    <div class="badge_row_inner">
      <div class="badge_title">Counter-Strike 2 <span class="badge_view_details">View details</span></div>
      <span class="progress_info_bold">No card drops remaining</span>
    </div>
  </div>
  <div class="badge_row">
    <div class="badge_row_inner">
      <div class="badge_title">Steam Community Badge</div>
      <span>Level 2</span>
    </div>
  </div>
</div>`;

test('parseBadgesPage достаёт игры, оставшиеся карточки и часы', () => {
  const games = parseBadgesPage(pageHtml);
  assert.equal(games.length, 4);
  assert.deepEqual(games[0], {
    appid: 570,
    name: 'Dota 2',
    dropsRemaining: 3,
    playtimeHours: 12.5,
  });
  assert.equal(games[2].dropsRemaining, 1);
  assert.equal(games[2].playtimeHours, 1234);
  assert.equal(games[3].dropsRemaining, 0);
});

test('dedupeGames схлопывает обычный и фольгированный значок одной игры', () => {
  const games = dedupeGames(parseBadgesPage(pageHtml));
  assert.equal(games.filter((game) => game.appid === 570).length, 1);
});

test('buildQueue оставляет только игры с карточками и учитывает чёрный список', () => {
  const queue = buildQueue(parseBadgesPage(pageHtml));
  assert.deepEqual(
    queue.map((game) => game.appid),
    [570, 440],
  );
  const filtered = buildQueue(parseBadgesPage(pageHtml), new Set([570]));
  assert.deepEqual(
    filtered.map((game) => game.appid),
    [440],
  );
});

test('fetchBadgeQueue ходит по страницам и останавливается на пустой', async () => {
  const pages = [pageHtml, '<div class="badges_sheet"></div>'];
  let calls = 0;
  const fetchFn = async () => {
    const html = pages[calls] ?? pages.at(-1);
    calls += 1;
    return { ok: true, status: 200, text: async () => html };
  };
  const queue = await fetchBadgeQueue(['steamLoginSecure=abc'], { fetchFn });
  assert.equal(calls, 2);
  assert.deepEqual(
    queue.map((game) => game.appid),
    [570, 440],
  );
});

test('fetchBadgeQueue ругается на редирект при мёртвой сессии', async () => {
  const fetchFn = async () => ({
    ok: false,
    status: 302,
    headers: { get: () => 'https://steamcommunity.com/login/home/?goto=my%2Fbadges' },
    text: async () => '',
  });
  await assert.rejects(
    () => fetchBadgeQueue(['steamLoginSecure=dead'], { fetchFn }),
    /веб-сессия недействительна/,
  );
});

test('fetchBadgeQueue идёт за обычным редиректом /my/badges на профиль', async () => {
  const responses = [
    {
      ok: false,
      status: 302,
      headers: {
        get: () => 'https://steamcommunity.com/profiles/76561198000000000/badges/?l=english&p=1',
      },
      text: async () => '',
    },
    { ok: true, status: 200, headers: { get: () => null }, text: async () => pageHtml },
    {
      ok: false,
      status: 302,
      headers: {
        get: () => 'https://steamcommunity.com/profiles/76561198000000000/badges/?l=english&p=2',
      },
      text: async () => '',
    },
    {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => '<div class="badges_sheet"></div>',
    },
  ];
  let calls = 0;
  const fetchFn = async () => responses[calls++];
  const queue = await fetchBadgeQueue(['steamLoginSecure=abc'], { fetchFn });
  assert.equal(calls, 4);
  assert.deepEqual(
    queue.map((game) => game.appid),
    [570, 440],
  );
});

test('fetchBadgeQueue сохраняет p при редиректе без query и не зацикливается на повторах', async () => {
  const urls = [];
  const fetchFn = async (url) => {
    urls.push(url);
    if (url.includes('/my/badges')) {
      return {
        ok: false,
        status: 302,
        headers: { get: () => 'https://steamcommunity.com/profiles/76561198000000000/badges/' },
        text: async () => '',
      };
    }
    // Steam отдаёт одну и ту же страницу на любой p — должны остановиться.
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => pageHtml };
  };
  const queue = await fetchBadgeQueue(['steamLoginSecure=abc'], { fetchFn });
  assert.ok(urls[1].includes('p=1'), `редирект потерял p: ${urls[1]}`);
  assert.ok(urls[3].includes('p=2'), `вторая страница без p=2: ${urls[3]}`);
  assert.equal(urls.length, 4);
  assert.deepEqual(
    queue.map((game) => game.appid),
    [570, 440],
  );
});
