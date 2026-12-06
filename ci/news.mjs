// Fresh crypto headlines for the daily drafter's "news" slot (draft-posts.mjs).
// Zero deps: public RSS feeds, parsed with a few regexes.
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

export const FEEDS = [
  { source: 'CoinDesk', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/' },
  { source: 'Cointelegraph', url: 'https://cointelegraph.com/rss' },
  { source: 'Decrypt', url: 'https://decrypt.co/feed' },
  { source: 'The Block', url: 'https://www.theblock.co/rss.xml' },
];

const UA = 'Mozilla/5.0 (compatible; feed-reader)';
const MAX_AGE_H = 36;
const MAX_HEADLINES = 10;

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

const norm = (t) => t.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w.length > 3);
/** Rough "same story" test — two outlets covering one event in different words. */
export function sameStory(a, b) {
  const A = new Set(norm(a)), B = new Set(norm(b));
  if (!A.size || !B.size) return false;
  let shared = 0;
  for (const w of A) if (B.has(w)) shared++;
  return shared / Math.min(A.size, B.size) >= 0.5;
}

/**
 * Picks the day's usable headlines: fresh, not a roundup/price call/legal
 * story, one per story, and not a story an earlier draft already covered.
 * @param {Array} all parsed headlines from every feed
 * @param {{now?: number, usedTitles?: string[]}} opts
 */
export function selectHeadlines(all, { now = Date.now(), usedTitles = [] } = {}) {
  const fresh = all
    .filter((h) => h.published && now - h.published <= MAX_AGE_H * 3600_000 && h.published <= now + 3600_000)
    .filter((h) => !SKIP.some((re) => re.test(h.title)))
    .filter((h) => !usedTitles.some((u) => sameStory(u, h.title)))
    .sort((a, b) => b.published - a.published);
  const picked = [];
  for (const h of fresh) {
    if (picked.some((p) => sameStory(p.title, h.title))) continue;
    picked.push(h);
    if (picked.length >= MAX_HEADLINES) break;
  }
  return picked;
}

/** Fetches every feed (10s each, in parallel); a failed feed contributes nothing. */
export async function fetchHeadlines({ usedTitles = [], fetchImpl = fetch, now = Date.now() } = {}) {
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
  return selectHeadlines(results.flat(), { now, usedTitles });
}
