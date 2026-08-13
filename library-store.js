/**
 * Unified learning library store.
 *
 * Owns the persistent `ytd_library` key in chrome.storage.local. Unlike the
 * digest cache (20-video / 30-day eviction) this store is never auto-evicted
 * beyond its own item cap, so saved words/phrases/sentences survive.
 *
 * Browser pages call YTD_LIBRARY.store(); tests call YTD_LIBRARY.createStore()
 * with a fake storage adapter. The module defines a global for extension pages
 * and also exports CommonJS so `node:test` can require it.
 */
var YTD_LIBRARY = (() => {
  const STORAGE_KEY = "ytd_library";
  const META_KEY = "ytd_library_meta";
  const NOTES_KEY = "ytd_notes";
  const MAX_ITEMS = 2000;
  const TYPE_VALUES = ["word", "phrase", "sentence", "expression"];
  const MASTERY_VALUES = ["pending", "learning", "mastered"];
  const LEVEL_VALUES = ["cet4", "cet6", "ielts", "spoken", ""];

  let idCounter = 0;

  function createId() {
    idCounter = (idCounter + 1) % 46656;
    const suffix = `${Date.now().toString(36)}${idCounter.toString(36)}`;
    return `lib_${suffix}_${Math.floor(Math.random() * 46656).toString(36)}`;
  }

  function normalizeSource(input) {
    if (!input || typeof input !== "object") return null;
    const source = {
      videoId: typeof input.videoId === "string" ? input.videoId : "",
      videoTitle: typeof input.videoTitle === "string" ? input.videoTitle : "",
      channelName:
        typeof input.channelName === "string" ? input.channelName : "",
      timestampSeconds: Number.isFinite(input.timestampSeconds)
        ? Math.max(0, Math.floor(input.timestampSeconds))
        : 0,
      timestamp: typeof input.timestamp === "string" ? input.timestamp : "",
      timestampedUrl:
        typeof input.timestampedUrl === "string" ? input.timestampedUrl : "",
    };
    return source.videoId ? source : null;
  }

  function normalizeItem(input = {}, now = Date.now()) {
    const type = TYPE_VALUES.includes(input.type) ? input.type : "word";
    const text = typeof input.text === "string" ? input.text.trim() : "";
    const word =
      typeof input.word === "string"
        ? input.word.trim()
        : type === "word"
          ? text.split(/\s+/)[0] || ""
          : "";
    return {
      id:
        typeof input.id === "string" && input.id ? input.id : createId(),
      type,
      word,
      text,
      zh: typeof input.zh === "string" ? input.zh : "",
      level: LEVEL_VALUES.includes(input.level) ? input.level : "",
      mastery: MASTERY_VALUES.includes(input.mastery)
        ? input.mastery
        : "pending",
      createdAt: Number.isFinite(input.createdAt) ? input.createdAt : now,
      updatedAt: Number.isFinite(input.updatedAt) ? input.updatedAt : now,
      phonetic: typeof input.phonetic === "string" ? input.phonetic : "",
      definitions: Array.isArray(input.definitions) ? input.definitions : [],
      studyNote: input.studyNote || null,
      deepDive: input.deepDive || null,
      source: normalizeSource(input.source),
    };
  }

  /**
   * Items to evict when `excess` slots must be freed. Prefers the oldest
   * `pending` items, then the oldest items overall, so learned items survive.
   * `items` is newest-first.
   */
  function evictionCandidates(items, excess) {
    if (!(excess > 0)) return [];
    const oldestFirst = [...items].reverse();
    const picked = [];
    const add = (item) => {
      if (picked.length < excess) picked.push(item);
    };
    for (const item of oldestFirst) {
      if (item.mastery === "pending") add(item);
    }
    for (const item of oldestFirst) {
      if (picked.length < excess && !picked.includes(item)) add(item);
    }
    return picked;
  }

  function defaultStorage() {
    return {
      get: (key) => chrome.storage.local.get(key).then((result) => result[key]),
      set: (object) => chrome.storage.local.set(object),
      remove: (key) => chrome.storage.local.remove(key),
    };
  }

  function createStore(storage) {
    async function getAll() {
      const items = await storage.get(STORAGE_KEY);
      return Array.isArray(items) ? items.map((it) => normalizeItem(it)) : [];
    }

    async function saveAll(items) {
      await storage.set({ [STORAGE_KEY]: items });
    }

    async function addItem(input, now = Date.now()) {
      const items = await getAll();
      const item = normalizeItem(input, now);
      items.unshift(item);
      const evicted = evictionCandidates(items, items.length - MAX_ITEMS);
      const kept = items.filter((it) => !evicted.includes(it));
      await saveAll(kept);
      return { item, evicted };
    }

    async function updateItem(id, patch, now = Date.now()) {
      const items = await getAll();
      const index = items.findIndex((it) => it.id === id);
      if (index === -1) return null;
      const merged = normalizeItem(
        {
          ...items[index],
          ...patch,
          id,
          createdAt: items[index].createdAt,
          updatedAt: now,
        },
        now,
      );
      items[index] = merged;
      await saveAll(items);
      return merged;
    }

    async function removeItem(id) {
      const items = await getAll();
      const kept = items.filter((it) => it.id !== id);
      if (kept.length === items.length) return false;
      await saveAll(kept);
      return true;
    }

    async function getByVideo(videoId) {
      const items = await getAll();
      return items.filter(
        (it) => it.source && it.source.videoId === videoId,
      );
    }

    async function getCount() {
      return (await getAll()).length;
    }

    async function clear() {
      await storage.remove(STORAGE_KEY);
    }

    /** One-time migration of the legacy ytd_notes list into the library. */
    async function migrateFromNotes(now = Date.now()) {
      const meta = (await storage.get(META_KEY)) || {};
      if (meta.migratedFromNotes) return { migrated: false, count: 0 };
      const notes = (await storage.get(NOTES_KEY)) || [];
      const converted = (Array.isArray(notes) ? notes : [])
        .filter((note) => note && typeof note === "object")
        .map((note) =>
          normalizeItem(
            {
              type: "sentence",
              text: note.text || note.rawText || "",
              source: {
                videoId: note.videoId,
                videoTitle: note.videoTitle,
                channelName: note.channelName,
                timestampSeconds: note.timestampSeconds,
                timestamp: note.timestamp,
                timestampedUrl: note.timestampedUrl,
              },
              createdAt: note.createdAt,
            },
            now,
          ),
        );
      const existing = await getAll();
      const combined = [...converted, ...existing];
      const evicted = evictionCandidates(
        combined,
        combined.length - MAX_ITEMS,
      );
      const kept = combined.filter((it) => !evicted.includes(it));
      await saveAll(kept);
      if (converted.length > 0) await storage.remove(NOTES_KEY);
      await storage.set({
        [META_KEY]: { schemaVersion: 1, migratedFromNotes: true },
      });
      return { migrated: true, count: converted.length };
    }

    return {
      getAll,
      addItem,
      updateItem,
      removeItem,
      getByVideo,
      getCount,
      clear,
      migrateFromNotes,
    };
  }

  let singleton = null;
  function store() {
    if (!singleton) singleton = createStore(defaultStorage());
    return singleton;
  }

  return {
    createStore,
    store,
    STORAGE_KEY,
    META_KEY,
    NOTES_KEY,
    MAX_ITEMS,
    TYPE_VALUES,
    MASTERY_VALUES,
    LEVEL_VALUES,
    normalizeItem,
    normalizeSource,
    evictionCandidates,
  };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = YTD_LIBRARY;
}
