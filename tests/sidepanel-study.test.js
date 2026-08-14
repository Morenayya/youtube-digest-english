const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

/**
 * Loads sidepanel.js in a sandbox that mirrors sidepanel.html's script order:
 * real settings.js, data/wordlists.js, library-store.js and exporters.js are
 * evaluated first, so YTD_SETTINGS / YTD_WORDLISTS / YTD_LIBRARY / YTD_EXPORTERS
 * resolve exactly as they do in the extension.
 */
function loadSidepanelStudyHelpers({ storageData = {} } = {}) {
  const data = { ...storageData };
  const storage = {
    get: async (key) => {
      const keys = Array.isArray(key) ? key : [key];
      const out = {};
      for (const k of keys) if (k in data) out[k] = data[k];
      return out;
    },
    set: async (object) => Object.assign(data, object),
    remove: async (key) => {
      delete data[key];
    },
  };
  const listeners = { addListener() {} };
  const sandbox = {
    console,
    URL,
    TextDecoder,
    TextEncoder,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval() {},
    clearInterval() {},
    IntersectionObserver: class {},
    CSS: { escape: (value) => value },
    window: { getSelection: () => null, close() {} },
    document: {
      addEventListener() {},
      querySelectorAll: () => [],
      querySelector: () => null,
      getElementById: () => null,
      createElement: () => {
        let value = "";
        return {
          set textContent(text) {
            value = String(text);
          },
          get innerHTML() {
            return value
              .replaceAll("&", "&amp;")
              .replaceAll("<", "&lt;")
              .replaceAll(">", "&gt;")
              .replaceAll('"', "&quot;");
          },
        };
      },
    },
    chrome: {
      storage: { local: storage },
      runtime: {
        onMessage: listeners,
        sendMessage: async () => ({}),
        getURL: (resourcePath) => `chrome-extension://test/${resourcePath}`,
      },
      tabs: { onUpdated: listeners, onActivated: listeners },
      windows: { getCurrent: () => Promise.resolve({ id: 1 }) },
    },
  };
  sandbox.globalThis = sandbox;
  for (const file of [
    "settings.js",
    "data/wordlists.js",
    "data/basic-words.js",
    "data/glossary.js",
    "library-store.js",
    "exporters.js",
  ]) {
    vm.runInNewContext(read(file), sandbox);
  }
  vm.runInNewContext(read("sidepanel.js"), sandbox);
  return {
    testing: sandbox.__YTD_SIDEPANEL_STUDY_TESTING__,
    data,
    sandbox,
  };
}

test("tokenizeEnglishWords extracts word tokens with exact positions", () => {
  const { testing } = loadSidepanelStudyHelpers();
  const input = "Gonna  grab some food, it's 12:30 p.m.!";
  const tokens = testing.tokenizeEnglishWords(input);
  assert.deepEqual(
    Array.from(tokens.map((t) => t.word)),
    ["Gonna", "grab", "some", "food", "it's", "p", "m"],
  );
  assert.equal(tokens[0].start, 0);
  assert.equal(tokens[0].end, 5);
  assert.equal(input.slice(tokens[1].start, tokens[1].end), "grab");
});

test("tokenizeEnglishWords skips pure non-English runs", () => {
  const { testing } = loadSidepanelStudyHelpers();
  const tokens = testing.tokenizeEnglishWords("这是一个句子 with English 123 inside");
  const words = Array.from(tokens.map((t) => t.word));
  assert.deepEqual(words, ["with", "English", "inside"]);
});

test("wordlistEntry resolves the bundled list case-insensitively", () => {
  const { testing } = loadSidepanelStudyHelpers();
  const entry = testing.wordlistEntry("abandon");
  assert.deepEqual(Array.from(entry.l), ["cet4"]);
  assert.equal(entry.z, "放弃；抛弃");
  const upper = testing.wordlistEntry("Abandon");
  assert.deepEqual(Array.from(upper.l), ["cet4"]);
  assert.equal(testing.wordlistEntry("zzzzqqqq"), undefined);
});

test("glossaryEntry resolves the offline glossary for words the graded list misses", () => {
  const { testing } = loadSidepanelStudyHelpers();
  const entry = testing.glossaryEntry("grocery");
  assert.ok(entry, "glossary should cover a common vlog word");
  assert.equal(typeof entry.z, "string");
  assert.ok(entry.z.length > 0);
  assert.equal(testing.glossaryEntry("zzzzqqqq"), undefined);
});

test("lookupEntry prefers the graded wordlist and falls back to the glossary", () => {
  const { testing } = loadSidepanelStudyHelpers();
  const graded = testing.lookupEntry("abandon");
  assert.ok(graded.z, "graded entry keeps its gloss");
  assert.equal(graded.z, "放弃；抛弃");
  const fallback = testing.lookupEntry("grocery");
  assert.ok(fallback.z, "glossary fallback provides a gloss");
});

test("getEnabledLevels falls back to all four levels", () => {
  const { testing } = loadSidepanelStudyHelpers();
  assert.deepEqual(
    Array.from(testing.getEnabledLevels()),
    ["cet4", "cet6", "ielts", "spoken"],
  );
  assert.deepEqual(
    Array.from(testing.getEnabledLevels({ difficulty: ["cet6", "ielts"] })),
    ["cet6", "ielts"],
  );
  assert.deepEqual(
    Array.from(testing.getEnabledLevels({ difficulty: [] })),
    ["cet4", "cet6", "ielts", "spoken"],
  );
});

test("makeSource builds a timestamped source with a canonical seek URL", () => {
  const { testing } = loadSidepanelStudyHelpers();
  const source = testing.makeSource("dQw4w9WgXcQ", "My Vlog", "Chan", 90);
  assert.equal(source.videoId, "dQw4w9WgXcQ");
  assert.equal(source.videoTitle, "My Vlog");
  assert.equal(source.channelName, "Chan");
  assert.equal(source.timestampSeconds, 90);
  assert.equal(source.timestamp, "1:30");
  assert.equal(
    source.timestampedUrl,
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=90s",
  );
});

test("makeSource clamps bad seconds and survives an invalid video id", () => {
  const { testing } = loadSidepanelStudyHelpers();
  const source = testing.makeSource("!!!bad id!!!", "T", "C", -5);
  assert.equal(source.timestampSeconds, 0);
  assert.equal(source.timestamp, "0:00");
  assert.equal(source.timestampedUrl, "");
});

test("groupLibraryItemsByType buckets known types and drops the rest", () => {
  const { testing } = loadSidepanelStudyHelpers();
  const groups = testing.groupLibraryItemsByType([
    { type: "word" },
    { type: "sentence" },
    { type: "phrase" },
    { type: "expression" },
    { type: "word" },
    { type: "mystery" },
  ]);
  assert.deepEqual(Array.from(groups.word.map(() => 0)), [0, 0]);
  assert.equal(groups.phrase.length, 1);
  assert.equal(groups.sentence.length, 1);
  assert.equal(groups.expression.length, 1);
  assert.equal(groups.word.length, 2);
});

test("filterLibraryItems applies scope, type, level, and mastery", () => {
  const { testing } = loadSidepanelStudyHelpers();
  const items = [
    { id: "a", type: "word", level: "cet4", mastery: "pending", source: { videoId: "v1" } },
    { id: "b", type: "word", level: "cet6", mastery: "learning", source: { videoId: "v2" } },
    { id: "c", type: "sentence", level: "", mastery: "mastered", source: { videoId: "v1" } },
    { id: "d", type: "phrase", level: "ielts", mastery: "pending", source: { videoId: "v1" } },
  ];
  assert.equal(testing.filterLibraryItems(items, {}, "v1").length, 4);
  assert.deepEqual(
    Array.from(
      testing
        .filterLibraryItems(items, { scopeVideo: true }, "v1")
        .map((i) => i.id),
    ),
    ["a", "c", "d"],
  );
  assert.deepEqual(
    Array.from(
      testing
        .filterLibraryItems(items, { scopeVideo: true, type: "word" }, "v1")
        .map((i) => i.id),
    ),
    ["a"],
  );
  assert.deepEqual(
    Array.from(
      testing
        .filterLibraryItems(items, { level: "cet4" }, "v1")
        .map((i) => i.id),
    ),
    ["a"],
  );
  assert.deepEqual(
    Array.from(
      testing
        .filterLibraryItems(items, { mastery: "pending" }, "v1")
        .map((i) => i.id),
    ),
    ["a", "d"],
  );
  assert.deepEqual(
    Array.from(
      testing
        .filterLibraryItems(items, { mastery: "mastered" }, "v1")
        .map((i) => i.id),
    ),
    ["c"],
  );
});

test("highlightWordInSentence marks the word case-insensitively and escapes HTML", () => {
  const { testing } = loadSidepanelStudyHelpers();
  assert.equal(
    testing.highlightWordInSentence(
      "I really like this <i>place</i>.",
      "really",
    ),
    "I <mark>really</mark> like this &lt;i&gt;place&lt;/i&gt;.",
  );
  assert.equal(
    testing.highlightWordInSentence("REALLY great", "really"),
    "<mark>REALLY</mark> great",
  );
  assert.equal(
    testing.highlightWordInSentence("No target here.", ""),
    "No target here.",
  );
});

test("escapeRegExp neutralizes regex metacharacters", () => {
  const { testing } = loadSidepanelStudyHelpers();
  assert.equal(testing.escapeRegExp("a.b+c?d"), "a\\.b\\+c\\?d");
  assert.equal(testing.escapeRegExp("(word)[x]"), "\\(word\\)\\[x\\]");
});

test("isBasicWord recognizes everyday words case-insensitively", () => {
  const { testing } = loadSidepanelStudyHelpers();
  assert.equal(testing.isBasicWord("the"), true);
  assert.equal(testing.isBasicWord("The"), true);
  assert.equal(testing.isBasicWord("don't"), true);
  assert.equal(testing.isBasicWord("It's"), true);
  assert.equal(testing.isBasicWord("tomorrow"), true);
  assert.equal(testing.isBasicWord("gonna"), false);
  assert.equal(testing.isBasicWord("abandon"), false);
  assert.equal(testing.isBasicWord("zzzzqqqq"), false);
});

test("shouldHighlightNonBasic defaults on when the list is loaded", () => {
  const { testing } = loadSidepanelStudyHelpers();
  assert.equal(testing.shouldHighlightNonBasic(), true);
  assert.equal(testing.shouldHighlightNonBasic({}), true);
  assert.equal(
    testing.shouldHighlightNonBasic({ highlightNonBasic: true }),
    true,
  );
  assert.equal(
    testing.shouldHighlightNonBasic({ highlightNonBasic: false }),
    false,
  );
});

test("highlightClassesForWord applies graded, non-basic, then plain rules", () => {
  const { testing } = loadSidepanelStudyHelpers();
  const all = ["cet4", "cet6", "ielts", "spoken"];

  assert.deepEqual(
    Array.from(testing.highlightClassesForWord("abandon", all, true)),
    ["ytd-word--hard", "ytd-word--cet4"],
  );
  assert.deepEqual(
    Array.from(testing.highlightClassesForWord("gonna", all, true)),
    ["ytd-word--hard", "ytd-word--spoken"],
  );
  assert.deepEqual(
    Array.from(testing.highlightClassesForWord("the", all, true)),
    [],
  );
  assert.deepEqual(
    Array.from(testing.highlightClassesForWord("zzzzqqqq", all, true)),
    ["ytd-word--general"],
  );
  assert.deepEqual(
    Array.from(testing.highlightClassesForWord("zzzzqqqq", all, false)),
    [],
  );
  assert.deepEqual(
    Array.from(testing.highlightClassesForWord("the", all, false)),
    [],
  );
});

test("highlightClassesForWord falls back to non-basic when a level is disabled", () => {
  const { testing } = loadSidepanelStudyHelpers();
  // "gonna" is graded spoken; with spoken disabled it has no level match, so
  // the non-basic rule takes over only while the toggle is on.
  assert.deepEqual(
    Array.from(testing.highlightClassesForWord("gonna", ["cet4"], true)),
    ["ytd-word--general"],
  );
  assert.deepEqual(
    Array.from(testing.highlightClassesForWord("gonna", ["cet4"], false)),
    [],
  );
});

// ============================================================
// PHASE A — save selected transcript text into the learning library
// ============================================================

test("classifySelectedText returns word/phrase/sentence types", () => {
  const { testing } = loadSidepanelStudyHelpers();
  assert.equal(testing.classifySelectedText("love"), "word");
  assert.equal(testing.classifySelectedText("  hello  "), "word");
  assert.equal(testing.classifySelectedText("cozy corner"), "phrase");
  assert.equal(testing.classifySelectedText("a really big deal"), "phrase");
  assert.equal(
    testing.classifySelectedText("I really love this cozy corner of the city"),
    "sentence",
  );
  assert.equal(testing.classifySelectedText("No big deal."), "sentence");
  assert.equal(testing.classifySelectedText("   "), "");
  assert.equal(testing.classifySelectedText(""), "");
  assert.equal(testing.classifySelectedText(undefined), "");
  assert.equal(testing.classifySelectedText(null), "");
});

test("saveSelectedText refuses without a video id", async () => {
  const { testing } = loadSidepanelStudyHelpers();
  const result = await testing.saveSelectedText("hello", 0);
  assert.equal(result.success, false);
});

test("saveSelectedText saves a phrase with a Chinese meaning and dedupes", async () => {
  const { testing, data, sandbox } = loadSidepanelStudyHelpers();
  sandbox.chrome.runtime.sendMessage = async (message) => {
    if (message.action === "translateWordZh") {
      return { success: true, translation: "舒适角落" };
    }
    return {};
  };

  const first = await testing.saveSelectedText("  cozy corner ", 150, "vid1");
  assert.equal(first.success, true);
  assert.equal(first.existing, undefined);
  assert.equal(first.item.type, "phrase");
  assert.equal(first.item.text, "cozy corner");
  assert.equal(first.item.zh, "舒适角落");
  assert.equal(first.item.source.videoId, "vid1");
  assert.equal(first.item.source.timestampSeconds, 150);
  assert.equal(first.item.source.timestamp, "2:30");

  // Same type + text for the same video is not saved twice.
  const second = await testing.saveSelectedText("cozy corner", 150, "vid1");
  assert.equal(second.success, true);
  assert.equal(second.existing, true);

  const items = data.ytd_library;
  assert.ok(Array.isArray(items));
  assert.equal(items.length, 1);
});

test("saveSelectedText saves a word with phonetic and definitions from the API", async () => {
  const { testing, data, sandbox } = loadSidepanelStudyHelpers();
  sandbox.chrome.runtime.sendMessage = async (message) => {
    if (message.action === "lookupWord") {
      return {
        success: true,
        result: {
          phonetic: "/ˈkəʊzɪ/",
          definitions: [{ pos: "adj", en: "warm and comfortable", zh: "舒适的" }],
        },
      };
    }
    if (message.action === "translateWordZh") {
      return { success: true, translation: "舒适的" };
    }
    return {};
  };

  const result = await testing.saveSelectedText(" Cozy ", 0, "vid1");
  assert.equal(result.success, true);
  assert.equal(result.item.type, "word");
  assert.equal(result.item.word, "cozy");
  assert.equal(result.item.text, "Cozy");
  assert.equal(result.item.phonetic, "/ˈkəʊzɪ/");
  assert.equal(result.item.definitions.length, 1);
  assert.ok(result.item.zh && result.item.zh.length > 0);
  assert.equal(data.ytd_library.length, 1);
});

test("saveSelectedText stores a multi-clause selection as a sentence", async () => {
  const { testing, data, sandbox } = loadSidepanelStudyHelpers();
  sandbox.chrome.runtime.sendMessage = async (message) => {
    if (message.action === "translateWordZh") {
      return { success: true, translation: "我真的很喜欢这座城市里这个舒适的角落。" };
    }
    return {};
  };

  const text = "I really love this cozy corner of the city";
  const result = await testing.saveSelectedText(text, 75, "vid1");
  assert.equal(result.success, true);
  assert.equal(result.item.type, "sentence");
  assert.equal(result.item.zh, "我真的很喜欢这座城市里这个舒适的角落。");
  assert.equal(result.item.source.timestampSeconds, 75);
  assert.equal(data.ytd_library.length, 1);
});

// ============================================================
// PHASE B — mark already-saved words/phrases in the transcript
// ============================================================

test("findPhraseMatch locates the first saved phrase case-insensitively", () => {
  const { testing } = loadSidepanelStudyHelpers();
  const first = testing.findPhraseMatch("I love my Cozy Corner here", [
    "cozy corner",
  ]);
  assert.equal(first.start, 10);
  assert.equal(first.end, 21);
  assert.equal(first.phraseIndex, 0);
  const second = testing.findPhraseMatch("It was no big deal, honestly", [
    "no big deal",
    "honestly",
  ]);
  assert.equal(second.start, 7);
  assert.equal(second.end, 18);
  assert.equal(second.phraseIndex, 0);
  const third = testing.findPhraseMatch("I honestly love this", [
    "no big deal",
    "honestly",
  ]);
  assert.equal(third.start, 2);
  assert.equal(third.end, 10);
  assert.equal(third.phraseIndex, 1);
});

test("findPhraseMatch respects word boundaries", () => {
  const { testing } = loadSidepanelStudyHelpers();
  assert.equal(testing.findPhraseMatch("This is cozier", ["cozy"]), null);
  assert.equal(testing.findPhraseMatch("There they go", ["the"]), null);
  const table = testing.findPhraseMatch("on the table", ["the"]);
  assert.equal(table.start, 3);
  assert.equal(table.end, 6);
  const dont = testing.findPhraseMatch("Don't worry", ["don't"]);
  assert.equal(dont.start, 0);
  assert.equal(dont.end, 5);
});

test("findPhraseMatch returns null for empty or unmatched input", () => {
  const { testing } = loadSidepanelStudyHelpers();
  assert.equal(testing.findPhraseMatch("", ["cozy"]), null);
  assert.equal(testing.findPhraseMatch("  ", ["cozy"]), null);
  assert.equal(testing.findPhraseMatch(undefined, ["cozy"]), null);
  assert.equal(testing.findPhraseMatch("hello there", []), null);
  assert.equal(testing.findPhraseMatch("hello there", null), null);
  assert.equal(testing.findPhraseMatch("hello there", ["zzz"]), null);
});

test("buildSavedMarks extracts saved words and phrase text", () => {
  const { testing } = loadSidepanelStudyHelpers();
  const items = [
    { type: "word", word: "Cozy", text: "Cozy" },
    { type: "phrase", text: "cozy corner" },
    { type: "sentence", text: "A whole long sentence." },
    { type: "expression", text: "no big deal" },
    { type: "word", word: "" },
    { type: "phrase", text: "" },
  ];
  const marks = testing.buildSavedMarks(items);
  assert.equal(Object.prototype.toString.call(marks.words), "[object Set]");
  assert.ok(marks.words.has("cozy"));
  assert.ok(!marks.words.has("Cozy"));
  assert.equal(marks.words.size, 1);
  assert.deepEqual(Array.from(marks.phrases), ["cozy corner"]);
});

test("buildSavedMarks tolerates bad input", () => {
  const { testing } = loadSidepanelStudyHelpers();
  const marks = testing.buildSavedMarks(null);
  assert.equal(marks.words.size, 0);
  assert.equal(marks.phrases.length, 0);
  const empty = testing.buildSavedMarks([]);
  assert.equal(empty.words.size, 0);
  assert.equal(empty.phrases.length, 0);
});
