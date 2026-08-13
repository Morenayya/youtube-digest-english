const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const glossary = require("../data/glossary.js");

test("glossary exposes a versioned words map", () => {
  assert.equal(glossary.version, 1);
  assert.ok(glossary.words && typeof glossary.words === "object");
  assert.ok(
    Object.keys(glossary.words).length > 5000,
    "offline glossary should cover a substantial vocabulary",
  );
});

test("glossary entries are lowercase, glossed, and optionally phonetics", () => {
  for (const [word, entry] of Object.entries(glossary.words)) {
    assert.equal(word, word.toLowerCase(), `key not lowercase: ${word}`);
    assert.ok(entry && typeof entry === "object", `bad entry: ${word}`);
    assert.equal(
      typeof entry.z,
      "string",
      `missing Chinese gloss: ${word}`,
    );
    assert.ok(entry.z.trim().length > 0, `empty gloss: ${word}`);
    if (entry.ph !== undefined) {
      assert.equal(typeof entry.ph, "string", `bad phonetic: ${word}`);
    }
  }
});

test("glossary stays within the committed size budget", () => {
  const size = Buffer.byteLength(JSON.stringify(glossary.words), "utf8");
  assert.ok(
    size < 1_500_000,
    `glossary is ${size} bytes, over 1.5 MB budget`,
  );
});

test("glossary covers common vlog vocabulary the graded list misses", () => {
  for (const word of [
    "grocery",
    "laundry",
    "pantry",
    "routine",
    "grateful",
    "genuine",
    "jealous",
    "scent",
  ]) {
    assert.ok(glossary.words[word], `missing vlog word: ${word}`);
    assert.ok(glossary.words[word].z.length > 0, `empty gloss for: ${word}`);
  }
});

test("glossary file documents its ECDICT source and attribution", () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, "../data/glossary.js"),
    "utf8",
  );
  assert.match(source, /ECDICT/);
  assert.match(source, /MIT License/);
  assert.match(source, /Copyright \(c\) 2025 Linwei/);
});
