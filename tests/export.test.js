const test = require("node:test");
const assert = require("node:assert/strict");

const exporters = require("../exporters.js");

const items = [
  {
    type: "word",
    word: "abandon",
    text: "They had to abandon the project.",
    zh: "放弃；抛弃",
    level: "cet4",
    mastery: "pending",
    phonetic: "",
    source: {
      videoId: "vid1",
      videoTitle: "My Vlog, Pt. 1",
      channelName: "Chan",
      timestampSeconds: 155,
      timestamp: "2:35",
      timestampedUrl: "https://www.youtube.com/watch?v=vid1&t=155s",
    },
  },
  {
    type: "sentence",
    word: "",
    text: "Honestly, it turned out great, \"really\".",
    zh: "",
    level: "",
    mastery: "mastered",
    source: null,
  },
];

test("toCsv emits a header and escapes commas, quotes and line breaks", () => {
  const csv = exporters.toCsv(items);
  const lines = csv.split("\r\n");
  assert.equal(lines[lines.length - 1], "");
  assert.match(lines[0], /^type,word,zh,level,mastery,text,source,url$/);
  const row0 = lines[1].split(",");
  assert.equal(row0[0], "word");
  assert.equal(row0[1], "abandon");
  assert.match(lines[1], /My Vlog, Pt\. 1 @ 2:35/);
  assert.match(lines[2], /"Honestly, it turned out great, ""really""\."/);
});

test("toMarkdown emits a table with escaped pipes", () => {
  const md = exporters.toMarkdown(items);
  assert.match(md, /^# 学习库$/m);
  assert.match(md, /\| 类型 \| 词\/表达 \| 中文 \| 分级 \| 掌握状态 \| 原句 \| 来源 \|/);
  assert.match(md, /单词 \| abandon \|/);
  assert.match(md, /My Vlog, Pt\. 1 @ 2:35/);
});

test("toAnki emits tab-separated rows and HTML-escapes the front", () => {
  const anki = exporters.toAnki(items);
  const rows = anki.trim().split("\n");
  assert.equal(rows.length, 2);
  const fields = rows[0].split("\t");
  assert.equal(fields.length, 2);
  assert.match(fields[0], /^abandon/);
  assert.match(fields[0], /CET4/);
  assert.match(fields[1], /放弃；抛弃/);
  const sentenceRow = rows[1].split("\t");
  assert.match(sentenceRow[1], /Honestly, it turned out great, "really"\./);
});

test("exportFilename uses a dated stable name", () => {
  assert.match(
    exporters.exportFilename("csv"),
    /^youtube-digest-library-\d{4}-\d{2}-\d{2}\.csv$/,
  );
});
