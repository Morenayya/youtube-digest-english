const test = require("node:test");
const assert = require("node:assert/strict");

const wordlists = require("../data/wordlists.js");

const VALID_LEVELS = new Set(["cet4", "cet6", "ielts", "spoken"]);

test("wordlist exposes a versioned words map", () => {
  assert.equal(wordlists.version, 1);
  assert.ok(wordlists.words && typeof wordlists.words === "object");
  assert.ok(Object.keys(wordlists.words).length > 100, "starter set is non-trivial");
});

test("wordlist entries are lowercase, well-formed, and glossed", () => {
  for (const [word, entry] of Object.entries(wordlists.words)) {
    assert.equal(word, word.toLowerCase(), `key not lowercase: ${word}`);
    assert.ok(entry && typeof entry === "object", `bad entry: ${word}`);
    assert.ok(Array.isArray(entry.l) && entry.l.length > 0, `no levels: ${word}`);
    for (const level of entry.l) {
      assert.ok(VALID_LEVELS.has(level), `invalid level '${level}' on ${word}`);
    }
    assert.equal(
      typeof entry.z,
      "string",
      `missing Chinese gloss: ${word}`,
    );
    assert.ok(entry.z.trim().length > 0, `empty gloss: ${word}`);
  }
});

test("wordlist stays within the committed size budget", () => {
  const size = Buffer.byteLength(JSON.stringify(wordlists.words), "utf8");
  assert.ok(size < 1_000_000, `wordlist is ${size} bytes, over 1 MB budget`);
});

test("spoken colloquial forms are present for vlog learners", () => {
  for (const word of ["gonna", "gotta", "wanna", "kinda", "dunno"]) {
    assert.ok(wordlists.words[word], `missing colloquial: ${word}`);
    assert.ok(wordlists.words[word].l.includes("spoken"));
  }
});
