const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const YTD_LIBRARY = require("../library-store.js");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

function createFakeTimers() {
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeout(callback, delay) {
      const id = nextId++;
      timers.set(id, { callback, delay, active: true });
      return id;
    },
    clearTimeout(id) {
      const timer = timers.get(id);
      if (timer) timer.active = false;
    },
    fireActive(delay) {
      const match = [...timers.entries()].find(
        ([, timer]) => timer.active && timer.delay === delay,
      );
      assert.ok(match, `Expected an active ${delay}ms timer`);
      match[1].active = false;
      match[1].callback();
    },
  };
}

/**
 * fetch shim that serves extension prompt files from disk, DeepSeek chat
 * completions, and the free dictionary API. Inspect `impl.calls` to assert on
 * which URLs were requested.
 */
function apiFetch({
  deepSeekBody = "{}",
  dictionaryBody = null,
  dictionaryStatus = 200,
  translationBody = null,
  translationStatus = 200,
} = {}) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    if (typeof url === "string" && url.startsWith("chrome-extension://")) {
      const fileName = url.split("/prompts/")[1];
      assert.ok(fileName, `unexpected chrome-extension URL: ${url}`);
      return { ok: true, text: async () => read(`prompts/${fileName}`) };
    }
    if (typeof url === "string" && url.includes("api.deepseek.com")) {
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: deepSeekBody } }],
        }),
      };
    }
    if (typeof url === "string" && url.includes("api.dictionaryapi.dev")) {
      if (dictionaryStatus === 404) {
        return { ok: true, status: 404, json: async () => ({}) };
      }
      if (dictionaryStatus !== 200) {
        return { ok: false, status: dictionaryStatus };
      }
      return { ok: true, status: 200, json: async () => dictionaryBody };
    }
    if (
      typeof url === "string" &&
      url.includes("api.mymemory.translated.net")
    ) {
      if (translationStatus !== 200) {
        return { ok: false, status: translationStatus };
      }
      return {
        ok: true,
        status: 200,
        json: async () => translationBody || { responseData: {} },
      };
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };
  impl.calls = calls;
  return impl;
}

/**
 * Loads background.js in a fresh VM sandbox with a full in-memory
 * chrome.storage.local, the real library-store module, and capture of the
 * onMessage listener. Returns the study testing export plus helpers.
 */
function loadStudyHelpers({
  settings = {
    provider: "deepseek",
    aiApiKey: "test-key",
    aiBaseUrl: "https://api.deepseek.com",
    aiModel: "deepseek-v4-flash",
    supadataApiKey: "",
  },
  fetchImpl,
  storageData = {},
  setTimeoutImpl = () => 0,
  clearTimeoutImpl = () => {},
  sendMessage = async () => ({}),
} = {}) {
  const data = { ytd_settings: settings, ...storageData };
  const storage = {
    data,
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
    setAccessLevel: () => Promise.resolve(),
  };
  const listeners = {};
  // background.js calls YTD_LIBRARY.store(), but the real module singleton's
  // defaultStorage() closes over Node's global `chrome`, which does not exist
  // here. Bind store() to the mock storage instead so library writes go
  // through the same in-memory object the test inspects.
  const sandboxLibrary = {
    store: () =>
      YTD_LIBRARY.createStore({
        get: (key) => storage.get(key).then((result) => result[key]),
        set: (object) => storage.set(object),
        remove: (key) => storage.remove(key),
      }),
  };
  const sandbox = {
    console,
    URL,
    TextDecoder,
    TextEncoder,
    fetch: fetchImpl,
    AbortController,
    setTimeout: setTimeoutImpl,
    clearTimeout: clearTimeoutImpl,
    importScripts() {},
    chrome: {
      storage: { local: storage },
      action: { onClicked: { addListener() {} } },
      sidePanel: {
        setPanelBehavior() {},
        setOptions: () => Promise.resolve(),
      },
      runtime: {
        onInstalled: { addListener() {} },
        onMessage: {
          addListener(listener) {
            listeners.message = listener;
          },
        },
        openOptionsPage() {},
        getURL: (resourcePath) => `chrome-extension://test/${resourcePath}`,
        sendMessage,
      },
      tabs: {
        onUpdated: { addListener() {} },
        onActivated: { addListener() {} },
      },
    },
    YTD_SETTINGS: {
      STORAGE_KEY: "ytd_settings",
      normalize: (value) => value,
      chatCompletionsUrl: () => "https://api.deepseek.com/chat/completions",
      canonicalYouTubeUrl: (videoId) =>
        `https://www.youtube.com/watch?v=${videoId}`,
    },
    YTD_LIBRARY: sandboxLibrary,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(read("background.js"), sandbox);
  return {
    testing: sandbox.__YTD_BACKGROUND_STUDY_TESTING__,
    data,
    listeners,
  };
}

test("lookupWord returns one common definition plus one from another part of speech", async () => {
  const fetchImpl = apiFetch({
    dictionaryBody: [
      {
        word: "abandon",
        phonetic: "/əˈbændən/",
        phonetics: [{ text: "/əˈbændən/" }],
        meanings: [
          {
            partOfSpeech: "verb",
            definitions: [
              { definition: "to leave something or someone completely" },
              { definition: "to stop doing something before it is finished" },
            ],
          },
          {
            partOfSpeech: "noun",
            definitions: [{ definition: "a lack of self-control" }],
          },
        ],
      },
    ],
  });
  const { testing } = loadStudyHelpers({ fetchImpl });
  const result = await testing.handleLookupWord("abandon");
  assert.equal(result.success, true);
  assert.equal(result.cached, undefined);
  assert.equal(result.result.word, "abandon");
  assert.equal(result.result.phonetic, "/əˈbændən/");
  assert.equal(result.result.definitions.length, 2);
  assert.equal(result.result.definitions[0].pos, "verb");
  assert.equal(result.result.definitions[0].en, "to leave something or someone completely");
  assert.equal(result.result.definitions[1].pos, "noun");
  assert.equal(result.result.definitions[1].en, "a lack of self-control");
  assert.equal(result.result.source, "api");
  assert.equal(fetchImpl.calls.length, 1);
});

test("lookupWord keeps only one definition when a word has one part of speech", async () => {
  const fetchImpl = apiFetch({
    dictionaryBody: [
      {
        word: "harbor",
        meanings: [
          {
            partOfSpeech: "noun",
            definitions: [
              { definition: "a safe place for boats" },
              { definition: "a place of shelter" },
            ],
          },
        ],
      },
    ],
  });
  const { testing } = loadStudyHelpers({ fetchImpl });
  const result = await testing.handleLookupWord("harbor");
  assert.equal(result.success, true);
  assert.equal(result.result.definitions.length, 1);
  assert.equal(result.result.definitions[0].pos, "noun");
  assert.equal(result.result.definitions[0].en, "a safe place for boats");
});

test("lookupWord skips duplicate meanings when picking a second part of speech", async () => {
  const fetchImpl = apiFetch({
    dictionaryBody: [
      {
        word: "split",
        meanings: [
          {
            partOfSpeech: "verb",
            definitions: [
              { definition: "to divide into parts" },
              { definition: "to separate" },
            ],
          },
          {
            partOfSpeech: "noun",
            definitions: [
              { definition: "to divide into parts" },
              { definition: "a division in a group" },
            ],
          },
        ],
      },
    ],
  });
  const { testing } = loadStudyHelpers({ fetchImpl });
  const result = await testing.handleLookupWord("split");
  assert.equal(result.result.definitions.length, 2);
  assert.equal(result.result.definitions[0].pos, "verb");
  assert.equal(result.result.definitions[1].pos, "noun");
  assert.equal(result.result.definitions[1].en, "a division in a group");
});

test("lookupWord reuses the cache without refetching", async () => {
  const fetchImpl = apiFetch({
    dictionaryBody: [{ word: "cache", phonetic: "/kæʃ/", meanings: [] }],
  });
  const { testing } = loadStudyHelpers({ fetchImpl });
  const first = await testing.handleLookupWord("cache");
  const second = await testing.handleLookupWord("cache");
  assert.equal(first.success, true);
  assert.equal(second.success, true);
  assert.equal(second.cached, true);
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(testing.WORD_LOOKUP_CACHE.size, 1);
});

test("lookupWord treats unknown words as an empty successful lookup", async () => {
  const fetchImpl = apiFetch({ dictionaryBody: null, dictionaryStatus: 404 });
  const { testing } = loadStudyHelpers({ fetchImpl });
  const result = await testing.handleLookupWord("zzzzqqqq");
  assert.equal(result.success, true);
  assert.equal(result.result.definitions.length, 0);
  assert.equal(result.result.source, "none");
  assert.equal(testing.lookupWordCacheGet("zzzzqqqq").source, "none");
});

test("lookupWord surfaces HTTP failures without caching", async () => {
  const fetchImpl = apiFetch({ dictionaryBody: null, dictionaryStatus: 500 });
  const { testing } = loadStudyHelpers({ fetchImpl });
  const result = await testing.handleLookupWord("boom");
  assert.equal(result.success, false);
  assert.equal(result.error, "LOOKUP_HTTP_500");
  assert.equal(testing.WORD_LOOKUP_CACHE.size, 0);
});

test("lookupWord times out when the dictionary stalls", async () => {
  const timers = createFakeTimers();
  const fetchImpl = async (url, { signal }) => {
    if (url.includes("api.dictionaryapi.dev")) {
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  const { testing } = loadStudyHelpers({
    fetchImpl,
    setTimeoutImpl: timers.setTimeout,
    clearTimeoutImpl: timers.clearTimeout,
  });
  const request = testing.handleLookupWord("stalled");
  timers.fireActive(testing.WORD_LOOKUP_TIMEOUT_MS);
  const result = await request;
  assert.equal(result.success, false);
  assert.equal(result.error, "LOOKUP_TIMEOUT");
});

test("lookupWord maps network failures to LOOKUP_NETWORK", async () => {
  const { testing } = loadStudyHelpers({
    fetchImpl: async (url) => {
      if (url.includes("api.dictionaryapi.dev")) throw new Error("offline");
      throw new Error(`Unexpected fetch: ${url}`);
    },
  });
  const result = await testing.handleLookupWord("offline");
  assert.equal(result.success, false);
  assert.equal(result.error, "LOOKUP_NETWORK");
});

test("lookupWord cache evicts the least recently used entry at the cap", async () => {
  const { testing } = loadStudyHelpers({
    fetchImpl: async () => {
      throw new Error("no fetch expected");
    },
  });
  const cap = testing.WORD_LOOKUP_CACHE_MAX;
  for (let i = 0; i < cap + 5; i++) {
    testing.lookupWordCacheSet(`w${i}`, { word: `w${i}` });
  }
  assert.equal(testing.WORD_LOOKUP_CACHE.size, cap);
  assert.equal(testing.WORD_LOOKUP_CACHE.has("w0"), false);
  assert.equal(testing.WORD_LOOKUP_CACHE.has(`w${cap + 4}`), true);
  assert.equal(testing.lookupWordCacheGet("w1"), undefined);
});

test("translateWordZh returns a Chinese translation and reuses the cache", async () => {
  const fetchImpl = apiFetch({
    translationBody: { responseData: { translatedText: "杂货店" } },
  });
  const { testing } = loadStudyHelpers({ fetchImpl });
  const first = await testing.handleTranslateWordZh("grocery");
  const second = await testing.handleTranslateWordZh("grocery");
  assert.equal(first.success, true);
  assert.equal(first.translation, "杂货店");
  assert.equal(second.success, true);
  assert.equal(second.translation, "杂货店");
  assert.equal(second.cached, true);
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(testing.WORD_ZH_CACHE.size, 1);
  assert.match(fetchImpl.calls[0], /api\.mymemory\.translated\.net/);
  assert.match(fetchImpl.calls[0], /langpair=en%7Czh-CN/);
});

test("translateWordZh rejects empty or self-echo translations without caching", async () => {
  const fetchImpl = apiFetch({
    translationBody: { responseData: { translatedText: "grocery" } },
  });
  const { testing } = loadStudyHelpers({ fetchImpl });
  const result = await testing.handleTranslateWordZh("grocery");
  assert.equal(result.success, false);
  assert.equal(result.error, "TRANSLATE_EMPTY");
  assert.equal(testing.WORD_ZH_CACHE.size, 0);
});

test("translateWordZh surfaces HTTP failures without caching", async () => {
  const fetchImpl = apiFetch({ translationStatus: 429 });
  const { testing } = loadStudyHelpers({ fetchImpl });
  const result = await testing.handleTranslateWordZh("grocery");
  assert.equal(result.success, false);
  assert.equal(result.error, "TRANSLATE_HTTP_429");
  assert.equal(testing.WORD_ZH_CACHE.size, 0);
});

test("translateWordZh times out when the translator stalls", async () => {
  const timers = createFakeTimers();
  const fetchImpl = async (url, { signal }) => {
    if (url.includes("api.mymemory.translated.net")) {
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  const { testing } = loadStudyHelpers({
    fetchImpl,
    setTimeoutImpl: timers.setTimeout,
    clearTimeoutImpl: timers.clearTimeout,
  });
  const request = testing.handleTranslateWordZh("stalled");
  timers.fireActive(testing.WORD_ZH_TIMEOUT_MS);
  const result = await request;
  assert.equal(result.success, false);
  assert.equal(result.error, "TRANSLATE_TIMEOUT");
});

test("translateWordZh maps network failures to TRANSLATE_NETWORK", async () => {
  const { testing } = loadStudyHelpers({
    fetchImpl: async (url) => {
      if (url.includes("api.mymemory.translated.net")) {
        throw new Error("offline");
      }
      throw new Error(`Unexpected fetch: ${url}`);
    },
  });
  const result = await testing.handleTranslateWordZh("offline");
  assert.equal(result.success, false);
  assert.equal(result.error, "TRANSLATE_NETWORK");
});

test("translateWordZh cache evicts at the cap", async () => {
  const { testing } = loadStudyHelpers({
    fetchImpl: async () => {
      throw new Error("no fetch expected");
    },
  });
  const cap = testing.WORD_ZH_CACHE_MAX;
  for (let i = 0; i < cap + 5; i++) {
    testing.translateWordZhCacheSet(`w${i}`, `中文${i}`);
  }
  assert.equal(testing.WORD_ZH_CACHE.size, cap);
  assert.equal(testing.WORD_ZH_CACHE.has("w0"), false);
  assert.equal(testing.WORD_ZH_CACHE.has(`w${cap + 4}`), true);
});

test("deepDiveWord returns a whitelisted learner explanation", async () => {
  const fetchImpl = apiFetch({
    deepSeekBody: JSON.stringify({
      meaning: "在这里表示「要走人了」",
      collocations: ["gonna head out", "gonna grab"],
      tone: "轻松随意",
      register: "口语",
      example: "I'm gonna head out now.",
      why: "母语者用 gonna 让语气更放松",
    }),
    dictionaryBody: [],
  });
  const { testing } = loadStudyHelpers({ fetchImpl });
  const result = await testing.handleDeepDiveWord(
    "gonna",
    "I'm gonna head out.",
    "Vlog",
  );
  assert.equal(result.success, true);
  assert.equal(result.deepDive.meaning, "在这里表示「要走人了」");
  assert.deepEqual(
    Array.from(result.deepDive.collocations),
    ["gonna head out", "gonna grab"],
  );
  assert.equal(result.deepDive.register, "口语");
  assert.equal(result.deepDive.example, "I'm gonna head out now.");
  assert.ok(fetchImpl.calls.some((url) => url.includes("deep-dive.md")));
});

test("studySentence returns a normalized study note", async () => {
  const fetchImpl = apiFetch({
    deepSeekBody: JSON.stringify({
      structure: "主语 + be + not + 比较级 + of",
      meaning: "表示某事并没有那么严重",
      tone: "淡化强调",
      alternatives: ["It isn't that bad.", "It's totally fine."],
      rewrite: "My commute isn't that big of a deal.",
    }),
    dictionaryBody: [],
  });
  const { testing } = loadStudyHelpers({ fetchImpl });
  const result = await testing.handleStudySentence(
    "It's not that big of a deal.",
    "Vlog",
  );
  assert.equal(result.success, true);
  assert.equal(result.studyNote.structure.startsWith("主语"), true);
  assert.deepEqual(
    Array.from(result.studyNote.alternatives),
    ["It isn't that bad.", "It's totally fine."],
  );
  assert.equal(result.studyNote.rewrite, "My commute isn't that big of a deal.");
  assert.ok(fetchImpl.calls.some((url) => url.includes("study-sentence.md")));
});

test("expression snapshot keeps only transcript-backed timestamps", async () => {
  const transcript =
    "[0:00] Welcome back everyone.\n" +
    "[1:30] It was no big deal, honestly.\n" +
    "[2:45] I'm gonna head out and grab some food.";
  const fetchImpl = apiFetch({
    deepSeekBody: JSON.stringify({
      expressions: [
        {
          expression: "no big deal",
          meaning: "不是什么大事",
          context: "It was no big deal, honestly.",
          timestampSeconds: 90,
          timestamp: "1:30",
        },
        {
          expression: "no big deal",
          meaning: "重复条目",
          context: "dup",
          timestampSeconds: 90,
          timestamp: "1:30",
        },
        {
          expression: "gonna head out",
          meaning: "要走人了",
          context: "I'm gonna head out and grab some food.",
          timestampSeconds: 164,
          timestamp: "2:44",
        },
        {
          expression: "hallucinated",
          meaning: "伪造",
          context: "Never in the transcript.",
          timestampSeconds: 9999,
          timestamp: "166:39",
        },
        {
          expression: "notimestamp",
          meaning: "无时间戳",
          context: "something",
          timestampSeconds: "not-a-number",
        },
      ],
    }),
    dictionaryBody: [],
  });
  const { testing } = loadStudyHelpers({ fetchImpl });
  const result = await testing.handleGenerateExpressionSnapshot(
    transcript,
    "Vlog",
  );
  assert.equal(result.success, true);
  assert.deepEqual(
    Array.from(result.expressions.map((e) => e.expression)),
    ["no big deal", "gonna head out"],
  );
  assert.equal(result.expressions[1].timestamp, "2:45");
  assert.equal(result.expressions[1].timestampSeconds, 165);
  assert.ok(fetchImpl.calls.some((url) => url.includes("expression-snapshot.md")));
});

test("expression snapshot caps the list at the configured maximum", async () => {
  const transcript = Array.from(
    { length: 34 },
    (_, i) => `[0:${String(i).padStart(2, "0")}] Line ${i} here.`,
  ).join("\n");
  const expressions = Array.from({ length: 34 }, (_, i) => ({
    expression: `expr ${i}`,
    meaning: `含义${i}`,
    context: `Line ${i} here.`,
    timestampSeconds: i,
    timestamp: `0:${String(i).padStart(2, "0")}`,
  }));
  const fetchImpl = apiFetch({
    deepSeekBody: JSON.stringify({ expressions }),
    dictionaryBody: [],
  });
  const { testing } = loadStudyHelpers({ fetchImpl });
  const result = await testing.handleGenerateExpressionSnapshot(
    transcript,
    "Vlog",
  );
  assert.equal(result.success, true);
  assert.equal(result.expressions.length, testing.EXPRESSION_SNAPSHOT_MAX);
  assert.equal(testing.EXPRESSION_SNAPSHOT_MAX, 30);
});

test("normalizeTopicExtension whitelists topic words, phrases, and expressions", () => {
  const { testing } = loadStudyHelpers();
  const ext = testing.normalizeTopicExtension({
    topic: "旅行",
    topicEn: "travel",
    words: [
      { word: "itinerary", phonetic: "/aɪˈtɪnərəri/", zh: "行程" },
      { word: "", phonetic: "/x/", zh: "无词" },
      { word: "packed", zh: "挤满的" },
      42,
    ],
    phrases: [
      { phrase: "off the beaten path", zh: "小众路线" },
      { phrase: "", zh: "空" },
    ],
    expressions: [
      {
        expression: "I'll go with your pick.",
        zh: "听你的。",
        context: "点菜时",
      },
    ],
  });
  assert.equal(ext.topic, "旅行");
  assert.equal(ext.topicEn, "travel");
  assert.equal(ext.words.length, 2);
  assert.equal(ext.words[0].phonetic, "/aɪˈtɪnərəri/");
  assert.equal(ext.words[1].zh, "挤满的");
  assert.equal(ext.words[1].phonetic, "");
  assert.equal(ext.phrases.length, 1);
  assert.equal(ext.phrases[0].phrase, "off the beaten path");
  assert.equal(ext.expressions.length, 1);
  assert.equal(ext.expressions[0].zh, "听你的。");
});

test("normalizeTopicExtension returns null when nothing is usable", () => {
  const { testing } = loadStudyHelpers();
  assert.equal(testing.normalizeTopicExtension(null), null);
  assert.equal(testing.normalizeTopicExtension({}), null);
  assert.equal(testing.normalizeTopicExtension({ words: [] }), null);
  assert.equal(testing.normalizeTopicExtension({ words: [{ word: "" }] }), null);
});

test("topic extension generates grouped words, phrases, and expressions", async () => {
  const fetchImpl = apiFetch({
    deepSeekBody: JSON.stringify({
      topic: "旅行",
      topicEn: "travel",
      words: [
        { word: "itinerary", phonetic: "/aɪˈtɪnərəri/", zh: "行程" },
      ],
      phrases: [{ phrase: "off the beaten path", zh: "小众路线" }],
      expressions: [
        { expression: "I'll go with your pick.", zh: "听你的。" },
      ],
    }),
    dictionaryBody: [],
  });
  const { testing } = loadStudyHelpers({ fetchImpl });
  const transcript =
    "[0:00] Welcome to my travel vlog.\n[1:00] Let's plan the itinerary.";
  const result = await testing.handleGenerateTopicExtension(
    transcript,
    "Trip Vlog",
    "Channel",
  );
  assert.equal(result.success, true);
  assert.equal(result.topicExtension.topic, "旅行");
  assert.equal(result.topicExtension.words[0].word, "itinerary");
  assert.equal(
    result.topicExtension.phrases[0].phrase,
    "off the beaten path",
  );
  assert.equal(
    result.topicExtension.expressions[0].expression,
    "I'll go with your pick.",
  );
  assert.ok(
    fetchImpl.calls.some((url) => url.includes("topic-extension.md")),
  );
});

test("expression snapshot rejects an empty transcript before any AI call", async () => {
  const { testing } = loadStudyHelpers({
    fetchImpl: async () => {
      throw new Error("should not fetch");
    },
  });
  const result = await testing.handleGenerateExpressionSnapshot("   ", "Vlog");
  assert.equal(result.success, false);
  assert.equal(result.error, "EMPTY_TRANSCRIPT");
});

test("AI study handlers require a configured API key", async () => {
  const { testing } = loadStudyHelpers({
    settings: {
      provider: "deepseek",
      aiApiKey: "",
      aiBaseUrl: "https://api.deepseek.com",
      aiModel: "deepseek-v4-flash",
      supadataApiKey: "",
    },
    fetchImpl: async () => {
      throw new Error("should not fetch");
    },
  });
  assert.equal(
    (await testing.handleDeepDiveWord("gonna", "sentence", "v")).error,
    "NO_AI_KEY",
  );
  assert.equal((await testing.handleStudySentence("sentence", "v")).error, "NO_AI_KEY");
  assert.equal(
    (await testing.handleGenerateExpressionSnapshot("[0:00] hi", "v")).error,
    "NO_AI_KEY",
  );
});

test("saveNote stores a sentence item in the library and broadcasts", async () => {
  const broadcasts = [];
  const storageData = {
    digest_vid1: {
      transcript: [{ start: 120, duration: 5, text: "It was no big deal, honestly." }],
    },
  };
  const fetchImpl = apiFetch({
    deepSeekBody: JSON.stringify({ quote: "It was no big deal, honestly." }),
    dictionaryBody: [],
  });
  const { testing, data } = loadStudyHelpers({
    storageData,
    fetchImpl,
    sendMessage: async (message) => {
      broadcasts.push(message);
    },
  });

  const result = await testing.handleSaveNote("vid1", 121, "My Vlog", "Chan");
  assert.equal(result.success, true);
  assert.equal(result.note.text, "It was no big deal, honestly.");
  assert.equal(result.note.videoId, "vid1");
  assert.equal(result.note.timestamp, "2:01");
  assert.equal(result.note.timestampSeconds, 121);
  assert.equal(
    result.note.timestampedUrl,
    "https://www.youtube.com/watch?v=vid1&t=121s",
  );

  const saved = data[YTD_LIBRARY.STORAGE_KEY];
  assert.equal(saved.length, 1);
  assert.equal(saved[0].type, "sentence");
  assert.equal(saved[0].text, "It was no big deal, honestly.");
  assert.equal(saved[0].source.videoId, "vid1");
  assert.equal(saved[0].source.timestampSeconds, 121);
  assert.equal(saved[0].mastery, "pending");

  const actions = broadcasts.map((b) => b.action);
  assert.ok(actions.includes("noteSaved"));
  assert.ok(actions.includes("libraryItemSaved"));
  const savedItem = broadcasts.find((b) => b.action === "libraryItemSaved").item;
  assert.equal(savedItem.text, "It was no big deal, honestly.");
});

test("getNotes reads library sentences in the legacy note shape", async () => {
  const item = {
    id: "lib_abc",
    type: "sentence",
    text: "Saved sentence.",
    source: {
      videoId: "vid1",
      videoTitle: "My Vlog",
      channelName: "Chan",
      timestampSeconds: 30,
      timestamp: "0:30",
      timestampedUrl: "https://www.youtube.com/watch?v=vid1&t=30s",
    },
    createdAt: 1000,
  };
  const { testing } = loadStudyHelpers({
    storageData: {
      [YTD_LIBRARY.STORAGE_KEY]: [
        item,
        {
          id: "lib_word",
          type: "word",
          word: "abandon",
          text: "abandon",
          source: { videoId: "vid1" },
        },
      ],
    },
  });

  const all = await testing.handleGetNotes();
  assert.equal(all.success, true);
  assert.equal(all.notes.length, 1);
  assert.equal(all.notes[0].id, "lib_abc");
  assert.equal(all.notes[0].videoTitle, "My Vlog");
  assert.equal(all.notes[0].timestampSeconds, 30);

  const other = await testing.handleGetNotes("vid2");
  assert.equal(other.notes.length, 0);
});

test("deleteNote removes the library item", async () => {
  const { testing, data } = loadStudyHelpers({
    storageData: {
      [YTD_LIBRARY.STORAGE_KEY]: [
        { id: "lib_x", type: "sentence", text: "x", source: { videoId: "v" } },
      ],
    },
  });
  const result = await testing.handleDeleteNote("lib_x");
  assert.equal(result.success, true);
  assert.equal(data[YTD_LIBRARY.STORAGE_KEY].length, 0);
});

test("background routes the four new learning actions", async () => {
  const fetchImpl = apiFetch({
    deepSeekBody: JSON.stringify({
      meaning: "含义",
      collocations: [],
      tone: "语气",
      register: "口语",
      example: "Ex.",
      why: "为什么",
    }),
    dictionaryBody: [{ word: "gonna", phonetic: "/ˈɡɒnə/", meanings: [] }],
  });
  const { listeners } = loadStudyHelpers({ fetchImpl });
  const dispatch = (message) =>
    new Promise((resolve) => listeners.message(message, {}, resolve));

  const lookup = await dispatch({ action: "lookupWord", word: "gonna" });
  assert.equal(lookup.success, true);
  assert.equal(lookup.result.word, "gonna");

  const deepDive = await dispatch({
    action: "deepDiveWord",
    word: "gonna",
    sentence: "I'm gonna go.",
    videoTitle: "Vlog",
  });
  assert.equal(deepDive.success, true);
  assert.equal(deepDive.deepDive.meaning, "含义");

  const study = await dispatch({
    action: "studySentence",
    sentence: "I'm gonna go.",
    videoTitle: "Vlog",
  });
  assert.equal(study.success, true);

  const snapshot = await dispatch({
    action: "generateExpressionSnapshot",
    transcriptText: "[0:00] I'm gonna go.",
    videoTitle: "Vlog",
  });
  assert.equal(snapshot.success, true);
});

test("legacy notes migrate into the library on worker start", async () => {
  const { data } = loadStudyHelpers({
    storageData: {
      ytd_notes: [
        {
          id: "n1",
          videoId: "vid1",
          videoTitle: "Old Vlog",
          channelName: "Chan",
          timestampSeconds: 5,
          timestamp: "0:05",
          timestampedUrl: "https://www.youtube.com/watch?v=vid1&t=5s",
          text: "Legacy note.",
          rawText: "Legacy note.",
          createdAt: 1000,
        },
      ],
    },
  });
  // Worker-start migration is fire-and-forget; flush its microtask chain
  // before asserting on the result.
  await new Promise((resolve) => setImmediate(resolve));
  const items = data[YTD_LIBRARY.STORAGE_KEY];
  assert.equal(items.length, 1);
  assert.equal(items[0].type, "sentence");
  assert.equal(items[0].text, "Legacy note.");
  assert.equal(items[0].source.videoId, "vid1");
  assert.equal(data.ytd_notes, undefined);
  assert.equal(data[YTD_LIBRARY.META_KEY].migratedFromNotes, true);
});
