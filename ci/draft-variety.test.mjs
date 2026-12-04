// Tests for draft-variety.mjs — the fix for the daily drafts repeating the
// same lines (see that file's header for the real examples).
//
//   node --test ci/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TOPICS, WORN_OUT, similarity, tooSimilar, pickTopic, loadHistory, saveHistory } from './draft-variety.mjs';

test('the exact repeat from the logs is caught', () => {
  assert.ok(tooSimilar('revenge trading is just paying twice for the same mistake.', WORN_OUT));
  // the variant that also recurred, with one word changed
  assert.ok(tooSimilar('revenge trading is just paying the market twice for the same mistake.', WORN_OUT));
});

test('the recurring open question is caught in its reworded forms', () => {
  assert.ok(tooSimilar('how do you decide a strategy is actually broken versus just out of regime?', WORN_OUT));
});

test('a genuinely different line on the same topic passes', () => {
  assert.equal(tooSimilar('the urge to win it back right now is the most expensive feeling in trading.', WORN_OUT), null);
  assert.equal(tooSimilar('what made you start keeping a trading journal, and did you stick with it?', WORN_OUT), null);
});

test('a reused 4-word opening is caught even when the rest differs', () => {
  assert.match(tooSimilar('revenge trading is just ego wearing a stop loss.', WORN_OUT), /opening/);
});

test('similarity is symmetric and bounded', () => {
  const a = 'cut the loss early and move on.', b = 'move on and cut the loss early.';
  assert.equal(similarity(a, b), similarity(b, a));
  assert.equal(similarity(a, b), 1);
  assert.equal(similarity('', b), 0);
});

test('pickTopic rotates with no history and prefers never-used topics', () => {
  const seen = new Set();
  for (let day = 0; day < TOPICS.psychology.length; day++) seen.add(pickTopic('psychology', day, []));
  assert.equal(seen.size, TOPICS.psychology.length, 'empty history still visits every topic');

  const history = [{ date: '2026-12-01', pillar: 'psychology', topic: TOPICS.psychology[5] }];
  assert.notEqual(pickTopic('psychology', 5, history), TOPICS.psychology[5], 'a used topic is skipped while unused ones remain');
});

test('pickTopic picks the least recently used once all are used', () => {
  const list = TOPICS['market-wisdom'];
  const history = list.map((t, i) => ({ date: `2026-11-${String(10 + i).padStart(2, '0')}`, pillar: 'market-wisdom', topic: t }));
  assert.equal(pickTopic('market-wisdom', 3, history), list[0]);
});

test('every pillar the drafter uses has topics', () => {
  for (const id of ['risk-wisdom', 'psychology', 'algo-concepts', 'market-wisdom', 'open-question', 'build-in-public']) {
    assert.ok(TOPICS[id]?.length >= 6, id);
  }
});

test('history round-trips and prunes entries older than 120 days', () => {
  const dir = mkdtempSync(join(tmpdir(), 'draft-history-'));
  try {
    const path = join(dir, 'nested', 'history.json');
    assert.deepEqual(loadHistory(path), [], 'missing file = empty history');
    const kept = saveHistory(path, [
      { date: '2026-01-01', pillar: 'psychology', topic: 'FOMO (fear of missing out)', text: 'old' },
      { date: '2026-12-01', pillar: 'psychology', topic: 'revenge trading', text: 'new' },
    ], '2026-12-03');
    assert.equal(kept, 1);
    assert.deepEqual(loadHistory(path).map((h) => h.text), ['new']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
