// Variety for the daily drafter (draft-posts.mjs). Zero deps, zero network.
//
// Why this exists: by late November the Telegram drafts had collapsed onto a
// handful of lines. "revenge trading is just paying twice for the same
// mistake" came back word for word ~13 times in 6 weeks, and nearly every
// open question was "how do you decide a strategy is broken vs a bad regime?".
// Three causes, three fixes, all here:
//   1. Each pillar's prompt named the same few example topics, so the model
//      always grabbed the most obvious one. → TOPICS: each pillar gets a
//      concrete topic per day, least-recently-used first.
//   2. The only "don't repeat" memory was tweets actually POSTED. Most days
//      the owner skips, so unposted drafts were never remembered and came
//      straight back. → a rolling history of every DRAFT (loadHistory /
//      saveHistory), carried between runs by the Actions cache, never git:
//      unapproved drafts must not become permanent public history.
//   3. Nothing compared a new draft with old ones. → tooSimilar() rejects
//      near-duplicates and reused openings so draftOne() retries.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// Plain-language topics per pillar. The model gets exactly ONE per day.
export const TOPICS = {
  'risk-wisdom': [
    'position sizing', 'cutting a loss early', 'protecting capital over chasing gains',
    'deciding your exit before you enter', 'leverage makes every mistake bigger',
    'many bets that are secretly one bet', 'keeping some cash on the side',
    'a daily loss limit', 'planning for the worst case, not the average one',
    'never trading money you need for rent',
  ],
  psychology: [
    'FOMO (fear of missing out)', 'revenge trading', 'sunk-cost thinking',
    'overconfidence after a win', 'holding losers and selling winners too early',
    'only looking for news that agrees with you', 'trusting the last few trades too much',
    'trading out of boredom', 'anchoring to your entry price', 'checking prices too often',
    'needing to be right instead of needing to be careful', 'tilt after a losing streak',
  ],
  'algo-concepts': [
    'overfitting', 'look-ahead bias', 'survivorship bias', 'fees and slippage',
    'paper trading vs live trading', 'testing on data the strategy has never seen',
    'too many knobs to tune', 'markets changing their mood (regimes)',
    'trying ideas until one looks good by luck', 'a kill switch that stops a broken strategy',
    'too few trades to trust a result', 'a backtest that ignores how long orders take to fill',
  ],
  'market-wisdom': [
    'time in the market', 'compounding', 'diversification', 'discipline over strategy',
    'patience', 'costs quietly eating returns', 'sitting out is a valid choice',
    'boring approaches tend to last', 'you do not need to trade every day',
    'markets can stay strange longer than you expect',
  ],
  'open-question': [
    'how they decide a strategy is broken vs just in a rough patch',
    'an indicator they relied on early and later dropped', 'how they decide position size',
    'whether and how they keep a trading journal', 'what they automate vs still do by hand',
    'how they handle a losing streak emotionally', 'the most useful lesson a mistake taught them',
    'how they test an idea before real money touches it', 'what got them into trading or building',
    'a rule they still struggle not to break', 'how much time they spend researching vs trading',
    'a piece of trading advice they think is overrated',
  ],
  'build-in-public': [
    'owning a mistake in public', 'writing everything down as it happens',
    'benching a strategy that stops working', 'a record that cannot be quietly edited',
    'showing the red days as plainly as the green ones', 'boring automation is the goal',
    'watching the system instead of trusting it',
  ],
};

// Lines that were already drafted to death before history existed (seeded
// from the Oct–Dec 2026 run logs), so the similarity check has teeth from
// the very first run, before the cache has built up.
export const WORN_OUT = [
  'revenge trading is just paying twice for the same mistake.',
  'revenge trading is just paying a fine to prove you were right.',
  'how do you decide when a strategy is broken vs just going through a bad regime?',
  'how do you decide when a strategy is broken vs just going through normal drawdown?',
  'overfitting is just memorizing the past instead of learning how markets move.',
  'time in the market beats timing the market.',
  'position size is your real stop loss.',
  'backtesting tells you what worked. paper trading tells you if you can actually execute it.',
  'position sizing protects you when you are wrong. strategy just helps when you are right.',
];

const HISTORY_DAYS = 120;

const STOP = new Set(('a an the is are was were be been it its it\'s this that these those to of in on at for with by from ' +
  'and or but so if then than as just your you you\'re i we our they their them what how when do does did not no ' +
  'can will would should could only every all most more less much very really about into out up down one').split(' '));

export function words(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9'\s]/g, ' ').split(/\s+/).filter(Boolean);
}

function contentWords(text) {
  return new Set(words(text).filter((w) => !STOP.has(w)));
}

/** Jaccard overlap of content words, 0..1. */
export function similarity(a, b) {
  const A = contentWords(a), B = contentWords(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter);
}

/** First 4 words, lowercased — catches the "<topic> is just ..." template recurring. */
export function opening(text) {
  return words(text).slice(0, 4).join(' ');
}

/**
 * @param pastTexts everything to compare wording against (the full history)
 * @param openingTexts the RECENT subset to compare openings against — a
 *   generic opening like "how do you decide" is fine every few weeks, just
 *   not every few days. Defaults to pastTexts.
 * @returns {null | string} null if fresh, else the reason it's a repeat.
 */
export function tooSimilar(text, pastTexts, { openingTexts = pastTexts, threshold = 0.5 } = {}) {
  for (const p of pastTexts) {
    if (!p) continue;
    const s = similarity(text, p);
    if (s >= threshold) return `too close (${s.toFixed(2)}) to "${p}"`;
  }
  const open = opening(text);
  if (open.split(' ').length === 4) {
    for (const p of openingTexts) if (p && open === opening(p)) return `reuses the opening "${open}" from "${p}"`;
  }
  return null;
}

/**
 * Least-recently-used topic for this pillar. Never-used topics first; ties
 * broken by `day` so an empty history still rotates day to day.
 */
export function pickTopic(pillarId, day, history = []) {
  const list = TOPICS[pillarId];
  if (!list?.length) return null;
  const lastUsed = new Map();
  for (const h of history) {
    if (h.pillar !== pillarId || !h.topic) continue;
    if (!lastUsed.has(h.topic) || h.date > lastUsed.get(h.topic)) lastUsed.set(h.topic, h.date);
  }
  const n = list.length;
  const start = ((day % n) + n) % n;
  const order = list.map((_, i) => list[(start + i) % n]);
  let best = order[0], bestKey = lastUsed.get(order[0]) ?? '';
  for (const t of order) {
    const k = lastUsed.get(t) ?? '';
    if (k < bestKey) { best = t; bestKey = k; }
  }
  return best;
}

export function loadHistory(path) {
  try {
    const h = JSON.parse(readFileSync(path, 'utf8'));
    return Array.isArray(h?.drafts) ? h.drafts : [];
  } catch { return []; }
}

export function saveHistory(path, drafts, today = new Date().toISOString().slice(0, 10)) {
  const cutoff = new Date(Date.parse(today) - HISTORY_DAYS * 86_400_000).toISOString().slice(0, 10);
  const kept = drafts.filter((d) => d.date >= cutoff);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ version: 1, drafts: kept }, null, 2));
  return kept.length;
}
