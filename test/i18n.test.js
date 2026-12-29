import assert from 'node:assert/strict';
import test from 'node:test';
import { STRINGS, cardsWord, detectLang, gamesWord, minutesWord, t } from '../src/i18n.js';

test('i18n: both dictionaries have exactly the same keys', () => {
  assert.deepEqual(Object.keys(STRINGS.en).sort(), Object.keys(STRINGS.ru).sort());
});

test('i18n: interpolation and fallback', () => {
  assert.equal(t('ru', 'nextCardIn', { n: 13 }), 'до карточки ~13 мин');
  assert.equal(t('en', 'nextCardIn', { n: 13 }), 'next card in ~13 min');
  assert.equal(t('fr', 'stop'), 'Stop');
});

test('i18n: plural grammar for both languages', () => {
  assert.equal(cardsWord('ru', 1), 'карточка');
  assert.equal(cardsWord('ru', 3), 'карточки');
  assert.equal(cardsWord('ru', 7), 'карточек');
  assert.equal(cardsWord('ru', 21), 'карточка');
  assert.equal(cardsWord('en', 1), 'card');
  assert.equal(cardsWord('en', 2), 'cards');
  assert.equal(gamesWord('ru', 2), 'игры');
  assert.equal(gamesWord('en', 1), 'game');
  assert.equal(minutesWord('ru', 5), 'минут');
  assert.equal(minutesWord('en', 1), 'minute');
});

test('i18n: locale detection', () => {
  assert.equal(detectLang('ru-RU'), 'ru');
  assert.equal(detectLang('ru'), 'ru');
  assert.equal(detectLang('en-US'), 'en');
  assert.equal(detectLang('de-DE'), 'en');
  assert.equal(detectLang(undefined), 'en');
});
