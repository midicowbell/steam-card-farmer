import assert from 'node:assert/strict';
import test from 'node:test';
import { buildQueue, dedupeGames, fetchBadgeQueue, parseBadgesPage } from '../src/badges.js';

// Simplified copy of real markup from steamcommunity.com/my/badges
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

test('parseBadgesPage extracts games, drops remaining and hours', () => {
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

test('dedupeGames collapses normal and foil badges of one game', () => {
  const games = dedupeGames(parseBadgesPage(pageHtml));
  assert.equal(games.filter((game) => game.appid === 570).length, 1);
});

test('buildQueue keeps only games with cards and honors the blacklist', () => {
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

test('fetchBadgeQueue walks pages and stops on an empty one', async () => {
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

test('fetchBadgeQueue errors on redirect with a dead session', async () => {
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

test('fetchBadgeQueue follows the normal /my/badges redirect to the profile', async () => {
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

test('fetchBadgeQueue preserves p across query-less redirects and does not loop', async () => {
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
    // Steam returns the same page for any p — must stop.
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => pageHtml };
  };
  const queue = await fetchBadgeQueue(['steamLoginSecure=abc'], { fetchFn });
  assert.ok(urls[1].includes('p=1'), `redirect lost p: ${urls[1]}`);
  assert.ok(urls[3].includes('p=2'), `second page without p=2: ${urls[3]}`);
  assert.equal(urls.length, 4);
  assert.deepEqual(
    queue.map((game) => game.appid),
    [570, 440],
  );
});

test('refund guard: under 2 hours skipped, 2+ and unknown playtime farm', async () => {
  const { partitionQueue, isRefundable } = await import('../src/badges.js');
  const games = [
    { appid: 1, name: 'Fresh', dropsRemaining: 3, playtimeHours: 0.4 },
    { appid: 2, name: 'Almost', dropsRemaining: 2, playtimeHours: 1.99 },
    { appid: 3, name: 'Exactly two', dropsRemaining: 2, playtimeHours: 2 },
    { appid: 4, name: 'Old', dropsRemaining: 1, playtimeHours: 40 },
    { appid: 5, name: 'Unknown hours', dropsRemaining: 1, playtimeHours: null },
    { appid: 6, name: 'No cards', dropsRemaining: 0, playtimeHours: 0.1 },
  ];
  assert.equal(isRefundable(games[0]), true);
  assert.equal(isRefundable(games[2]), false);
  assert.equal(isRefundable(games[4]), false);

  const guarded = partitionQueue(games);
  assert.deepEqual(guarded.queue.map((g) => g.appid), [3, 4, 5]);
  assert.deepEqual(guarded.refundSkipped.map((g) => g.appid), [1, 2]);
  assert.deepEqual(guarded.blacklisted, []);

  const unguarded = partitionQueue(games, { refundGuard: false });
  assert.deepEqual(unguarded.queue.map((g) => g.appid), [1, 2, 3, 4, 5]);
  assert.deepEqual(unguarded.refundSkipped, []);
});

test('blacklist wins over refund guard in partitionQueue', async () => {
  const { partitionQueue } = await import('../src/badges.js');
  const games = [
    { appid: 1, name: 'Fresh and banned', dropsRemaining: 3, playtimeHours: 0.4 },
    { appid: 2, name: 'Old and banned', dropsRemaining: 1, playtimeHours: 40 },
    { appid: 3, name: 'Fine', dropsRemaining: 1, playtimeHours: 40 },
  ];
  const parts = partitionQueue(games, { blacklist: new Set([1, 2]) });
  assert.deepEqual(parts.queue.map((g) => g.appid), [3]);
  assert.deepEqual(parts.blacklisted.map((g) => g.appid), [1, 2]);
  assert.deepEqual(parts.refundSkipped, []);
});
