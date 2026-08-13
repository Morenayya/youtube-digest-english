/**
 * Pure exporters for the learning library. Shared by the side panel and the
 * full-screen study page. CommonJS-exposed so node:test can require it.
 */
var YTD_EXPORTERS = (() => {
  const LEVEL_LABELS = {
    cet4: "CET4",
    cet6: "CET6",
    ielts: "IELTS",
    spoken: "口语",
    "": "",
  };

  const MASTERY_LABELS = {
    pending: "待复习",
    learning: "已掌握",
    mastered: "熟练",
  };

  const TYPE_LABELS = {
    word: "单词",
    phrase: "短语",
    sentence: "句子",
    expression: "表达",
  };

  function escapeCsv(value) {
    const text = value == null ? "" : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  function sourceLabel(item) {
    const source = item.source;
    if (!source) return "";
    const at = source.timestamp
      ? ` @ ${source.timestamp}`
      : source.timestampSeconds > 0
        ? ` @ ${source.timestampSeconds}s`
        : "";
    return `${source.videoTitle || ""}${at}`.trim();
  }

  /** CSV with a stable column set, CRLF line endings for spreadsheet apps. */
  function toCsv(items) {
    const header = [
      "type",
      "word",
      "zh",
      "level",
      "mastery",
      "text",
      "source",
      "url",
    ];
    const rows = [header];
    for (const item of items) {
      rows.push([
        item.type,
        item.word,
        item.zh,
        item.level,
        item.mastery,
        item.text,
        sourceLabel(item),
        item.source ? item.source.timestampedUrl : "",
      ]);
    }
    return rows.map((row) => row.map(escapeCsv).join(",")).join("\r\n") + "\r\n";
  }

  function toMarkdown(items) {
    const lines = [
      "# 学习库",
      "",
      "| 类型 | 词/表达 | 中文 | 分级 | 掌握状态 | 原句 | 来源 |",
      "| --- | --- | --- | --- | --- | --- | --- |",
    ];
    for (const item of items) {
      const word =
        item.type === "sentence"
          ? item.text.slice(0, 40)
          : item.word || item.text.slice(0, 40);
      lines.push(
        [
          TYPE_LABELS[item.type] || item.type,
          word.replace(/\|/g, "\\|"),
          (item.zh || "").replace(/\|/g, "\\|"),
          LEVEL_LABELS[item.level] || item.level,
          MASTERY_LABELS[item.mastery] || item.mastery,
          item.text.replace(/\|/g, "\\|"),
          sourceLabel(item).replace(/\|/g, "\\|"),
        ]
          .map((cell) => cell.replace(/\r?\n/g, " "))
          .join(" | "),
      );
    }
    return lines.join("\n") + "\n";
  }

  /** Anki-compatible UTF-8 TSV: front = word, back = gloss + context. */
  function toAnki(items) {
    const lines = [];
    for (const item of items) {
      const front =
        item.word ||
        (item.type === "sentence" ? item.text : item.text.split(/\s+/)[0]);
      const frontHtml = `${escapeAnki(front)}${
        item.level
          ? `<br><span class="tag">${LEVEL_LABELS[item.level]}</span>`
          : ""
      }`;
      const backParts = [
        escapeAnki(item.zh),
        item.phonetic ? escapeAnki(`/${item.phonetic}/`) : "",
        escapeAnki(item.text),
        item.source ? escapeAnki(sourceLabel(item)) : "",
      ].filter(Boolean);
      lines.push(`${frontHtml}\t${backParts.join("<br><br>")}`);
    }
    return lines.join("\n") + "\n";
  }

  function escapeAnki(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function exportFilename(extension) {
    const stamp = new Date().toISOString().slice(0, 10);
    return `youtube-digest-library-${stamp}.${extension}`;
  }

  return {
    toCsv,
    toMarkdown,
    toAnki,
    exportFilename,
    LEVEL_LABELS,
    MASTERY_LABELS,
    TYPE_LABELS,
  };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = YTD_EXPORTERS;
}
