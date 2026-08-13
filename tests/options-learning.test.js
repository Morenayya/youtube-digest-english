const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const options = require("../options.js");
const settings = require("../settings.js");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

test("learning settings card uses segmented buttons and checkboxes, never selects", () => {
  const html = read("options.html");
  assert.doesNotMatch(html, /<select\b/i);
  for (const exam of ["ielts", "cet6", "cet4", "spoken"]) {
    assert.match(html, new RegExp(`data-target-exam="${exam}"`));
  }
  for (const id of [
    "difficultyCet4",
    "difficultyCet6",
    "difficultyIelts",
    "difficultySpoken",
  ]) {
    assert.match(html, new RegExp(`id="${id}"[^>]*type="checkbox"`));
  }
  for (const id of [
    "displayPhonetic",
    "displayPartOfSpeech",
    "displayCollocations",
    "displayExampleSentences",
  ]) {
    assert.match(html, new RegExp(`id="${id}"[^>]*type="checkbox"`));
  }
  assert.match(html, /id="clearLibraryBtn"[^>]*data-i18n="clearLibrary"/);
});

test("targetExamFromButtons returns the active button value with a fallback", () => {
  const buttons = [
    { dataset: { targetExam: "ielts" }, classList: { contains: () => true } },
    { dataset: { targetExam: "cet6" }, classList: { contains: () => false } },
  ];
  assert.equal(options.targetExamFromButtons(buttons, "ielts"), "ielts");
  assert.equal(
    options.targetExamFromButtons(
      [
        {
          dataset: { targetExam: "cet4" },
          classList: { contains: () => false },
        },
      ],
      "ielts",
    ),
    "ielts",
  );
});

test("checkedValues returns only checked checkbox values in order", () => {
  const inputs = [
    { checked: true, value: "cet4" },
    { checked: false, value: "cet6" },
    { checked: true, value: "spoken" },
  ];
  assert.deepEqual(options.checkedValues(inputs), ["cet4", "spoken"]);
  assert.deepEqual(
    options.checkedValues([{ checked: false, value: "x" }]),
    [],
  );
});

test("displayFlags maps each input to its settings key", () => {
  const inputs = [
    { checked: true, name: "phonetic" },
    { checked: false, name: "partOfSpeech" },
    { checked: true, name: "collocations" },
  ];
  assert.deepEqual(options.displayFlags(inputs), {
    phonetic: true,
    partOfSpeech: false,
    collocations: true,
  });
});

test("learning settings round-trip through the real normalizer", () => {
  const targetExam = options.targetExamFromButtons(
    [
      { dataset: { targetExam: "ielts" }, classList: { contains: () => true } },
      { dataset: { targetExam: "cet6" }, classList: { contains: () => false } },
    ],
    "ielts",
  );
  const difficulty = options.checkedValues([
    { checked: true, value: "cet4" },
    { checked: false, value: "cet6" },
    { checked: true, value: "ielts" },
    { checked: true, value: "spoken" },
  ]);
  const display = options.displayFlags([
    { checked: true, name: "phonetic" },
    { checked: false, name: "partOfSpeech" },
    { checked: true, name: "collocations" },
    { checked: true, name: "exampleSentences" },
  ]);

  const normalized = settings.normalize({ targetExam, difficulty, display });

  assert.equal(normalized.targetExam, "ielts");
  assert.deepEqual(normalized.difficulty, ["cet4", "ielts", "spoken"]);
  assert.equal(normalized.display.phonetic, true);
  assert.equal(normalized.display.partOfSpeech, false);
  assert.equal(normalized.display.collocations, true);
  assert.equal(normalized.display.exampleSentences, true);
});

test("learning settings survive a full merge-style save alongside API keys", () => {
  const existing = {
    aiApiKey: "sk-kept",
    supadataApiKey: "sd_kept",
    highlightNonBasic: false,
    targetExam: "cet6",
    difficulty: ["cet6", "ielts"],
    display: { phonetic: false, partOfSpeech: true, collocations: true, exampleSentences: true },
  };
  const merged = settings.normalize({
    ...existing,
    aiApiKey: "sk-new",
    supadataApiKey: "sd_new",
    highlightNonBasic: true,
    targetExam: options.targetExamFromButtons(
      [
        {
          dataset: { targetExam: "cet6" },
          classList: { contains: () => true },
        },
      ],
      "ielts",
    ),
    difficulty: options.checkedValues([
      { checked: true, value: "cet4" },
      { checked: true, value: "spoken" },
    ]),
    display: options.displayFlags([
      { checked: true, name: "phonetic" },
      { checked: false, name: "partOfSpeech" },
      { checked: true, name: "collocations" },
      { checked: true, name: "exampleSentences" },
    ]),
  });

  assert.equal(merged.aiApiKey, "sk-new");
  assert.equal(merged.supadataApiKey, "sd_new");
  assert.equal(merged.highlightNonBasic, true);
  assert.equal(merged.targetExam, "cet6");
  assert.deepEqual(merged.difficulty, ["cet4", "spoken"]);
  assert.equal(merged.display.phonetic, true);
  assert.equal(merged.display.partOfSpeech, false);
  assert.equal(merged.display.collocations, true);
});
