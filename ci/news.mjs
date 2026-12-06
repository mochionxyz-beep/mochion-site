// Trending crypto stories for the daily drafter's "news" slot (draft-posts.mjs).
// Zero deps: public RSS feeds, parsed with a few regexes.
//
// "Trending" = how many different outlets are covering the same story right
// now. Headlines from every feed are grouped into stories by shared words,
// and stories are ranked by distinct outlets (then recency). A story six
// newsrooms wrote up today is what people are talking about; a one-outlet
// item is not. Owner request 2026-12-06.
//
// Ground rules this file exists to keep:
//   - The headline list is the ONLY source of facts a news draft may use.
//     The drafter is told to say nothing the headline doesn't, and the
//     Telegram message shows the headline + link so the owner can check
//     the story before approving. The posted text never carries the link.
//   - Fail soft. A feed that's down, slow or malformed just contributes
//     nothing; if every feed fails, the news slot falls back to a normal
//     pillar for the day. News must never block the daily drafts.
//   - Read-only, unauthenticated GETs to well-known publishers. Nothing
//     about this project is sent anywhere (generic User-Agent, no params).

// More outlets = a better coverage signal. Price-analysis mills are left out
// on purpose: they'd make every price wiggle look like a trending story.
export const FEEDS = [
  { source: 'CoinDesk', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/' },
  { source: 'Cointelegraph', url: 'https://cointelegraph.com/rss' },
  { source: 'Decrypt', url: 'https://decrypt.co/feed' },
  { source: 'The Block', url: 'https://www.theblock.co/rss.xml' },
  { source: 'CryptoSlate', url: 'https://cryptoslate.com/feed/' },
  { source: 'Bitcoin.com News', url: 'https://news.bitcoin.com/feed/' },
  { source: 'Bitcoin Magazine', url: 'https://bitcoinmagazine.com/feed' },
  { source: 'The Defiant', url: 'https://thedefiant.io/api/feed' },
  { source: 'Cryptonews', url: 'https://cryptonews.com/news/feed/' },
];

const UA = 'Mozilla/5.0 (compatible; feed-reader)';
const MAX_AGE_H = 36;
const MAX_STORIES = 6;

// Headlines that are useless or risky as a hook for a one-line lesson:
// daily roundups, price calls, sponsored posts, and stories that are
// mainly about one named person's legal trouble (not ours to comment on).
const SKIP = [
  /what happened in crypto today/i, /\bdaily\b.*\b(recap|roundup|brief)/i, /\bweekly\b.*\b(recap|roundup)/i,
  /price (prediction|analysis|forecast)/i, /\bpredicts?\b/i, /\bsponsored\b/i, /\bpress release\b/i,
  /\b(arrested|indicted|sentenced|charged|convicted|sues|sued|lawsuit)\b/i,
];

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

/** Parses one RSS document into [{title, link, source, published}] (newest-first order not assumed). */
export function parseFeed(xml, source) {
  const items = String(xml).match(/<item[\s>][\s\S]*?<\/item>/gi) || [];
  return items.map((it) => {
    const link = tag(it, 'link').split('?')[0];
    const published = Date.parse(tag(it, 'pubDate'));
    return { title: tag(it, 'title'), link, source, published: Number.isFinite(published) ? published : null };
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

/** Groups headlines into stories (newest first in, single-link). */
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
    // the headline shown for the story: the most TYPICAL one (shares the
    // most words with the rest), so a side story that drifted in through a
    // shared company name can't speak for the group; then fewest numbers,
    // then shortest — the plainest wording of it
    const digits = (t) => (t.match(/\d/g) || []).length;
    const W = new Map(st.items.map((h) => [h, new Set(words(h.title))]));
    const central = (h) => st.items.reduce((n, o) => n + (o === h ? 0 : [...W.get(h)].filter((w) => W.get(o).has(w)).length), 0);
    const lead = [...st.items].sort((a, b) => central(b) - central(a) || digits(a.title) - digits(b.title) || a.title.length - b.title.length)[0];
    return { ...lead, outlets, coverage: outlets.length, latest: Math.max(...st.items.map((h) => h.published)), all: st.items.map((h) => h.title) };
  });
}

/**
 * Picks the day's trending stories: fresh headlines, minus roundups / price
 * calls / legal stories about people / owner-supplied skip terms / stories an
 * earlier draft already covered; grouped into stories; ranked by how many
 * outlets cover each (then recency).
 * @param {Array} all parsed headlines from every feed
 * @param {{now?: number, usedTitles?: string[], skip?: RegExp|null}} opts
 */
// sections of crypto outlets that cover other things (AI, tech) — not crypto news
const OFF_TOPIC_LINK = [/thedefiant\.io\/frontier\//i];

export function selectHeadlines(all, { now = Date.now(), usedTitles = [], skip = null } = {}) {
  const fresh = all
    .filter((h) => !OFF_TOPIC_LINK.some((re) => re.test(h.link)))
    .filter((h) => h.published && now - h.published <= MAX_AGE_H * 3600_000 && h.published <= now + 3600_000)
    .filter((h) => !SKIP.some((re) => re.test(h.title)))
    .filter((h) => !(skip && skip.test(h.title)))
    .filter((h) => !usedTitles.some((u) => sameStory(u, h.title)));
  return clusterStories(fresh)
    .sort((a, b) => b.coverage - a.coverage || b.latest - a.latest)
    .slice(0, MAX_STORIES);
}

// Terms the news slot must never touch, from secrets (NEWS_SKIP, plus the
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
      return parseFeed(await res.text(), f.source);
    } catch (e) {
      console.error(`news: ${f.source} skipped (${e.message})`);
      return [];
    }
  }));
  return selectHeadlines(results.flat(), { now, usedTitles, skip });
}
