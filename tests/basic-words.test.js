const test = require("node:test");
const assert = require("node:assert/strict");

const basicWords = require("../data/basic-words.js");

test("basic words list exposes a versioned array", () => {
  assert.equal(basicWords.version, 1);
  assert.ok(Array.isArray(basicWords.words));
  assert.ok(basicWords.words.length >= 1500, "expected a substantial list");
  assert.ok(basicWords.words.length <= 1900, "list stays within budget");
});

test("basic words are lowercase, sorted, and duplicate-free", () => {
  const words = basicWords.words;
  for (const word of words) {
    assert.equal(word, word.toLowerCase(), `not lowercase: ${word}`);
  }
  const seen = new Set();
  for (const word of words) {
    assert.equal(seen.has(word), false, `duplicate word: ${word}`);
    seen.add(word);
  }
  for (let index = 1; index < words.length; index += 1) {
    assert.ok(
      words[index - 1] <= words[index],
      `not sorted near: ${words[index - 1]} > ${words[index]}`,
    );
  }
});

test("function words and standard contractions count as basic", () => {
  const words = new Set(basicWords.words);
  for (const known of [
    "the",
    "and",
    "of",
    "for",
    "with",
    "don't",
    "doesn't",
    "it's",
    "i'm",
    "we've",
    "they'd",
    "tomorrow",
    "breakfast",
  ]) {
    assert.ok(words.has(known), `expected basic word: ${known}`);
  }
});

test("informal vlog slang stays out so it can be learned", () => {
  const words = new Set(basicWords.words);
  for (const slang of [
    "gonna",
    "wanna",
    "gotta",
    "kinda",
    "sorta",
    "ain't",
    "dunno",
    "lemme",
    "gimme",
  ]) {
    assert.equal(words.has(slang), false, `slang must not be basic: ${slang}`);
  }
});

test("basic words list stays within the committed size budget", () => {
  const size = Buffer.byteLength(JSON.stringify(basicWords.words), "utf8");
  assert.ok(size < 100_000, `basic list is ${size} bytes, over budget`);
});
