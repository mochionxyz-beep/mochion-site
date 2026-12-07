import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFeed, selectHeadlines, sameStory, decode, fetchHeadlines, skipFromEnv, FEEDS, LIMITS } from './news.mjs';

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

const H = (title, hoursAgo, source = 'S', kind = 'crypto', extra = {}) => ({ title, link: 'https://x.example/' + encodeURIComponent(title), source, kind, rank: 0, published: NOW - hoursAgo * 3600_000, ...extra });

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

test('one entry per story, ranked by how many outlets cover it', () => {
  const out = selectHeadlines([
    H('Payward wins conditional approval for national trust bank', 0.5, 'Cointelegraph'),
    H('Ethereum Foundation says widely used cryptography is weak, urges Tornado users to withdraw', 1, 'The Block'),
    H('Tornado users told to calmly withdraw as Ethereum Foundation flags cryptography flaw', 2, 'Decrypt'),
    H('Ethereum Foundation urges Tornado withdrawals', 3, 'The Defiant'),
  ], { now: NOW });
  assert.equal(out.length, 2);
  assert.equal(out[0].coverage, 3);                 // the 3-outlet story beats the newer 1-outlet one
  assert.deepEqual(out[0].outlets.sort(), ['Decrypt', 'The Block', 'The Defiant']);
  assert.equal(out[1].coverage, 1);
});

test('a side story that drifted in via a shared name never speaks for the group', () => {
  const out = selectHeadlines([
    H('OpenAI, Anthropic face risk of AI model theft', 0.5, 'The Block'),   // shortest + newest, different story
    H('OpenAI, Anthropic say AI found cryptography weaknesses, no immediate threat', 1, 'Decrypt'),
    H('Anthropic and OpenAI say AI-found cryptography weaknesses pose no immediate threat', 2, 'Cointelegraph'),
    H('OpenAI and Anthropic report cryptography weaknesses found by AI', 3, 'CryptoSlate'),
  ], { now: NOW });
  assert.ok(/cryptography/i.test(out[0].title), out[0].title);
});

test('non-crypto sections of crypto outlets are dropped', () => {
  const h = { ...H('New open-weights coding model released', 1), link: 'https://thedefiant.io/frontier/ai/new-model' };
  assert.equal(selectHeadlines([h], { now: NOW }).length, 0);
});

test('equal coverage: the more recent story ranks first', () => {
  const out = selectHeadlines([H('Exchange restores withdrawals after outage', 5), H('Stablecoin issuer publishes reserve report', 1)], { now: NOW });
  assert.equal(out[0].title, 'Stablecoin issuer publishes reserve report');
});

test('the lead headline prefers fewer numbers', () => {
  const out = selectHeadlines([
    H('Trump Media sends $25M to cover margin call on bitcoin loan', 1, 'A'),
    H('Trump Media got margin call on bitcoin-backed loan', 2, 'B'),
  ], { now: NOW });
  assert.equal(out.length, 1);
  assert.equal(out[0].title, 'Trump Media got margin call on bitcoin-backed loan');
});

test('secret skip terms drop matching headlines; unset means no extra filter', () => {
  const skip = skipFromEnv({ NEWS_SKIP: 'acme ?exchange|widgetcoin' });
  const out = selectHeadlines([H('Acme Exchange halts trading', 1), H('WidgetCoin forks', 1), H('Stablecoin issuer publishes reserve report', 1)], { now: NOW, skip });
  assert.deepEqual(out.map((h) => h.title), ['Stablecoin issuer publishes reserve report']);
  assert.equal(skipFromEnv({}), null);
  assert.equal(skipFromEnv({ NEWS_SKIP: '(' }), null);   // a broken regex must not crash the drafter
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
  const crypto = FEEDS.filter((f) => f.kind === 'crypto');
  const stories = ['Exchange restores withdrawals after outage', 'Stablecoin issuer publishes reserve report', 'Network upgrade ships after long delay', 'Wallet app patches signing bug',
    'Regulator opens consultation on custody rules', 'Miner group tests quantum-safe transfers', 'Lending desk winds down retail program', 'Payments firm adds stablecoin settlement', 'Validator outage delays block production'];
  const fakeFetch = async (url) => {
    if (url === crypto[0].url) throw new Error('network down');
    if (url === crypto[1].url) return { ok: false, status: 503, text: async () => '' };
    const i = crypto.findIndex((f) => f.url === url);
    if (i < 0) return { ok: true, status: 200, text: async () => rss() };   // non-crypto feeds: empty today
    return { ok: true, status: 200, text: async () => rss(item(stories[i], 'https://z.example/' + i, 'Sun, 06 Dec 2026 17:00:00 +0000')) };
  };
  const out = await fetchHeadlines({ fetchImpl: fakeFetch, now: NOW, skip: null });
  assert.equal(out.length, Math.min(crypto.length - 2, LIMITS.crypto));
  assert.ok(!out.some((h) => [crypto[0].source, crypto[1].source].includes(h.source)));
});

test('every feed failing yields an empty list, never a throw', async () => {
  const out = await fetchHeadlines({ fetchImpl: async () => { throw new Error('offline'); }, now: NOW });
  assert.deepEqual(out, []);
});

test('Google Trends items carry the search, the news behind it, and search volume', () => {
  const xml = `<rss xmlns:ht="https://trends.google.com/trending/rss"><channel><item><title>stablecoin bill</title><ht:approx_traffic>50,000+</ht:approx_traffic><pubDate>Sun, 06 Dec 2026 12:00:00 -0800</pubDate>
    <ht:news_item><ht:news_item_title>Senate passes stablecoin bill</ht:news_item_title><ht:news_item_url>https://news.example/stablecoin?ref=x</ht:news_item_url></ht:news_item></item></channel></rss>`;
  const [t] = parseFeed(xml, 'Google Trends', 'trends');
  assert.equal(t.title, 'stablecoin bill: Senate passes stablecoin bill');
  assert.equal(t.link, 'https://news.example/stablecoin');
  assert.equal(t.searches, 50000);
});

test('crypto comes first; world news needs 2+ outlets; viral items follow with their own ranking', () => {
  const out = selectHeadlines([
    H('Exchange restores withdrawals after outage', 1, 'Decrypt'),
    H('Central bank holds interest rates steady again', 1, 'BBC', 'world'),
    H('Central bank keeps interest rates steady again', 2, 'CNBC', 'world'),
    H('Small local election result announced', 1, 'NYT World', 'world'),                 // 1 outlet: dropped
    H('big game: team wins title', 1, 'Google Trends', 'trends', { searches: 200000 }),
    H('tiny search: nothing much', 1, 'Google Trends', 'trends', { searches: 2000 }),      // too small: dropped
    H('Show HN: a ledger nobody can edit', 1, 'Hacker News', 'hn', { rank: 0 }),
  ], { now: NOW });
  assert.deepEqual(out.map((t) => t.kind), ['crypto', 'world', 'trends', 'hn']);
  assert.match(out[0].buzz, /^crypto · covered by 1 outlet$/);
  assert.match(out[1].buzz, /world news · covered by 2 outlets/);
  assert.match(out[2].buzz, /trending in US searches \(200,000\+\)/);
});

test('a crypto story the general press also covers counts as mainstream, and keeps a crypto headline', () => {
  const out = selectHeadlines([
    H('Ethereum Foundation urges Tornado users to withdraw funds', 1, 'Decrypt'),
    H('Ethereum Foundation urges users to withdraw funds from Tornado', 2, 'BBC', 'world'),
  ], { now: NOW });
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, 'crypto');
  assert.equal(out[0].source, 'Decrypt');
  assert.match(out[0].buzz, /covered by 2 outlets, incl\. 1 mainstream/);
});
