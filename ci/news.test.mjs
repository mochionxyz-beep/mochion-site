import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFeed, selectHeadlines, sameStory, decode, fetchHeadlines, FEEDS } from './news.mjs';

const NOW = Date.parse('2026-12-06T18:00:00Z');
const item = (title, link, date) => `<item><title>${title}</title><link>${link}</link><pubDate>${date}</pubDate></item>`;
const rss = (...items) => `<?xml version="1.0"?><rss><channel><title>feed</title>${items.join('')}</channel></rss>`;

test('parses CDATA titles, entities, CDATA links, and strips tracking params', () => {
  const xml = rss(
    item('<![CDATA[Exchange pauses withdrawals ]]>', 'https://a.example/x', 'Sun, 06 Dec 2026 16:31:23 +0000'),
    item('Users Told to &#39;Calmly&#39; Withdraw &amp; Wait', '<![CDATA[https://b.example/y?utm_source=rss]]>', 'Sun, 06 Dec 2026 15:00:00 +0000'),
  );
  const h = parseFeed(xml, 'Feed');
  assert.equal(h.length, 2);
  assert.equal(h[0].title, 'Exchange pauses withdrawals');
  assert.equal(h[1].title, "Users Told to 'Calmly' Withdraw & Wait");
  assert.equal(h[1].link, 'https://b.example/y');
  assert.equal(h[0].source, 'Feed');
  assert.equal(h[0].published, Date.parse('2026-12-06T16:31:23Z'));
});

test('drops items without a title or an https link', () => {
  const h = parseFeed(rss(item('', 'https://a.example', 'Sun, 06 Dec 2026 16:00:00 +0000'), item('ok', 'http://insecure.example', 'Sun, 06 Dec 2026 16:00:00 +0000')), 'F');
  assert.equal(h.length, 0);
});

test('decode leaves unknown entities alone and collapses whitespace', () => {
  assert.equal(decode('a  &foo;\n b'), 'a &foo; b');
});

const H = (title, hoursAgo, source = 'S') => ({ title, link: 'https://x.example/' + encodeURIComponent(title), source, published: NOW - hoursAgo * 3600_000 });

test('keeps only fresh headlines, newest first', () => {
  const out = selectHeadlines([H('Old story about exchange outage', 48), H('Network upgrade ships to mainnet', 2), H('Stablecoin issuer publishes reserve report', 10)], { now: NOW });
  assert.deepEqual(out.map((h) => h.title), ['Network upgrade ships to mainnet', 'Stablecoin issuer publishes reserve report']);
});

test('skips roundups, price calls and legal stories about people', () => {
  const out = selectHeadlines([
    H("Here's what happened in crypto today", 1),
    H('Bitcoin price prediction for next week', 1),
    H('Founder sentenced to prison for fraud', 1),
    H('Exchange restores withdrawals after outage', 1),
  ], { now: NOW });
  assert.deepEqual(out.map((h) => h.title), ['Exchange restores withdrawals after outage']);
});

test('one headline per story across outlets', () => {
  const out = selectHeadlines([
    H('Ethereum Foundation says widely used cryptography is weak, urges Tornado users to withdraw', 1, 'The Block'),
    H('Tornado users told to calmly withdraw as Ethereum Foundation flags cryptography flaw', 2, 'Decrypt'),
    H('Payward wins conditional approval for national trust bank', 3, 'Cointelegraph'),
  ], { now: NOW });
  assert.equal(out.length, 2);
  assert.equal(out[0].source, 'The Block');
});

test('a story an earlier news draft already covered is not offered again', () => {
  const out = selectHeadlines([H('Payward wins conditional approval for national trust bank', 1)], {
    now: NOW, usedTitles: ['Payward wins conditional OCC approval for US national trust bank'],
  });
  assert.equal(out.length, 0);
});

test('sameStory needs real overlap, not one shared word', () => {
  assert.equal(sameStory('Bitcoin rebounds after quantum scare', 'Bitcoin miners report record fees'), false);
});

test('a feed that fails or hangs contributes nothing; the rest still work', async () => {
  const stories = ['Exchange restores withdrawals after outage', 'Stablecoin issuer publishes reserve report', 'Network upgrade ships after long delay', 'Wallet app patches signing bug'];
  const fakeFetch = async (url) => {
    if (url === FEEDS[0].url) throw new Error('network down');
    if (url === FEEDS[1].url) return { ok: false, status: 503, text: async () => '' };
    return { ok: true, status: 200, text: async () => rss(item(stories[FEEDS.findIndex((f) => f.url === url)], 'https://z.example/' + encodeURIComponent(url), 'Sun, 06 Dec 2026 17:00:00 +0000')) };
  };
  const out = await fetchHeadlines({ fetchImpl: fakeFetch, now: NOW });
  assert.equal(out.length, FEEDS.length - 2);
});

test('every feed failing yields an empty list, never a throw', async () => {
  const out = await fetchHeadlines({ fetchImpl: async () => { throw new Error('offline'); }, now: NOW });
  assert.deepEqual(out, []);
});
