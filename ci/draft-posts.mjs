#!/usr/bin/env node
// Daily content drafter — the first step of the "draft → human approves →
// posts" pipeline. Picks 3 pillars, drafts one Gemini candidate per pillar,
// drops anything guard.mjs rejects (regenerating once), then sends whatever
// survives to Telegram numbered for a reply, and writes them to
// ci/.draft-output/candidates.json for approve-post.mjs to pick up via a
// same-day GitHub Actions artifact (see .github/workflows/content-*.yml —
// this script has no opinion on HOW the artifact travels).
//
// MOSTLY general, standalone trading/investing/algo-trading knowledge — no
// Mochion framing, no "the machine", stands on its own. Real user feedback
// after the first live drafts: the Cast-narrative pillars ("the Referee
// does X") read as in-universe flavor text, not knowledge worth following
// an account for, and one pillar should ask a genuine open question so
// people have something to reply to, not just read. GENERAL_PILLARS below
// is that; MOCHION_PILLAR is the earlier build-in-public pillar, dialed
// back to roughly one day in four (see todaysPillars) rather than a third
// of every day's slate.
//
// Inputs are DELIBERATELY narrow: day count + this-week's green/red/flat
// SHAPE (not magnitudes), the latest build-log title, one devlog note if
// present — and ONLY for the Mochion pillar; general pillars get none of
// this, on purpose, so they read as knowledge, not as a status update.
// Nothing from data/public.json's actual percentages/sharpe/etc. ever
// reaches the model — see ci/guard.test.mjs's header for why that matters
// (the gate is a backstop, not a license, per the same philosophy
// ops/week-notes.template.md already states for the box's leak gate).
//
// Exit codes the workflow branches on (same convention as draft-dispatch.mjs):
// 0 + candidates.json present = drafted; 3 = deliberately no draft (quiet
// day or no_data); anything else = a real failure. The workflow ALSO checks
// the file actually exists before uploading it as an artifact, rather than
// trusting the exit code alone — belt and suspenders (see content-draft.yml).
//
// DRY_RUN=true exits 0 WITHOUT writing candidates.json (that file-existence
// check is exactly what keeps a dry run from being uploaded as if it were
// real) but still calls Gemini and still notifies Telegram — that's your own
// control room, not going live. The actual "going live" action lives
// entirely in approve-post.mjs.

import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { creds, whoAmI, myRecentTweets, isReply, weekTally } from './x-lib.mjs';
import { readJson, readText } from './file-utils.mjs';
import { generate } from './gemini.mjs';
import { check, identityConfigured } from './guard.mjs';
import { CAST, CATCHPHRASES, VOICE_RULES, FEW_SHOT, BANNED_CTAS } from './voice.mjs';
import { parseLogEntries, sortEntriesDesc } from './log-entries.mjs';
import { notify } from './notify.mjs';
import { pickTopic, tooSimilar, loadHistory, saveHistory, WORN_OUT } from './draft-variety.mjs';
import { fetchHeadlines } from './news.mjs';

const DRY = (process.env.DRY_RUN || 'false').toLowerCase() === 'true';

// general, standalone knowledge — no Mochion framing, must read as useful on
// its own to anyone in trading/investing, not just people who follow this account
const GENERAL_PILLARS = [
// (the concrete topic for each pillar comes from TOPICS in draft-variety.mjs,
// least-recently-used first — naming example topics here made the model pick
// the same obvious one every time; see that file's header)
  { id: 'risk-wisdom', mochion: false, task: 'ONE plain sentence of risk-management wisdom about TODAY\'S TOPIC that applies to any trader. Say only that one thing, in one breath. Do not stack a second point onto it.' },
  { id: 'psychology', mochion: false, task: 'ONE plain sentence about the trading-psychology pitfall in TODAY\'S TOPIC. Name the pitfall, or the fix — not a full explanation of both. One breath.' },
  { id: 'algo-concepts', mochion: false, task: "ONE plain sentence explaining the systematic-trading idea in TODAY'S TOPIC simply enough a beginner gets it instantly." },
  { id: 'market-wisdom', mochion: false, task: "ONE plain sentence of timeless investing wisdom about TODAY'S TOPIC. Say it plainly, stop." },
  { id: 'open-question', mochion: false, task: "ONE short, genuine, open-ended question asking other traders/builders about TODAY'S TOPIC — something you're actually curious how they handle. Must read as sincere curiosity, not a rhetorical hook. The question ONLY — no setup sentence, no self-answer." },
];

// the earlier, Mochion-specific pillar — kept, but now the occasional
// exception (see todaysPillars), not the default.
const MOCHION_PILLAR = { id: 'build-in-public', mochion: true, task: "ONE plain sentence about TODAY'S TOPIC, as part of the discipline of monitoring an automated system and owning mistakes honestly. A principle, not a report — do not invent a specific bug, outage, or incident. If today's grounding below gives you a real recent note or build-log title, you may reference THAT specifically and briefly; otherwise stay general and short." };

// Owner direction 2026-12-06/07: on days with news, the WHOLE slate revolves
// around the day's trending crypto story (ranked by how many outlets cover
// it, ci/news.mjs). Not news reporting: an expert take from a crypto
// researcher who runs systematic strategies, an open question to start a
// discussion, and the trading-psychology angle of the same story — built to
// get replies. The take picks the story (it may skip #1 if it breaks a news
// rule); the other two then get that same story. Headlines are the only
// source of facts; Telegram shows the story + link once, for checking
// before approving. The post never carries the link. No headlines (feeds
// down) = the general rotation below, as before.
// Owner direction 2026-12-07: short and interesting, NOT boring/technical —
// drive emotion, emoji welcome, exaggeration welcome. Exaggeration is about
// TONE ("everyone's panicking"), never about FACTS: nothing invented, no
// numbers, no price calls, no advice — the rules further down still hold.
// Owner direction 2026-12-08: MEME-short. The model is "AI might crack bitcoin"
// → "is bitcoin doomed now?🤔": a reaction, not a summary. Fun and shareable,
// not informative, never long. It may lean on readers having seen the news.
const NEWS_MAX = 90;   // enforced in code below, not just asked for
const NEWS_VOICE = [
  'sound like the big crypto-twitter personalities, not a newsroom: lowercase, casual, a bit unhinged, confident. slang is fine when it fits (rn, ngl, bc, lfg, gm, "taking Ls", "no? ok") — never forced, never all of it at once',
  'a MEME, not a summary: the kind of line people screenshot, quote, or reply "lmao" to. NOT informative, NOT an explanation, NOT a recap of the news',
  'tiny: a few words, one line (two short lines max when the format says so). if it reads like a sentence from an article, it is wrong',
  'it may assume people already saw the news — react to it, don\'t report it',
  'the strongest jokes put a serious topic next to something absurdly unserious (a gym bro, a barber, a group chat, a grandma) — or flip the crowd\'s panic with calm, smug irony',
  'exaggerate the FEELING freely ("the whole timeline", "everyone", "again") — never exaggerate or invent the FACTS',
  'emoji: often none at all; when used, it is the reaction — doubled for drama (😭😭), deadpan (😐), or first as the alarm (🚨). never a decoration tacked on every line',
  'plain words a 15-year-old gets instantly — zero jargon',
  'never pitches anything, never asks anyone to buy, sell, or follow; never preachy, never a lesson; never "bullish", "moon", or where a price goes',
  'no day-of-week, date, or time-of-day references ("happy friday", "this morning")',
  'vary it: do not reuse the same emoji, opener, or shape from the drafts already written',
];

// Owner, 2026-12-08: "not creative enough, emoji always at the end". Each
// draft gets a DIFFERENT meme format (picked at random, never twice in one
// slate), and the format says where the emoji goes. Examples are on
// unrelated topics on purpose: the model copies on-topic examples verbatim.
// Patterns generalized from reading big crypto-twitter hype accounts
// (2026-12-08, owner request): news-hype pages (JUST IN / 🚨 / ALL-CAPS
// one-sentence headline + reaction emoji) and personality accounts (absurd
// juxtapositions, "imagine…", "so is anyone else…", stacked one-word lines,
// smug calm vs the panic, deadpan two-liners). Their top posts were the
// absurd juxtapositions, not the news. Examples here are OUR OWN lines on
// unrelated topics: the model copies on-topic examples verbatim.
// THE PERSONA (owner, 2026-12-08: "review more accounts, build a personality
// that generates these patterns"). Built from ~20 crypto-twitter accounts —
// news-hype desks, trader-comedians, prophets, confessors. What they share
// and this character keeps: lowercase group-chat voice, the timeline as the
// main character, smug calm vs the crowd's panic, absurd juxtapositions,
// self-roasts. What it drops on purpose: price targets, "buy the dip",
// shilling, profanity, dunking on named people — and the real-name drama.
// The running gag is true of this account: it runs systematic strategies,
// so "the bot" never reads headlines. It may NEVER claim what the bot did.
const NEWS_PERSONA = `WHO IS POSTING — stay in this character:
a crypto lifer who has lived through every cycle, every "it's over", every "we're so back". they handed the actual trading to a boring rules-based bot years ago, so now they have nothing to do but watch the timeline lose its mind, and they find it hilarious. unbothered, smug-calm, a little unhinged, quick, self-aware enough to roast themselves too.
- worldview: every panic is a rerun with new actors. headlines are read by a thousand people and understood by nine. patience is the only real edge, but saying that out loud is cringe, so they joke instead.
- favourite targets: instant experts, doom posters, the group chat, the timeline's collective memory loss, their own past self. never punches down at people who lost money; never names or dunks on a real person.
- running gag (use rarely, at most one draft a day): "the bot" — it doesn't read the news, doesn't have feelings, slept through it, doesn't have an X account. NEVER claim what the bot traded, bought, sold, earned, or avoided.
- talks like: "the timeline", "the group chat", "again", "ngl", "rn", "lmao", "cooked", "imagine", "no? ok", "not me…", mock-formal ("which sophisticated market participant…"), a dramatic pause ("there is only… *checks notes*…"), an occasional ALL CAPS shout.
- never: price targets, "bullish"/"moon"/"buy the dip", shilling anything, swearing, threads, hashtags, explaining.
`;

const STATEMENT_FORMATS = [
  'absurd juxtaposition: an unserious voice weighing in on the serious topic. e.g. "my barber\'s silence on the stablecoin situation is deafening"',
  'absurd juxtaposition, "me reading" frame. e.g. "me reading my gym bro\'s deep dive on exchange custody"',
  '"imagine…" jab at the crowd, doubled emoji. e.g. "imagine getting shaken out by the exact same headline twice 😭😭"',
  'stacked shout: two to four words, each ALONE on its own line, ALL CAPS, no emoji; read top to bottom they must make an obvious mini-sentence about the story, and claim no cause. e.g. "WITHDRAWALS\n\nPAUSED\n\nAGAIN"',
  'parody alarm about the CROWD (never a fake fact): 🚨 then a mock headline about how people are reacting. e.g. "🚨 entire timeline completes overnight crash course in stablecoin law"',
  'smug calm flip: everyone panics, you shrug. e.g. "ironically the group chat has never been this alive"',
  'fake-confident deadpan with a slang kicker. e.g. "doom posters keep taking Ls"',
  'casual statement ending in "no? ok". e.g. "so we\'re all custody experts now, no? ok"',
  'two-line deadpan wisdom about the reaction, no emoji. e.g. "reading the headline is easy\nreading past the headline is the real skill"',
  'the "nobody: / X:" meme, two lines. e.g. "nobody:\nthe group chat at the first red candle: 🧯🧯"',
  'a two-line dialogue where the emoji IS the reply. e.g. "exchange: funds are safu\neveryone: 🏃"',
  'then-vs-now two-liner. e.g. "last cycle the panic was an exchange\nthis cycle the panic is a math paper"',
  'a three-line cascade, each line one beat, no emoji. e.g. "first the headline\nthen the panic\nthen everyone has a phd"',
  'mock-formal question-shaped statement. e.g. "which sophisticated market participant decided to panic in all caps"',
  'dramatic pause with *stage direction*. e.g. "there is no fud. there is no hopium. there is only… *checks notes*… the group chat"',
  'self-roast confession. e.g. "read one headline, became an expert, forgot it by the next one. cooked"',
  'the bot running gag (only if no earlier draft today used it; never say what it traded). e.g. "the bot does not have an x account and honestly it shows"',
];
const QUESTION_FORMATS = [
  '"so is anyone else concerned that…" with an absurd escalation. e.g. "so is anyone else concerned that the group chat now has a cryptographer?"',
  'the emoji FIRST as the alarm, then the question. e.g. "🤔 so are we all custody experts now?"',
  '"be honest" + the question, no emoji. e.g. "be honest, who refreshed the app ten times?"',
  'a deadpan "wait." then the question, no emoji. e.g. "wait. the robots read the news too?"',
  'this-or-that, emoji in the middle. e.g. "panic 😱 or pretend you saw it coming?"',
  'a mock-serious question to an absurd authority. e.g. "has anyone checked what the grandmas think about this?"',
];
const usedFormats = new Set();
function pickFormat(pillar) {
  const pool = pillar.id === 'news-question' ? QUESTION_FORMATS : STATEMENT_FORMATS;
  const left = pool.filter((f) => !usedFormats.has(f));
  const f = (left.length ? left : pool)[Math.floor(Math.random() * (left.length || pool.length))];
  usedFormats.add(f);
  return f;
}

const NEWS_TAKE = { id: 'news-take', mochion: false, news: 'pick', task: "Pick ONE topic from the list. CRYPTO IS THE FOCUS: take the top crypto story (#1) unless it breaks a rule. Choose a world-news or viral topic only if it is clearly bigger today AND links to crypto or trading naturally — never bend a story to fit. Then write a meme one-liner reacting to it: deadpan, absurd, or mock-dramatic. A statement, not a question (a separate draft asks the question)." };
const NEWS_QUESTION = { id: 'news-question', mochion: false, news: 'story', task: "It MUST be a question and MUST end with a question mark. A tiny fake-panic or mock-serious question about this story — the kind people can't help replying to, like \"is bitcoin doomed now? 🤔\" was for an AI-cracks-bitcoin story. Do not answer it. A different joke and a different emoji from the take already drafted (shown above)." };
const NEWS_PSYCH = { id: 'news-psychology', mochion: false, news: 'story', task: "A meme about how EVERYONE is reacting to this story (instant experts, panic, cope, smugness, doom-scrolling) — relatable and a little savage. Statement, not a question. A different joke and a different emoji from the take already drafted (shown above)." };

// No-news days: 3 general pillars, rotating through all 5 so nothing
// repeats two days running; the Mochion pillar swaps in for one slot
// roughly 1 day in 4.
function todaysPillars(day, haveNews) {
  if (haveNews) return [NEWS_TAKE, NEWS_QUESTION, NEWS_PSYCH];
  const picks = [0, 1, 2].map((k) => GENERAL_PILLARS[(day + k) % GENERAL_PILLARS.length]);
  if (day % 4 === 0) picks[2] = MOCHION_PILLAR;
  return picks;
}

const d = readJson('data/public.json');
if (!d || d.status === 'no_data' || !d.equity_curve?.length) {
  // exit 3 = "no draft", same bucket as "nothing clean drafted" below — the
  // workflow branches on this exit code (see content-draft.yml).
  console.error('draft-posts: no_data — nothing to draft'); process.exit(3);
}
if (!process.env.GEMINI_API_KEY) {
  // fails the same way generate() would for every pillar anyway — check
  // here too so a misconfigured run skips the X-API calls below entirely
  // instead of paying for them and discarding the result.
  console.error('draft-posts: GEMINI_API_KEY absent — nothing to draft'); process.exit(3);
}
if (!identityConfigured()) console.error('draft-posts: WARNING — IDENTITY_DENYLIST unset, identity rule skipped');

const day = d.days_live;

// Every past DRAFT, posted or not — carried between runs by the Actions cache
// (content-draft.yml), never committed. Without it, skipped drafts were never
// remembered and the same lines kept coming back. Missing file = first run.
const HISTORY_PATH = fileURLToPath(new URL('.draft-history/history.json', import.meta.url));
const history = loadHistory(HISTORY_PATH);

// fresh headlines, minus stories an earlier news draft already covered;
// any failure = no news slot today, never a failed run
let headlines = [];
try {
  headlines = await fetchHeadlines({ usedTitles: history.filter((h) => String(h.pillar).startsWith('news')).map((h) => h.topic).filter(Boolean) });
} catch (e) { console.error('draft-posts: news fetch skipped (' + e.message + ')'); }
console.error(`draft-posts: ${headlines.length} topic(s) today${headlines.length ? ' — top: "' + headlines[0].title + '" [' + headlines[0].buzz + ']' : ''}`);

const pillarsToday = todaysPillars(day, headlines.length > 0);
const needsMochionContext = pillarsToday.some((p) => p.mochion);

// This grounding is real, but only the Mochion pillar ever reads it —
// roughly 3 of every 4 days select none, so skip the file reads and the
// week-shape computation entirely rather than compute-and-discard them.
// null (not a pillar today) vs. an object (all 4 fields always together)
// so buildPrompt can't end up with some fields set and others still at a
// stale default.
const mochionGrounding = !needsMochionContext ? null : (() => {
  const t = weekTally(d.equity_curve);
  const weekShape = [t.green && `${t.green} green`, t.red && `${t.red} red`, t.flat && `${t.flat} flat`].filter(Boolean).join(', ');
  const entries = sortEntriesDesc(parseLogEntries(readText('log.html')).filter((e) => e.date && e.title));
  const devlog = readJson('data/devlog.json');
  return {
    toHundred: 100 - day,
    weekShape,
    latestLogTitle: entries[0]?.title || null,
    devlogNote: (devlog?.notes || []).filter(Boolean)[0] || null,
  };
})();

// avoid restating recent posts — best-effort; a read failure here must never
// block drafting, so any problem just means we draft without that context.
let recentTexts = [];
try {
  const c = creds();
  const me = await whoAmI(c);
  const recent = await myRecentTweets(c, me.id, 30);
  recentTexts = recent.filter((tw) => !isReply(tw)).slice(0, 15).map((tw) => tw.text);
} catch (e) { console.error('draft-posts: recent-posts read skipped (' + e.message + ')'); }

const today = new Date().toISOString().slice(0, 10);
const topics = Object.fromEntries(pillarsToday.map((p) => [p.id, pickTopic(p.id, day, history)]));
// what a new draft must not echo: every remembered draft, the posts actually
// on the account, and the lines that were worn out before history existed
const pastTexts = [...history.map((h) => h.text), ...recentTexts, ...WORN_OUT];
const OPENING_WINDOW_DAYS = 14;
const openingCutoff = new Date(Date.parse(today) - OPENING_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10);
const recentDraftTexts = [...history.filter((h) => h.date >= openingCutoff).map((h) => h.text), ...recentTexts.slice(0, 5)];

function buildPrompt(pillar, extraAvoid = [], story = null, format = null) {
  const storyFacts = pillar.news === 'pick'
    ? `WHAT PEOPLE ARE TALKING ABOUT TODAY (last day or so) — crypto stories first, ranked by how many outlets cover each; then big world news and what's viral online. These headlines are the ONLY facts you may use:
${headlines.map((h, i) => `${i + 1}. ${h.title} — [${h.buzz}]`).join('\n')}`
    : story ? `TODAY'S TOPIC — what people are talking about right now [${story.buzz}]. How it was headlined (these are the ONLY facts you may use):
${(story.all || [story.title]).slice(0, 6).map((t) => `- ${t}`).join('\n')}` : '';
  const newsSection = pillar.news ? `
${storyFacts}

NEWS RULES:
- facts come ONLY from the headlines above. you may name the coin, project, or company they name. you may use general, well-known knowledge of how markets and crypto work to analyse it — but never invent a specific fact, number, date, quote, or event.
- a headline phrased as a question ("did X know?") is speculation, not a fact — never state it as something that happened.
- never invent a cause, motive, or reason — not even as a joke, not even as a question: "X as Y" or "X amid Y" is NOT "X because of Y", and nobody "chose" or "was too busy" unless a headline says so. joke about how PEOPLE react, never about why something happened.
- no chart emoji (📈 📉) — they read as a price call.
- never name a person (or their family), even if a headline does: say "the richest guy", "a ceo", "the founder", "devs". companies and coins may be named.
- keep the headline's certainty: "weighs", "mulls", "considers", "says" stay tentative — never upgrade them to "is doing" or "has done".
- never a price call, "bullish"/"bearish", or a prediction of where anything is heading. never tell anyone to buy, sell, hold, or move funds.
${pillar.news === 'pick' ? `- skip topics that are mainly about one named person, a celebrity, sports, politics, sanctions, a tragedy, or a crime.
` : ''}- avoid the words token, chain, blockchain, smart contract — say coin, network, or app instead.
${pillar.news === 'pick' ? '- start your reply with the topic\'s number and a pipe, then the post. example shape: 3|<post text>\n' : ''}` : '';
  const mochionSection = pillar.news ? `
${NEWS_PERSONA}
Do NOT mention Mochion, "the machine", or any project-specific framing, and no self-promotion.
` : pillar.mochion ? `
THE CAST — reference AT MOST one, only if it fits naturally, never forced:
${CAST.map((cc) => `- ${cc.name}: ${cc.job}`).join('\n')}

catchphrases you may draw on sparingly, never force one in: ${CATCHPHRASES.join(' / ')}

real examples of this project's voice, for calibration only — do NOT reuse these lines:
${FEW_SHOT.slice(0, 6).map((l) => `"${l}"`).join('\n')}
` : `
This post is GENERAL trading/investing/algo-trading knowledge and must stand completely on its own. Do NOT mention Mochion, "the machine", "the Referee", or any project-specific framing. No "we/our project" language, no self-promotion. Just genuinely useful, broadly-agreeable knowledge any trader, investor, or founder would find valuable — the kind of thing that's true whether or not the reader has ever heard of this account.
`;

  // pillar.mochion, NOT the mochionGrounding truthiness check — mochionGrounding
  // is computed once per RUN (true if ANY of today's 3 pillars is Mochion's),
  // but buildPrompt runs once per PILLAR. On a mixed day this must still only
  // fire for the one Mochion pillar, never for that day's general pillars.
  const grounding = pillar.mochion ? `
today's grounding — real, use if it helps, don't force all of it in:
- day ${day} of the public record${mochionGrounding.toHundred > 0 && mochionGrounding.toHundred <= 30 ? ` (${mochionGrounding.toHundred} days to day 100)` : ''}
- this past week's shape: ${mochionGrounding.weekShape || 'not enough days yet'}
${mochionGrounding.latestLogTitle ? `- most recent build-log entry: "${mochionGrounding.latestLogTitle}"` : ''}
${mochionGrounding.devlogNote ? `- a real recent note from the workshop: "${mochionGrounding.devlogNote}"` : ''}
` : '';

  const avoid = [...extraAvoid, ...history.filter((h) => h.pillar === pillar.id).slice(-10).map((h) => h.text), ...WORN_OUT.slice(0, 4)];

  return `You are drafting ONE X (Twitter) post for an account that ${pillar.news ? 'comments on what people are talking about — crypto first — as a researcher who runs systematic trading strategies' : 'mostly teaches broad, general trading/investing/algo-trading knowledge'}. It also build-in-publics a small crypto trading project called Mochion, but that is NOT today's topic unless stated below.

VOICE — follow exactly:
${(pillar.news ? NEWS_VOICE : VOICE_RULES).map((r) => '- ' + r).join('\n')}
${mochionSection}
HARD RULES, no exceptions:
- NEVER a percentage, dollar figure, ratio, or any performance number. day counts are the only numbers allowed, and ONLY on Mochion-specific posts.
- NEVER a link or URL.
- NEVER the words: ${BANNED_CTAS.join(', ')}.
- NEVER promise future performance ("will recover", "back to green soon").
- NEVER weather, local time, a city, or any personal name.
- NEVER invent a specific technical mechanism, metric, or threshold — teach the general, correct idea, not a fabricated specific.
- NEVER claim a specific event, incident, or narrative happened unless it is explicitly given to you below (today's grounding or today's headlines).
${pillar.news
    ? `- TINY. Target 15–50 characters, hard cap ${NEWS_MAX}. One line. If it explains anything, it is too long — cut it to the joke.`
    : '- SHORT. Target 60–120 characters, hard cap 140. ONE idea, ONE breath. If you have two points, keep the stronger one and delete the rest — do not stack clauses with "and"/"so"/semicolons to fit more in. A reader should get it in under 3 seconds.'}
- lowercase preferred. no hashtags. ${pillar.news ? 'emoji: follow the FORMAT below for where (or whether) it goes. never a wall of them.' : 'no emoji unless it is 🍡 and only on a Mochion-specific post where it truly fits.'}
${pillar.news ? '' : '- length calibration, this is the target register: "cutting losses early is the whole skill. everything else is commentary." — that short, that plain, ONE thought.\n'}
${grounding}${newsSection}${avoid.length ? `\nthese lines were ALREADY drafted recently — do NOT reuse their wording, their opening words, or their "<thing> is just <thing>" shape. say something genuinely different:\n${avoid.map((x) => `"${x}"`).join('\n')}\n` : ''}${recentTexts.length ? `\ndo NOT repeat the angle of these recent posts:\n${recentTexts.slice(0, 8).map((x) => `"${x}"`).join('\n')}` : ''}

${topics[pillar.id] ? `TODAY'S TOPIC: ${topics[pillar.id]}\n\n` : ''}TASK: ${pillar.task}${format ? `\n\nFORMAT FOR THIS ONE (follow it; the example is a different topic — do NOT reuse its words): ${format}\nline breaks are allowed when the format has two lines.` : ''}

Reply with ONLY the post text. No quotes, no preamble, no explanation.`;
}

// Meme lines kept inventing facts the prompt forbids ("called off the merger
// bc he wouldn't get off twitter", "tsla collapsed"). A second, strict,
// zero-temperature pass compares each news draft to its headlines and
// rejects any invented cause, price move, or event. Fails CLOSED: a checker
// error counts as a reject (the next try or a quiet day beats a false post).
async function factCheck(text, source) {
  const facts = (source.all || [source.title]).slice(0, 6).map((t) => `- ${t}`).join('\n');
  const prompt = `HEADLINES (the only known facts):
${facts}

POST:
${text}

Does the POST state or imply as true anything the headlines do not support? Count as YES:
- a cause, reason, or motive ("because", "bc", "instead of", "to <do X>", "so that") the headlines don't state
- any price or market move (up, down, collapsed, dumped, pumped, crashed, taking a hit)
- something a person or company did or said that the headlines don't say
Count as NO (these are fine):
- jokes about how people FEEL or react: panic, fear, confusion, "again", "everyone", "the timeline", "the group chat"
- an obviously made-up, unserious bystander reacting (a barber, a grandma, a gym bro) — nobody reads that as news
- obvious absurd exaggeration of reactions
A QUESTION counts as YES if it takes a new fact for granted ("wait, X crashed and…?" presupposes the crash).
- simply naming the story or its keywords, even as a list of shouted words
Answer with exactly one word: YES or NO.`;
  try {
    const out = await generate(prompt, { temperature: 0 });
    return /^\s*no\b/i.test(out || '');
  } catch (e) {
    console.error(`draft-posts: fact check failed (${e.message}) — rejecting`);
    return false;
  }
}

const TRIES = 3;
async function draftOne(pillar, story = null, alreadyDrafted = []) {
  const rejected = [...alreadyDrafted];
  // news drafts have more house rules (length, emoji, format) so get more tries
  const tries = pillar.news ? 6 : TRIES;
  for (let tryNum = 1; tryNum <= tries; tryNum++) {
    let text;
    const format = pillar.news ? pickFormat(pillar) : null;   // a fresh format per try too
    try { text = await generate(buildPrompt(pillar, rejected, story, format), { temperature: 1.0 }); }
    catch (e) {
      // A transient provider blip (gemini.mjs already retried 3x internally
      // and still failed — e.g. a real "high demand" 503) deserves the same
      // second-attempt treatment as a guard rejection below, not less. Only
      // bail immediately on the LAST try.
      console.error(`draft-posts: [${pillar.id}] try ${tryNum} gemini failed (${e.message})`);
      if (tryNum < tries) continue;
      return null;
    }
    if (!text) return null;   // no key — degrade to nothing, caller handles it
    let source = pillar.news === 'story' ? story : null;
    if (pillar.news === 'pick') {
      // "<n>|<post>" — the number says which headline the take is about, so
      // Telegram can show it for checking. Unparseable = retry, never guess.
      const m = /^\s*(\d+)\s*\|\s*([\s\S]+)$/.exec(text);
      const h = m && headlines[Number(m[1]) - 1];
      if (!h) { console.error(`draft-posts: [${pillar.id}] try ${tryNum} no valid story number`); continue; }
      source = h; text = m[2];
    }
    text = text.trim().replace(/^["']|["']$/g, '');
    if (pillar.news && (/\d/.test(text) || /\b(hundreds?|thousands?|millions?|billions?|trillions?)\b/i.test(text))) {
      // a meme needs no figures, and headline figures ("15 billion") read as
      // stats; invented ones ("2050") are worse
      console.error(`draft-posts: [${pillar.id}] try ${tryNum} has a number: ${JSON.stringify(text)}`);
      rejected.push(text);
      continue;
    }
    if (pillar.id === 'news-question' && !text.includes('?')) {
      console.error(`draft-posts: [${pillar.id}] try ${tryNum} not a question: ${JSON.stringify(text)}`);
      continue;
    }
    // three drafts with the same emoji read like a bot: one per slate
    const emojiOf = (t) => t.match(/\p{Extended_Pictographic}/gu) || [];
    const usedEmoji = new Set(alreadyDrafted.flatMap(emojiOf));
    if (pillar.news && emojiOf(text).some((e) => usedEmoji.has(e))) {
      console.error(`draft-posts: [${pillar.id}] try ${tryNum} same emoji as an earlier draft today`);
      rejected.push(text);
      continue;
    }
    // weekday / time-of-day words are wrong as often as right (posts go out
    // hours after drafting) — the prompt bans them, the code makes sure
    if (pillar.news && /\b(mon|tues|wednes|thurs|fri|satur|sun)day\b|\b(this morning|tonight|lunch|dinner|breakfast)\b/i.test(text)) {
      console.error(`draft-posts: [${pillar.id}] try ${tryNum} weekday/time reference: ${JSON.stringify(text)}`);
      rejected.push(text);
      continue;
    }
    // the bot gag is a seasoning, not the meal: once a slate at most
    if (pillar.news && /\bbot\b/i.test(text) && alreadyDrafted.some((t) => /\bbot\b/i.test(t))) {
      console.error(`draft-posts: [${pillar.id}] try ${tryNum} second bot joke today`);
      rejected.push(text);
      continue;
    }
    // the owner's complaint was every line ending in an emoji: at most one per slate
    const endsInEmoji = (t) => /\p{Extended_Pictographic}\uFE0F?\s*$/u.test(t);
    if (pillar.news && endsInEmoji(text) && alreadyDrafted.some(endsInEmoji)) {
      console.error(`draft-posts: [${pillar.id}] try ${tryNum} ends in an emoji like an earlier draft: ${JSON.stringify(text)}`);
      rejected.push(text);
      continue;
    }
    if (pillar.news && text.length > NEWS_MAX) {
      // the owner wants memes, not recaps: an over-long news line is a miss
      console.error(`draft-posts: [${pillar.id}] try ${tryNum} too long for a meme (${text.length} > ${NEWS_MAX})`);
      rejected.push(text);
      continue;
    }
    const g = check(text);
    if (g.ok && pillar.news && source && !(await factCheck(text, source))) {
      console.error(`draft-posts: [${pillar.id}] try ${tryNum} claims something the headlines don't: ${JSON.stringify(text)}`);
      rejected.push(text);
      continue;
    }
    if (g.ok) {
      // a repeat is worse than a quiet day: on the last try, drop it
      const dup = tooSimilar(text, pastTexts, { openingTexts: recentDraftTexts });
      if (!dup) return { pillar: pillar.id, topic: source ? source.title : topics[pillar.id], source, text, warnings: g.warnings };
      console.error(`draft-posts: [${pillar.id}] try ${tryNum} repeat: ${dup}`);
      rejected.push(text);
      continue;
    }
    console.error(`draft-posts: [${pillar.id}] try ${tryNum} rejected: ${g.violations.map((v) => v.rule).join(',')}`);
  }
  return null;
}

console.error(`draft-posts: day ${day} · pillars = ${pillarsToday.map((p) => p.news ? p.id : `${p.id} (${topics[p.id]})`).join(', ')} · history ${history.length} drafts`);

let drafted;
if (pillarsToday[0].news === 'pick') {
  // the take chooses the story; the question + psychology drafts follow it.
  // If the take fails, they fall back to the top-ranked story.
  const take = await draftOne(pillarsToday[0]);
  const story = take?.source || headlines[0];
  console.error(`draft-posts: today's topic = "${story.title}" [${story.buzz}]`);
  // each earlier draft is passed along as "already drafted" so the next one
  // takes a new joke and a new emoji — sequential, so they can see each other
  drafted = take ? [take] : [];
  for (const p of pillarsToday.slice(1)) {
    const d = await draftOne(p, story, drafted.map((x) => x.text));
    if (d) drafted.push(d);
  }
} else {
  drafted = (await Promise.all(pillarsToday.map((p) => draftOne(p)))).filter(Boolean);
}

if (!drafted.length) {
  console.error('draft-posts: nothing clean drafted today — skipping (this is fine; not every day has to post)');
  process.exit(3);
}

const candidates = drafted.map((d2, i) => ({
  n: i + 1, pillar: d2.pillar, text: d2.text,
  ...(d2.source ? { source: { title: d2.source.title, outlet: d2.source.source, link: d2.source.link, kind: d2.source.kind, buzz: d2.source.buzz } } : {}),
}));
console.error('draft-posts: candidates —');
candidates.forEach((cd) => console.error(`  ${cd.n}. [${cd.pillar}] ${cd.text}`));

const esc = (t) => String(t).replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch]));
// news candidates carry their story's headline + link so it can be checked
// before replying with a number; only cd.text is ever posted. One shared
// story = shown once at the top, not under every draft.
const srcLine = (src) => `<i>${esc(src.title)} — ${esc(src.outlet)} · ${esc(src.buzz)}</i>\n${esc(src.link)}`;
const storyTitles = new Set(candidates.map((cd) => cd.source?.title || null));
const sharedStory = storyTitles.size === 1 && candidates[0].source ? candidates[0].source : null;
const lines = candidates.map((cd) => `<b>${cd.n}.</b> [${cd.pillar}]\n${esc(cd.text)}` +
  (cd.source && !sharedStory ? `\n${srcLine(cd.source)}` : '')).join('\n\n');
await notify(`🍡 <b>today's drafts</b> — reply 1/2/3 to post, or "skip"\n\n${sharedStory ? `📰 <b>today's topic</b>\n${srcLine(sharedStory)}\n\n` : ''}${lines}`);

if (DRY) { console.error('draft-posts: DRY RUN — not writing candidates.json / have_draft output'); process.exit(0); }

const kept = saveHistory(HISTORY_PATH, [...history, ...drafted.map((d2) => ({ date: today, day, pillar: d2.pillar, topic: d2.topic, text: d2.text }))], today);
console.error(`draft-posts: draft history now ${kept} entries`);

const outDir = new URL('.draft-output/', import.meta.url);
mkdirSync(outDir, { recursive: true });
writeFileSync(new URL('candidates.json', outDir), JSON.stringify({ drafted_at: new Date().toISOString(), day, candidates }, null, 2));
console.error('draft-posts: wrote candidates.json');   // exit 0 (implicit) = have_draft, same convention as draft-dispatch.mjs
