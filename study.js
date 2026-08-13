/**
 * STUDY — full-screen learning-library review page.
 *
 * Loaded by study.html as a standalone tab. Reads the unified learning
 * library through YTD_LIBRARY and lets the user search, filter by type /
 * difficulty / mastery, update mastery, jump back to the source video, delete
 * and export saved items. Deliberately pure review tooling: nothing here
 * calls the dictionary API or the AI provider, so opening this page is free.
 */

(function () {
  const TYPE_TITLES = {
    word: "单词",
    phrase: "短语",
    sentence: "句子",
    expression: "表达",
  };
  const TYPE_GROUPS = ["word", "phrase", "sentence", "expression"];

  const libraryFilters = { type: "", level: "", mastery: "", query: "" };

  async function init() {
    await YTD_LIBRARY.store().migrateFromNotes();
    wireControls();
    await render();
  }

  function wireControls() {
    for (const key of ["type", "level", "mastery"]) {
      document.querySelectorAll(`[data-filter-${key}]`).forEach((btn) => {
        btn.addEventListener("click", () => {
          const value = btn.dataset[
            `filter${key[0].toUpperCase()}${key.slice(1)}`
          ];
          setFilter(key, value);
        });
      });
    }
    const search = document.getElementById("searchInput");
    if (search) {
      search.addEventListener("input", (event) => {
        libraryFilters.query = String(event.target.value || "")
          .trim()
          .toLowerCase();
        render();
      });
    }
    document
      .getElementById("exportCsvBtn")
      ?.addEventListener("click", () => exportLibrary("csv"));
    document
      .getElementById("exportMarkdownBtn")
      ?.addEventListener("click", () => exportLibrary("md"));
    document
      .getElementById("exportAnkiBtn")
      ?.addEventListener("click", () => exportLibrary("anki"));
  }

  function setFilter(key, value) {
    libraryFilters[key] = value;
    document.querySelectorAll(`[data-filter-${key}]`).forEach((btn) => {
      const active = btn.getAttribute(`data-filter-${key}`) === value;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
    render();
  }

  function matchesQuery(item, query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) return true;
    const fields = [item.word, item.text, item.zh];
    return fields.some((value) =>
      String(value || "").toLowerCase().includes(q),
    );
  }

  function filterLibraryItems(items, filters) {
    return items.filter((item) => {
      if (filters.type && item.type !== filters.type) return false;
      if (filters.level && item.level !== filters.level) return false;
      if (filters.mastery && item.mastery !== filters.mastery) return false;
      if (!matchesQuery(item, filters.query)) return false;
      return true;
    });
  }

  function groupLibraryItemsByType(items) {
    const groups = { word: [], phrase: [], sentence: [], expression: [] };
    for (const item of items) {
      if (TYPE_GROUPS.includes(item.type)) groups[item.type].push(item);
    }
    return groups;
  }

  async function render() {
    const listEl = document.getElementById("libraryList");
    if (!listEl) return;
    const all = await YTD_LIBRARY.store().getAll();
    const filtered = filterLibraryItems(all, libraryFilters);
    const summary = document.getElementById("librarySummary");
    if (summary) {
      summary.textContent = all.length
        ? filtered.length === all.length
          ? `共 ${all.length} 条`
          : `共 ${all.length} 条 · 当前显示 ${filtered.length} 条`
        : "学习库是空的。打开侧边栏，在字幕里点单词收藏，就会出现在这里。";
    }
    listEl.innerHTML = "";
    if (!filtered.length) {
      const empty = document.createElement("div");
      empty.className = "study-empty";
      empty.textContent = all.length
        ? "没有符合条件的条目，试试调整筛选或搜索词。"
        : "学习库是空的。打开侧边栏，在字幕里点单词收藏，就会出现在这里。";
      listEl.appendChild(empty);
      return;
    }
    const groups = groupLibraryItemsByType(filtered);
    for (const type of TYPE_GROUPS) {
      const itemsInGroup = groups[type];
      if (!itemsInGroup.length) continue;
      const groupEl = document.createElement("div");
      groupEl.className = "study-group";
      const titleEl = document.createElement("div");
      titleEl.className = "study-group-title";
      titleEl.textContent = `${TYPE_TITLES[type]}（${itemsInGroup.length}）`;
      groupEl.appendChild(titleEl);
      itemsInGroup.forEach((item) => {
        groupEl.appendChild(renderLibraryItemCard(item));
      });
      listEl.appendChild(groupEl);
    }
  }

  function renderLibraryItemCard(item) {
    const card = document.createElement("div");
    card.className = "library-item";
    const isSentence = item.type === "sentence";
    const primary = isSentence ? item.text : item.word || item.text;
    const context =
      !isSentence && item.text && item.text !== item.word ? item.text : "";
    const levelPill = item.level
      ? `<span class="level-pill level-pill--${escapeHtml(item.level)}">${escapeHtml(
          String(item.level).toUpperCase(),
        )}</span>`
      : "";
    const zh = item.zh
      ? `<div class="library-item-zh">${escapeHtml(item.zh)}</div>`
      : "";
    const contextHtml = context
      ? `<div class="library-item-context">${escapeHtml(context)}</div>`
      : "";
    const source = item.source?.timestamp
      ? `<span class="library-item-source" title="在 YouTube 打开">${escapeHtml(
          item.source.timestamp,
        )}</span>`
      : "";
    const videoTitle = item.source?.videoTitle
      ? `<span class="library-item-video">${escapeHtml(
          item.source.videoTitle,
        )}</span>`
      : "";
    card.innerHTML = `
      <div class="library-item-top">
        <span class="library-item-primary">${escapeHtml(primary)}</span>
        ${levelPill}
      </div>
      ${zh}
      ${contextHtml}
      <div class="library-item-meta">
        ${source}
        ${videoTitle}
        <select class="library-mastery" aria-label="掌握状态">
          <option value="pending"${
            item.mastery === "pending" ? " selected" : ""
          }>待复习</option>
          <option value="learning"${
            item.mastery === "learning" ? " selected" : ""
          }>已掌握</option>
          <option value="mastered"${
            item.mastery === "mastered" ? " selected" : ""
          }>熟练</option>
        </select>
        <button class="library-item-delete" title="删除">✕</button>
      </div>
    `;

    card
      .querySelector(".library-mastery")
      .addEventListener("change", async (event) => {
        await YTD_LIBRARY.store().updateItem(item.id, {
          mastery: event.target.value,
        });
      });
    card
      .querySelector(".library-item-delete")
      .addEventListener("click", async () => {
        await YTD_LIBRARY.store().removeItem(item.id);
        await render();
      });
    const sourceEl = card.querySelector(".library-item-source");
    if (sourceEl) {
      sourceEl.addEventListener("click", () => openLibrarySource(item));
    }
    return card;
  }

  function openLibrarySource(item) {
    const source = item.source || {};
    if (source.timestampedUrl) {
      chrome.tabs.create({ url: source.timestampedUrl });
    }
  }

  async function exportLibrary(kind) {
    const all = await YTD_LIBRARY.store().getAll();
    const filtered = filterLibraryItems(all, libraryFilters);
    const summary = document.getElementById("librarySummary");
    if (!filtered.length) {
      if (summary) summary.textContent = "没有可导出的条目";
      return;
    }
    let content;
    let extension;
    if (kind === "csv") {
      content = YTD_EXPORTERS.toCsv(filtered);
      extension = "csv";
    } else if (kind === "md") {
      content = YTD_EXPORTERS.toMarkdown(filtered);
      extension = "md";
    } else {
      content = YTD_EXPORTERS.toAnki(filtered);
      extension = "txt";
    }
    downloadTextFile(content, YTD_EXPORTERS.exportFilename(extension));
  }

  function escapeHtml(text) {
    const div = document.createElement("div");
    div.textContent = text || "";
    return div.innerHTML;
  }

  function downloadTextFile(text, filename) {
    const blob = new Blob([text], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  document.addEventListener("DOMContentLoaded", init);

  // Pure helpers are exposed for the repository's Node tests. The extension
  // does not read this object at runtime.
  globalThis.__YTD_STUDY_TESTING__ = {
    matchesQuery,
    filterLibraryItems,
    groupLibraryItemsByType,
    escapeHtml,
  };
})();
