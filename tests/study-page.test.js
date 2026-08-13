const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

/**
 * Loads study.js in a sandbox that mirrors study.html's script order: real
 * settings.js, data/wordlists.js, library-store.js and exporters.js are
 * evaluated first, so YTD_SETTINGS / YTD_WORDLISTS / YTD_LIBRARY / YTD_EXPORTERS
 * resolve exactly as they do in the extension.
 */
function loadStudyHelpers() {
  const data = {};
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
      tabs: {
        create: async () => ({}),
        onUpdated: listeners,
        onActivated: listeners,
      },
    },
  };
  sandbox.globalThis = sandbox;
  for (const file of [
    "settings.js",
    "data/wordlists.js",
    "library-store.js",
    "exporters.js",
    "study.js",
  ]) {
    vm.runInNewContext(read(file), sandbox);
  }
  return { testing: sandbox.__YTD_STUDY_TESTING__, data, sandbox };
}

test("filterLibraryItems applies type, level, mastery, and query", () => {
  const { testing } = loadStudyHelpers();
  const items = [
    {
      id: "a",
      type: "word",
      level: "cet4",
      mastery: "pending",
      word: "abandon",
      text: "abandon the plan",
      zh: "放弃；抛弃",
    },
    {
      id: "b",
      type: "phrase",
      level: "",
      mastery: "learning",
      word: "break even",
      text: "break even",
      zh: "收支平衡",
    },
    {
      id: "c",
      type: "sentence",
      level: "",
      mastery: "mastered",
      word: "",
      text: "It's been a long day.",
      zh: "今天真漫长。",
    },
  ];

  assert.equal(testing.filterLibraryItems(items, {}).length, 3);
  assert.deepEqual(
    Array.from(testing.filterLibraryItems(items, { type: "word" }).map((i) => i.id)),
    ["a"],
  );
  assert.deepEqual(
    Array.from(testing.filterLibraryItems(items, { level: "cet4" }).map((i) => i.id)),
    ["a"],
  );
  assert.deepEqual(
    Array.from(testing.filterLibraryItems(items, { mastery: "pending" }).map((i) => i.id)),
    ["a"],
  );
  assert.deepEqual(
    Array.from(
      testing.filterLibraryItems(items, { mastery: "mastered" }).map((i) => i.id),
    ),
    ["c"],
  );
});

test("filterLibraryItems matches search against word, text, and Chinese gloss", () => {
  const { testing } = loadStudyHelpers();
  const items = [
    { id: "a", type: "word", word: "Breakdown", text: "Breakdown", zh: "崩溃" },
    { id: "b", type: "sentence", word: "", text: "I can't even.", zh: "我无语了。" },
  ];

  assert.deepEqual(
    Array.from(testing.filterLibraryItems(items, { query: "break" }).map((i) => i.id)),
    ["a"],
  );
  assert.deepEqual(
    Array.from(testing.filterLibraryItems(items, { query: "EVEN" }).map((i) => i.id)),
    ["b"],
  );
  assert.deepEqual(
    Array.from(testing.filterLibraryItems(items, { query: "崩溃" }).map((i) => i.id)),
    ["a"],
  );
  assert.deepEqual(
    Array.from(testing.filterLibraryItems(items, { query: "nope" }).map((i) => i.id)),
    [],
  );
});

test("matchesQuery trims, lowercases, and treats empty queries as match-all", () => {
  const { testing } = loadStudyHelpers();
  const item = { word: "Break", text: "break even", zh: "收支平衡" };
  assert.equal(testing.matchesQuery(item, "break"), true);
  assert.equal(testing.matchesQuery(item, "BREAK"), true);
  assert.equal(testing.matchesQuery(item, "  break  "), true);
  assert.equal(testing.matchesQuery(item, "收支"), true);
  assert.equal(testing.matchesQuery(item, ""), true);
  assert.equal(testing.matchesQuery(item, "xyz"), false);
  assert.equal(testing.matchesQuery({ word: "", text: "", zh: "" }, ""), true);
});

test("groupLibraryItemsByType buckets known types and drops the rest", () => {
  const { testing } = loadStudyHelpers();
  const groups = testing.groupLibraryItemsByType([
    { type: "word" },
    { type: "sentence" },
    { type: "phrase" },
    { type: "expression" },
    { type: "word" },
    { type: "mystery" },
  ]);
  assert.equal(groups.word.length, 2);
  assert.equal(groups.phrase.length, 1);
  assert.equal(groups.sentence.length, 1);
  assert.equal(groups.expression.length, 1);
});

test("escapeHtml neutralizes markup", () => {
  const { testing } = loadStudyHelpers();
  assert.equal(testing.escapeHtml('<a href="x">&'), "&lt;a href=&quot;x&quot;&gt;&amp;");
  assert.equal(testing.escapeHtml(""), "");
  assert.equal(testing.escapeHtml(null), "");
});

test("study helpers filter items written through the real library store", async () => {
  const { testing, sandbox } = loadStudyHelpers();
  const data = {};
  const store = sandbox.YTD_LIBRARY.createStore({
    get: async (key) => data[key],
    set: async (object) => Object.assign(data, object),
    remove: async (key) => {
      delete data[key];
    },
  });
  await store.addItem({
    type: "word",
    word: "abandon",
    text: "abandon the plan",
    zh: "放弃；抛弃",
    level: "cet4",
    mastery: "pending",
  });
  await store.addItem({
    type: "sentence",
    text: "I couldn't be happier.",
    zh: "我开心极了。",
    mastery: "learning",
  });
  await store.addItem({
    type: "phrase",
    word: "break even",
    text: "break even",
    zh: "收支平衡",
    mastery: "mastered",
  });

  const all = await store.getAll();
  assert.equal(all.length, 3);
  assert.deepEqual(
    Array.from(testing.filterLibraryItems(all, { type: "word" }).map((i) => i.word)),
    ["abandon"],
  );
  assert.deepEqual(
    Array.from(
      testing.filterLibraryItems(all, { mastery: "mastered" }).map((i) => i.word),
    ),
    ["break even"],
  );
  assert.deepEqual(
    Array.from(
      testing.filterLibraryItems(all, { query: "happier" }).map((i) => i.type),
    ),
    ["sentence"],
  );
  const groups = testing.groupLibraryItemsByType(all);
  assert.equal(groups.word.length, 1);
  assert.equal(groups.sentence.length, 1);
  assert.equal(groups.phrase.length, 1);
});
