const test = require("node:test");
const assert = require("node:assert/strict");

const YTD_LIBRARY = require("../library-store.js");

function makeStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    get: async (key) => (key in data ? data[key] : undefined),
    set: async (object) => Object.assign(data, object),
    remove: async (key) => {
      delete data[key];
    },
  };
}

function makeItem(overrides = {}) {
  return {
    type: "word",
    word: "abandon",
    text: "They had to abandon the project.",
    zh: "放弃",
    level: "cet4",
    mastery: "pending",
    source: {
      videoId: "vid1",
      videoTitle: "My Vlog",
      channelName: "Channel",
      timestampSeconds: 155,
      timestamp: "2:35",
      timestampedUrl: "https://www.youtube.com/watch?v=vid1&t=155s",
    },
    ...overrides,
  };
}

test("addItem stores newest first and normalizes fields", async () => {
  const storage = makeStorage();
  const store = YTD_LIBRARY.createStore(storage);
  const first = await store.addItem(makeItem({ word: "one" }));
  const second = await store.addItem(makeItem({ word: "two" }));

  const items = await store.getAll();
  assert.equal(items.length, 2);
  assert.equal(items[0].word, "two");
  assert.equal(items[1].word, "one");
  assert.equal(items[0].mastery, "pending");
  assert.equal(items[0].level, "cet4");
  assert.match(items[0].id, /^lib_/);
  assert.equal(first.evicted.length, 0);
  assert.equal(second.item.source.videoTitle, "My Vlog");
});

test("invalid type and mastery fall back to defaults", async () => {
  const store = YTD_LIBRARY.createStore(makeStorage());
  const { item } = await store.addItem(
    makeItem({ type: "nonsense", mastery: "nonsense" }),
  );
  assert.equal(item.type, "word");
  assert.equal(item.mastery, "pending");
});

test("updateItem changes fields and bumps updatedAt without losing createdAt", async () => {
  const store = YTD_LIBRARY.createStore(makeStorage());
  const { item } = await store.addItem(makeItem());
  const now = item.createdAt + 5000;
  const updated = await store.updateItem(
    item.id,
    { mastery: "mastered", deepDive: { meaning: "ok" } },
    now,
  );
  assert.equal(updated.mastery, "mastered");
  assert.equal(updated.updatedAt, now);
  assert.equal(updated.createdAt, item.createdAt);
  assert.deepEqual(updated.deepDive, { meaning: "ok" });
  assert.equal(await store.updateItem("missing-id", { mastery: "learning" }), null);
});

test("removeItem deletes by id and reports whether it existed", async () => {
  const store = YTD_LIBRARY.createStore(makeStorage());
  const { item } = await store.addItem(makeItem());
  assert.equal(await store.removeItem(item.id), true);
  assert.equal(await store.removeItem(item.id), false);
  assert.equal((await store.getAll()).length, 0);
});

test("getByVideo filters by source video id", async () => {
  const store = YTD_LIBRARY.createStore(makeStorage());
  await store.addItem(makeItem({ word: "a", source: { ...makeItem().source, videoId: "v1" } }));
  await store.addItem(makeItem({ word: "b", source: { ...makeItem().source, videoId: "v2" } }));
  const v1 = await store.getByVideo("v1");
  assert.equal(v1.length, 1);
  assert.equal(v1[0].word, "a");
});

test("eviction prefers oldest pending items over learned items", () => {
  const items = [
    { id: "a", mastery: "pending" },
    { id: "b", mastery: "pending" },
    { id: "c", mastery: "mastered" },
    { id: "d", mastery: "learning" },
  ];
  // items are newest-first: a is newest, d is oldest. Oldest pending evict first.
  const evicted = YTD_LIBRARY.evictionCandidates(items, 2);
  assert.deepEqual(
    evicted.map((it) => it.id),
    ["b", "a"],
  );
  const evictedOne = YTD_LIBRARY.evictionCandidates(items, 1);
  assert.equal(evictedOne[0].id, "b");
});

test("addItem evicts past the cap, keeping learned items first", async () => {
  const existing = Array.from({ length: YTD_LIBRARY.MAX_ITEMS }, (_, i) => ({
    id: `x${i}`,
    type: "word",
    word: `w${i}`,
    text: `w${i}`,
    mastery: "pending",
  }));
  existing[0].mastery = "mastered"; // newest item is learned
  const storage = makeStorage({ [YTD_LIBRARY.STORAGE_KEY]: existing });
  const store = YTD_LIBRARY.createStore(storage);
  const { evicted } = await store.addItem(makeItem({ word: "new" }));

  assert.equal(evicted.length, 1);
  assert.equal(evicted[0].id, "x1999"); // oldest pending evicted, newest learned survives
  const items = await store.getAll();
  assert.equal(items.length, YTD_LIBRARY.MAX_ITEMS);
  assert.equal(items[0].word, "new");
  assert.ok(items.some((it) => it.id === "x0"));
});

test("migrateFromNotes converts notes once and removes the legacy key", async () => {
  const storage = makeStorage({
    ytd_notes: [
      {
        id: "n1",
        videoId: "vid1",
        videoTitle: "Vlog",
        channelName: "Chan",
        timestampSeconds: 120,
        timestamp: "2:00",
        timestampedUrl: "https://www.youtube.com/watch?v=vid1&t=120s",
        text: "This is a saved note.",
        rawText: "This is a saved note.",
        createdAt: 1000,
      },
    ],
  });
  const store = YTD_LIBRARY.createStore(storage);
  const result = await store.migrateFromNotes(2000);
  assert.equal(result.migrated, true);
  assert.equal(result.count, 1);

  const items = await store.getAll();
  assert.equal(items.length, 1);
  assert.equal(items[0].type, "sentence");
  assert.equal(items[0].text, "This is a saved note.");
  assert.equal(items[0].source.videoId, "vid1");
  assert.equal(items[0].createdAt, 1000);
  assert.equal(storage.data.ytd_notes, undefined);
  assert.equal(storage.data[YTD_LIBRARY.META_KEY].migratedFromNotes, true);

  const again = await store.migrateFromNotes(3000);
  assert.equal(again.migrated, false);
  assert.equal((await store.getAll()).length, 1);
});

test("migrateFromNotes is a no-op when no notes exist", async () => {
  const storage = makeStorage();
  const store = YTD_LIBRARY.createStore(storage);
  const result = await store.migrateFromNotes();
  assert.equal(result.migrated, true);
  assert.equal(result.count, 0);
  assert.equal((await store.getAll()).length, 0);
});

test("clear empties the library", async () => {
  const storage = makeStorage();
  const store = YTD_LIBRARY.createStore(storage);
  await store.addItem(makeItem());
  await store.clear();
  assert.equal((await store.getAll()).length, 0);
});
