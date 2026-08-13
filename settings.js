/**
 * Shared, non-secret configuration helpers.
 *
 * API keys are stored in chrome.storage.local by options.js. This file contains
 * defaults and validation only, so it is safe to publish.
 */
var YTD_SETTINGS = (() => {
  const STORAGE_KEY = "ytd_settings";
  const EXAM_VALUES = ["ielts", "cet6", "cet4", "spoken"];
  const LEVEL_VALUES = ["cet4", "cet6", "ielts", "spoken"];
  const DISPLAY_KEYS = [
    "phonetic",
    "partOfSpeech",
    "collocations",
    "exampleSentences",
  ];
  const DEFAULTS = Object.freeze({
    provider: "deepseek",
    aiApiKey: "",
    aiBaseUrl: "https://api.deepseek.com",
    aiModel: "deepseek-v4-flash",
    supadataApiKey: "",
    targetExam: "ielts",
    difficulty: [...LEVEL_VALUES],
    highlightNonBasic: true,
    display: Object.freeze({
      phonetic: true,
      partOfSpeech: true,
      collocations: true,
      exampleSentences: true,
    }),
  });

  function isLegacyCustom(input) {
    return !!input && input.provider === "custom";
  }

  function normalizeDifficulty(input) {
    if (!Array.isArray(input) || !input.length) {
      return [...DEFAULTS.difficulty];
    }
    const filtered = input.filter((value) => LEVEL_VALUES.includes(value));
    return filtered.length ? filtered : [...DEFAULTS.difficulty];
  }

  function normalizeDisplay(input) {
    const display = { ...DEFAULTS.display };
    if (input && typeof input === "object") {
      for (const key of DISPLAY_KEYS) {
        if (typeof input[key] === "boolean") {
          display[key] = input[key];
        }
      }
    }
    return display;
  }

  function normalize(input = {}) {
    return {
      provider: DEFAULTS.provider,
      aiApiKey: isLegacyCustom(input)
        ? ""
        : typeof input.aiApiKey === "string"
          ? input.aiApiKey.trim()
          : "",
      aiBaseUrl: DEFAULTS.aiBaseUrl,
      aiModel: DEFAULTS.aiModel,
      supadataApiKey:
        typeof input.supadataApiKey === "string"
          ? input.supadataApiKey.trim()
          : "",
      targetExam: EXAM_VALUES.includes(input.targetExam)
        ? input.targetExam
        : DEFAULTS.targetExam,
      difficulty: normalizeDifficulty(input.difficulty),
      highlightNonBasic:
        typeof input.highlightNonBasic === "boolean"
          ? input.highlightNonBasic
          : DEFAULTS.highlightNonBasic,
      display: normalizeDisplay(input.display),
    };
  }

  function migrateLegacyCustom(input = {}) {
    return {
      settings: normalize(input),
      migrated: isLegacyCustom(input),
    };
  }

  function chatCompletionsUrl() {
    return `${DEFAULTS.aiBaseUrl}/chat/completions`;
  }

  function canonicalYouTubeUrl(videoId) {
    const normalized = String(videoId || "").trim();
    if (!/^[A-Za-z0-9_-]{6,20}$/.test(normalized)) {
      throw new Error("Invalid YouTube video ID.");
    }
    return `https://www.youtube.com/watch?v=${normalized}`;
  }

  return {
    STORAGE_KEY,
    DEFAULTS,
    isLegacyCustom,
    normalize,
    migrateLegacyCustom,
    chatCompletionsUrl,
    canonicalYouTubeUrl,
  };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = YTD_SETTINGS;
}
