// What people are talking about today, for the daily drafter (draft-posts.mjs).
// Zero deps: public RSS feeds, parsed with a few regexes.
//
// Three kinds of topic, CRYPTO FIRST (owner direction 2026-12-06/07: crypto
// is the focus and more relevant is better, but a big world story or
// something viral online is fair game too):
//   - crypto: headlines from 9 crypto newsrooms, grouped into stories by
//     shared words and ranked by how many different outlets cover each.
//     A story six newsrooms wrote up today is what crypto is talking about.
//   - world: the same grouping over general outlets (BBC, NYT, CNBC). Only
//     stories at least 2 outlets carry (BBC's two feeds count as one outlet). A crypto story the general press
//     also picked up counts those outlets too (it went mainstream).
//   - viral: top US search trends (Google Trends, with search volume) and
//     the Hacker News front page.
// The drafter gets crypto stories first and is told to leave them only for a
// clearly bigger world/viral story with an HONEST link to crypto, markets,
// risk or trading psychology.
//
// Ground rules this file exists to keep:
//   - The headlines are the ONLY source of facts a draft may use. Telegram
//     shows the story + link so the owner can check it before approving.
//     The posted text never carries the link.
//   - Fail soft. A feed that's down, slow or malformed just contributes
//     nothing; if every feed fails, the drafter falls back to its general
//     rotation. News must never block the daily drafts.
//   - Read-only, unauthenticated GETs to well-known publishers. Nothing
//     about this project is sent anywhere (generic User-Agent, no params).

// More outlets = a better coverage signal. Price-analysis mills are left out
// on purpose: they'd make every price wiggle look like a trending story.
// (Reddit and The Guardian refuse unauthenticated feed reads — 403.)
export const FEEDS = [
  { source: 'CoinDesk', kind: 'crypto', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/' },
  { source: 'Cointelegraph', kind: 'crypto', url: 'https://cointelegraph.com/rss' },
  { source: 'Decrypt', kind: 'crypto', url: 'https://decrypt.co/feed' },
  { source: 'The Block', kind: 'crypto', url: 'https://www.theblock.co/rss.xml' },
  { source: 'CryptoSlate', kind: 'crypto', url: 'https://cryptoslate.com/feed/' },
  { source: 'Bitcoin.com News', kind: 'crypto', url: 'https://news.bitcoin.com/feed/' },
  { source: 'Bitcoin Magazine', kind: 'crypto', url: 'https://bitcoinmagazine.com/feed' },
  { source: 'The Defiant', kind: 'crypto', url: 'https://thedefiant.io/api/feed' },
  { source: 'Cryptonews', kind: 'crypto', url: 'https://cryptonews.com/news/feed/' },
  { source: 'BBC', kind: 'world', url: 'https://feeds.bbci.co.uk/news/world/rss.xml' },
  { source: 'BBC', kind: 'world', url: 'https://feeds.bbci.co.uk/news/business/rss.xml' },
  { source: 'NYT World', kind: 'world', url: 'https://rss.nytimes.com/services/xml/rss/nyt/World.xml' },
  { source: 'CNBC', kind: 'world', url: 'https://www.cnbc.com/id/100003114/device/rss/rss.html' },
  { source: 'Google Trends', kind: 'trends', url: 'https://trends.google.com/trending/rss?geo=US' },
  { source: 'Hacker News', kind: 'hn', url: 'https://hnrss.org/frontpage' },
];

const UA = 'Mozilla/5.0 (compatible; feed-reader)';
const MAX_AGE_H = 36;
export const LIMITS = { crypto: 5, world: 2, trends: 2, hn: 2 };
const MIN_TREND_SEARCHES = 10_000;

// Topics that are useless or risky as a hook: roundups, price calls,
// sponsored posts, and legal stories about people (not ours to comment on).
const SKIP = [
  /what happened in crypto today/i, /\bdaily\b.*\b(recap|roundup|brief)/i, /\bweekly\b.*\b(recap|roundup)/i,
  /price (prediction|analysis|forecast)/i, /\bpredicts?\b/i, /\bsponsored\b/i, /\bpress release\b/i,
  /\b(arrested|indicted|sentenced|charged|convicted|sues|sued|lawsuit|murder|killed|dies|died|death)\b/i,
];
// sections of crypto outlets that cover other things (AI, tech) — not crypto news
const OFF_TOPIC_LINK = [/thedefiant\.io\/frontier\//i];

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export function decode(s) {
  return String(s)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m)
    .replace(/\s+/g, ' ')
    .trim();
}

function tag(item, name) {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(item);
  return m ? decode(m[1]) : '';
}

/**
 * Parses one RSS document into [{title, link, source, kind, published, rank}].
 * Google Trends items become "<search>: <the news headline behind it>", with
 * the search volume in `searches` and the headline's own link.
 */
export function parseFeed(xml, source, kind = 'crypto') {
  const items = String(xml).match(/<item[\s>][\s\S]*?<\/item>/gi) || [];
  return items.map((it, rank) => {
    const published = Date.parse(tag(it, 'pubDate'));
    const base = { source, kind, rank, published: Number.isFinite(published) ? published : null };
    if (kind === 'trends') {
      const query = tag(it, 'title');
      const headline = tag(it, 'ht:news_item_title');
      const searches = Number(tag(it, 'ht:approx_traffic').replace(/[^0-9]/g, '')) || 0;
      return { ...base, title: headline ? `${query}: ${headline}` : query, link: tag(it, 'ht:news_item_url').split('?')[0], searches };
    }
    return { ...base, title: tag(it, 'title'), link: tag(it, 'link').split('?')[0] };
  }).filter((h) => h.title && /^https:\/\//.test(h.link));
}

// words that say nothing about WHICH story it is
const STOP = new Set(('the and but for with from into over after amid says said say will could would may might this that these those its are was were been has have had not new more than about before just what why how who when here there their they them '
  + 'crypto cryptocurrency market markets price prices news report reports week today daily update first last top ahead').split(' '));
export function words(t) {
  return [...new Set(String(t).toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/)
    .filter((w) => w.length > 2 && !STOP.has(w))
    .map((w) => w.replace(/ies$/, 'y').replace(/([^s])s$/, '$1')))];
}
/** 0 = different stories; otherwise the share of the shorter title's words both have. */
export function storyMatch(a, b) {
  const A = new Set(words(a)), B = new Set(words(b));
  if (!A.size || !B.size) return 0;
  let shared = 0;
  for (const w of A) if (B.has(w)) shared++;
  const r = shared / Math.min(A.size, B.size);
  return shared >= 2 && r >= 0.4 ? r : 0;
}
/** Same story, different newsroom: at least 2 meaningful words shared, covering 40% of the shorter title. */
export const sameStory = (a, b) => storyMatch(a, b) > 0;

/** Groups headlines into stories (newest first in, each joins the story it matches best). */
export function clusterStories(headlines) {
  const stories = [];
  for (const h of [...headlines].sort((a, b) => b.published - a.published)) {
    // the story it matches BEST, not the first one it loosely matches — two
    // different stories about the same companies must not swallow each other
    let home = null, best = 0;
    for (const st of stories) {
      const m = Math.max(...st.items.map((x) => storyMatch(x.title, h.title)));
      if (m > best) { best = m; home = st; }
    }
    if (home) home.items.push(h); else stories.push({ items: [h] });
  }
  return stories.map((st) => {
    const outlets = [...new Set(st.items.map((h) => h.source))];
    const isCrypto = st.items.some((h) => h.kind === 'crypto');
    // lead with a crypto outlet's headline when there is one; within that, the
    // most TYPICAL headline (shares the most words with the rest, so a side
    // story that drifted in can't speak for the group), then fewest numbers,
    // then shortest — the plainest wording of it
    const pool = isCrypto ? st.items.filter((h) => h.kind === 'crypto') : st.items;
    const digits = (t) => (t.match(/\d/g) || []).length;
    const W = new Map(st.items.map((h) => [h, new Set(words(h.title))]));
    const central = (h) => st.items.reduce((n, o) => n + (o === h ? 0 : [...W.get(h)].filter((w) => W.get(o).has(w)).length), 0);
    const lead = [...pool].sort((a, b) => central(b) - central(a) || digits(a.title) - digits(b.title) || a.title.length - b.title.length)[0];
    const mainstream = isCrypto ? new Set(st.items.filter((h) => h.kind === 'world').map((h) => h.source)).size : 0;
    return {
      ...lead, kind: isCrypto ? 'crypto' : 'world', outlets, coverage: outlets.length, mainstream,
      latest: Math.max(...st.items.map((h) => h.published)), all: st.items.map((h) => h.title),
    };
  });
}

/** One plain line saying why this topic is "big" today — shown to the model and in Telegram. */
export function buzz(t) {
  if (t.kind === 'crypto') return `crypto · covered by ${t.coverage} outlet${t.coverage === 1 ? '' : 's'}${t.mainstream ? `, incl. ${t.mainstream} mainstream` : ''}`;
  if (t.kind === 'world') return `world news · covered by ${t.coverage} outlets`;
  if (t.kind === 'trends') return `viral · trending in US searches (${t.searches.toLocaleString('en')}+)`;
  return 'viral · on the Hacker News front page';
}

/**
 * Today's topics, crypto first: fresh items minus roundups / price calls /
 * legal stories / skip terms / anything an earlier draft already covered.
 * Crypto + world headlines are grouped into stories and ranked by outlet
 * coverage (then recency); world stories need 2+ outlets; viral items keep
 * their own ranking (search volume, front-page position).
 * @param {Array} all parsed items from every feed
 * @param {{now?: number, usedTitles?: string[], skip?: RegExp|null}} opts
 */
export function selectHeadlines(all, { now = Date.now(), usedTitles = [], skip = null } = {}) {
  const ok = all
    .filter((h) => !OFF_TOPIC_LINK.some((re) => re.test(h.link)))
    .filter((h) => h.published && now - h.published <= MAX_AGE_H * 3600_000 && h.published <= now + 3600_000)
    .filter((h) => !SKIP.some((re) => re.test(h.title)))
    .filter((h) => !(skip && skip.test(h.title)))
    .filter((h) => !usedTitles.some((u) => sameStory(u, h.title)));
  const byRank = (a, b) => b.coverage - a.coverage || b.latest - a.latest;
  const stories = clusterStories(ok.filter((h) => h.kind === 'crypto' || h.kind === 'world'));
  const crypto = stories.filter((s) => s.kind === 'crypto').sort(byRank).slice(0, LIMITS.crypto);
  const world = stories.filter((s) => s.kind === 'world' && s.coverage >= 2).sort(byRank).slice(0, LIMITS.world);
  const trends = ok.filter((h) => h.kind === 'trends' && h.searches >= MIN_TREND_SEARCHES)
    .sort((a, b) => b.searches - a.searches).slice(0, LIMITS.trends);
  const hn = ok.filter((h) => h.kind === 'hn').sort((a, b) => a.rank - b.rank).slice(0, LIMITS.hn);
  return [...crypto, ...world, ...trends, ...hn].map((t) => ({ ...t, buzz: buzz(t), all: t.all || [t.title] }));
}

// Terms the drafts must never touch, from secrets (NEWS_SKIP, plus the
// identity denylist) — a list like this committed to a public repo would be
// an index of exactly what it hides. Regex alternation, case-insensitive.
export function skipFromEnv(env = process.env) {
  const parts = [env.NEWS_SKIP, env.IDENTITY_DENYLIST].map((x) => (x || '').trim()).filter(Boolean);
  if (!parts.length) return null;
  try { return new RegExp(parts.map((p) => `(?:${p})`).join('|'), 'i'); } catch { return null; }
}

/** Fetches every feed (10s each, in parallel); a failed feed contributes nothing. */
export async function fetchHeadlines({ usedTitles = [], fetchImpl = fetch, now = Date.now(), skip = skipFromEnv() } = {}) {
  const results = await Promise.all(FEEDS.map(async (f) => {
    try {
      const res = await fetchImpl(f.url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return parseFeed(await res.text(), f.source, f.kind);
    } catch (e) {
      console.error(`news: ${f.source} skipped (${e.message})`);
      return [];
    }
  }));
  return selectHeadlines(results.flat(), { now, usedTitles, skip });
}
