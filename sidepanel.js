/**
 * SIDE PANEL LOGIC
 *
 * Handles the UI for YouTube Digest: video detection, transcript analysis,
 * rendering results, and export features.
 */

const DEBUG = false;
const debugLog = (...args) => {
  if (DEBUG) console.log(...args);
};

// ============================================================
// STATE
// ============================================================

let currentVideoId = null;
let currentVideoUrl = null;
let currentAnalysis = null;
let currentTranscript = null;
let currentTranscriptText = null; // Plain text (for display/export)
let currentTranscriptTimestamped = null; // With timestamps for AI analysis
let currentTranscriptLanguage = null;
let currentVideoTitle = "";
let currentChannelName = "";
let currentVideoDescription = "";
let currentVideoDuration = 0;
let isAnalysisLoading = false; // Track if analysis is in progress
let youtubeTabId = null; // Store the YouTube tab ID for reliable messaging
let errorAction = null;

// --- Learning-library state ---
let currentSettings = null;
let libraryFilters = { scopeVideo: false, type: "", level: "", mastery: "" };
let wordLookupState = null;

// --- Translation state ---
// The public transcript control intentionally supports only the original
// subtitles, Chinese, and an aligned source + Chinese view.
let currentTranscriptMode = "original";
let translationGeneration = 0; // Invalidates responses from older UI modes/videos.
let translationWorkCount = 0;
let transcriptScrollObserver = null;
// Stable keys include the video, source mode, language, and semantic segment ID.
let transcriptParagraphCache = new Map();
const TRANSLATION_MESSAGE_TIMEOUT_MS = 130_000;

/**
 * Prevent a stopped service worker or dead message channel from leaving the
 * transcript queue stuck forever. The underlying Chrome message cannot be
 * cancelled, so settled guards deliberately ignore any late response.
 */
function sendTranslationMessage(message) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timeoutId;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      callback(value);
    };

    timeoutId = setTimeout(() => {
      finish(
        reject,
        new Error(
          "Translation request timed out after 130 seconds. Please Retry.",
        ),
      );
    }, TRANSLATION_MESSAGE_TIMEOUT_MS);

    let messagePromise;
    try {
      messagePromise = chrome.runtime.sendMessage(message);
    } catch (error) {
      finish(reject, error);
      return;
    }

    Promise.resolve(messagePromise).then(
      (result) => finish(resolve, result),
      (error) => finish(reject, error),
    );
  });
}

// --- Auto-scroll state (follow video playback in transcript) ---
let autoScrollEnabled = true; // True = scroll transcript to follow video playback
let autoScrollInterval = null; // setInterval ID for polling video time
let lastAutoScrollTime = 0; // Timestamp of last programmatic scroll (ignores scroll events within 1s)

// ============================================================
// TRANSCRIPT GROUPING
// ============================================================

const TRANSCRIPT_SEGMENT_LIMITS = Object.freeze({
  minChars: 60,
  idealChars: 180,
  maxChars: 320,
  maxSeconds: 20,
});

function normalizeCaptionText(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .replace(/([\u3400-\u9fff])\s+([\u3400-\u9fff])/g, "$1$2")
    .replace(/([，。；：！？])\s+(?=[\u3400-\u9fff])/g, "$1")
    .replace(/\s+([,.;:!?，。；：！？])/g, "$1")
    .trim();
}

/**
 * Splits a single oversized thought at the strongest nearby punctuation.
 * Word boundaries are the final safety valve for captions with no punctuation.
 */
function splitOversizedThought(text, maxChars) {
  const parts = [];
  let rest = normalizeCaptionText(text);

  while (rest.length > maxChars) {
    const windowText = rest.slice(0, maxChars + 1);
    const lowerBound = Math.floor(maxChars * 0.55);
    let cut = -1;

    for (const pattern of [/[;:；：]\s*/g, /[,，]\s*/g, /\s/g]) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(windowText))) {
        if (match.index >= lowerBound) cut = match.index + match[0].length;
      }
      if (cut > 0) break;
    }

    if (cut <= 0) cut = maxChars;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }

  if (rest) parts.push(rest);
  return parts;
}

/**
 * Reconstructs complete sentences across raw caption boundaries. Each segment
 * keeps the timestamp of the first caption that contributed text. Character
 * and time limits prevent a malformed Supadata entry from becoming one giant
 * row while punctuation remains the preferred boundary.
 */
function groupTranscriptEntries(entries, limits = TRANSCRIPT_SEGMENT_LIMITS) {
  if (!Array.isArray(entries) || entries.length === 0) return [];

  const pieces = [];
  entries.forEach((entry, entryIndex) => {
    const text = normalizeCaptionText(entry?.text);
    if (!text) return;
    const start = Number.isFinite(Number(entry.start)) ? Number(entry.start) : 0;
    const duration = Math.max(0, Number(entry.duration) || 0);
    const sentenceParts =
      text.match(/[^.!?;:,。！？；：，]+(?:[.!?;:,。！？；：，]+["')\]”’）】」』]*|$)/g) ||
      [text];
    let consumedChars = 0;

    sentenceParts.forEach((sentencePart) => {
      const cleanPart = normalizeCaptionText(sentencePart);
      if (!cleanPart) return;
      const oversizedParts = splitOversizedThought(cleanPart, limits.maxChars);
      oversizedParts.forEach((part, partIndex) => {
        const ratio = text.length ? Math.min(1, consumedChars / text.length) : 0;
        pieces.push({
          text: part,
          start: start + duration * ratio,
          semanticEnd:
            /[.!?。！？]["')\]”’）】」』]*$/.test(part) ||
            oversizedParts.length > 1,
          clauseEnd: /[;:,；：，]["')\]”’）】」』]*$/.test(part),
          sourceOrder: `${entryIndex}:${partIndex}`,
        });
        consumedChars += part.length + 1;
      });
    });
  });

  const grouped = [];
  let current = null;

  const flush = () => {
    if (!current || !current.text.trim()) return;
    const index = grouped.length;
    const text = normalizeCaptionText(current.text);
    grouped.push({
      id: `segment-${index}-${Math.round(current.start * 1000)}`,
      start: current.start,
      text,
      texts: [text],
    });
    current = null;
  };

  pieces.forEach((piece) => {
    if (!current) current = { start: piece.start, text: "" };
    current.text = normalizeCaptionText(`${current.text} ${piece.text}`);
    const elapsed = Math.max(0, piece.start - current.start);
    const comfortablySized = current.text.length >= limits.minChars;
    const reachedIdeal = current.text.length >= limits.idealChars;
    const atNaturalBoundary =
      piece.semanticEnd ||
      (piece.clauseEnd &&
        (reachedIdeal ||
          current.text.length >= limits.maxChars ||
          elapsed >= limits.maxSeconds));
    const reachedGuardrail =
      atNaturalBoundary &&
      (current.text.length >= limits.maxChars || elapsed >= limits.maxSeconds);
    const reachedHardGuardrail =
      current.text.length >= Math.round(limits.maxChars * 1.2) ||
      elapsed >= limits.maxSeconds + 5;

    if (
      (atNaturalBoundary && (comfortablySized || elapsed >= 8)) ||
      (atNaturalBoundary && reachedIdeal) ||
      reachedGuardrail ||
      reachedHardGuardrail
    ) {
      flush();
    }
  });
  flush();

  return grouped;
}

// ============================================================
// INITIALIZATION
// ============================================================

document.addEventListener("DOMContentLoaded", async () => {
  setupEventListeners();
  await loadSettings();
  setupSettingsChangeListener();
  await evictOldCacheEntries(20);

  const configStatus = await chrome.runtime.sendMessage({
    action: "checkConfig",
  });

  if (!configStatus.hasSupadataKey || !configStatus.hasAiKey) {
    showConfigError(configStatus);
    return;
  }

  await checkCurrentTab();
});

// Listen for messages from the Digest button on YouTube page
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "startDigestFromButton") {
    // Load the digest for the current video. Served from cache when we've
    // seen this video before (no API calls); fetched fresh otherwise.
    // (This used to force-clear the cache on every click, which silently
    // burned a transcript credit + analysis tokens per click.)
    checkCurrentTab();
    sendResponse({ success: true });
  }
  if (message.action === "transcriptProgress") {
    // Background is telling us the transcript fetch status changed
    updateLoading(message.title, message.subtitle);
    sendResponse({ success: true });
  }
  if (message.action === "libraryItemSaved") {
    // A note saved from the YouTube page landed in the learning library.
    refreshStudyViews();
    sendResponse({ success: true });
  }
  return false;
});

// ============================================================
// FOLLOW THE ACTIVE TAB
// ============================================================
// The panel watches which tab is in front of it and reacts:
//   - Front tab is NOT YouTube  -> the panel closes itself (window.close()).
//     We do this OURSELVES rather than relying only on the background
//     script's per-tab enable/disable, because Chrome doesn't reliably
//     apply per-tab panel state to tabs spawned in unusual ways (e.g. a
//     link opened from another app) — which let the panel linger on
//     non-YouTube pages.
//   - Front tab IS YouTube but on a different video -> refresh the digest.
//     YouTube is a single-page app (clicking a video swaps content without
//     a reload), so we track URL changes; startDigest() caches per video,
//     making re-checks instant and free for already-digested videos.
//
// Everything is scoped to the window this panel lives in: tab switches in
// OTHER browser windows must not close this panel or hijack its content.

let navigationRefreshTimer = null;
let panelWindowId = null;
chrome.windows.getCurrent().then((w) => {
  panelWindowId = w.id;
});

function scheduleDigestRefresh() {
  // Small delay lets YouTube finish rendering the new video's title and
  // description before we read them. Also collapses rapid-fire URL events
  // into a single refresh.
  clearTimeout(navigationRefreshTimer);
  navigationRefreshTimer = setTimeout(() => {
    checkCurrentTab();
  }, 600);
}

function panelIsShowingResults() {
  const results = document.getElementById("resultsState");
  return results && results.style.display !== "none";
}

/**
 * Reacts to the URL now in front of the panel: close on non-YouTube,
 * refresh the digest when the video changed.
 */
function handleFrontTabUrl(url) {
  if (!(url || "").startsWith("https://www.youtube.com")) {
    // Panel is a YouTube-only tool — remove itself from non-YouTube tabs.
    window.close();
    return;
  }

  const newVideoId = extractVideoId(url);
  // Refresh when the video changed, or when we're not currently showing
  // results (e.g. user went home, then clicked back into the same video).
  if (newVideoId !== currentVideoId || !panelIsShowingResults()) {
    scheduleDigestRefresh();
  }
}

// Fires when a tab's URL changes — including YouTube's no-reload navigation.
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.url || !tab.active) return;
  if (panelWindowId !== null && tab.windowId !== panelWindowId) return;
  handleFrontTabUrl(changeInfo.url);
});

// Fires when a different tab comes to the front — switching tabs, or a new
// tab being opened (including ones opened by clicking links in other apps).
chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  if (panelWindowId !== null && windowId !== panelWindowId) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    // Brand-new tabs may not have committed their URL yet — fall back to
    // the pending one so we judge where the tab is actually going.
    handleFrontTabUrl(tab.url || tab.pendingUrl || "");
  } catch (e) {
    // Tab closed before we could read it — nothing to do.
  }
});

function setupEventListeners() {
  // Tab switching
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => switchTab(tab.dataset.tab));
  });

  // Error retry
  document.getElementById("errorBtn").addEventListener("click", () => {
    if (errorAction) {
      errorAction();
      return;
    }
    if (currentVideoId) {
      startDigest(currentVideoId, currentVideoUrl);
    }
  });

  document.getElementById("settingsBtn")?.addEventListener("click", () => {
    chrome.runtime.sendMessage({ action: "openOptions" });
  });

  // Transcript actions
  document
    .getElementById("copyTranscriptBtn")
    ?.addEventListener("click", copyTranscript);
  document
    .getElementById("exportTranscriptBtn")
    ?.addEventListener("click", exportTranscript);
  document.querySelectorAll(".transcript-mode-btn").forEach((button) => {
    button.addEventListener("click", () => {
      handleTranscriptModeChange(button.dataset.transcriptMode);
    });
  });

  // Follow playback button — re-enables auto-scroll after user scrolled away
  document
    .getElementById("followPlaybackBtn")
    ?.addEventListener("click", () => {
      autoScrollEnabled = true;
      document.getElementById("followPlaybackBtn").style.display = "none";
      // Jump straight back to the line currently being spoken. We scroll
      // directly (not via playbackTrackingTick) because the tick skips
      // entries that are already highlighted — and the current line almost
      // always IS highlighted, which made this button appear to do nothing.
      if (!scrollToActiveEntry()) {
        playbackTrackingTick(); // No highlight yet — let a tick establish one
      }
    });

  // Word lookup popup buttons
  setupWordLookup();

  // Learning library scope filter (全部 / 本视频)
  document.getElementById("libraryScopeAll")?.addEventListener("click", () => {
    setLibraryScope(false);
  });
  document.getElementById("libraryScopeVideo")?.addEventListener("click", () => {
    setLibraryScope(true);
  });

  // Learning library type / level / mastery filters (delegated)
  const libraryFiltersEl = document.querySelector(".library-filters");
  libraryFiltersEl?.addEventListener("click", (event) => {
    const button = event.target.closest(".filter-btn");
    if (!button) return;
    button.parentElement.querySelectorAll(".filter-btn").forEach((candidate) => {
      const active = candidate === button;
      candidate.classList.toggle("active", active);
      candidate.setAttribute("aria-pressed", String(active));
    });
    if (button.dataset.filterType !== undefined) {
      libraryFilters.type = button.dataset.filterType;
    }
    if (button.dataset.filterLevel !== undefined) {
      libraryFilters.level = button.dataset.filterLevel;
    }
    if (button.dataset.filterMastery !== undefined) {
      libraryFilters.mastery = button.dataset.filterMastery;
    }
    renderLibraryTab();
  });

  // Learning library export + full-screen study page
  document.getElementById("exportCsvBtn")?.addEventListener("click", () => {
    exportLibrary("csv");
  });
  document.getElementById("exportMarkdownBtn")?.addEventListener("click", () => {
    exportLibrary("md");
  });
  document.getElementById("exportAnkiBtn")?.addEventListener("click", () => {
    exportLibrary("anki");
  });
  document.getElementById("openStudyPageBtn")?.addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL("study.html") });
  });

  // Expression snapshot for the current video
  document.getElementById("snapshotBtn")?.addEventListener("click", () => {
    generateExpressionSnapshot();
  });

  // Topic extension for the current video
  document.getElementById("topicBtn")?.addEventListener("click", () => {
    generateTopicExtension();
  });

  // Capture-phase word clicks — the span is seen before the row seek handler
  setupWordClickInterception();
}

// ============================================================
// VIDEO DETECTION
// ============================================================

async function checkCurrentTab() {
  try {
    // Try multiple strategies to find the YouTube tab
    let tab = null;

    // Strategy 1: Active tab in last focused window
    let tabs = await chrome.tabs.query({
      active: true,
      lastFocusedWindow: true,
    });
    if (tabs[0]?.url?.includes("youtube.com")) {
      tab = tabs[0];
    }

    // Strategy 2: Any active YouTube tab
    if (!tab) {
      tabs = await chrome.tabs.query({
        url: "https://www.youtube.com/*",
        active: true,
      });
      if (tabs[0]) tab = tabs[0];
    }

    // Strategy 3: Any YouTube tab (last resort)
    if (!tab) {
      tabs = await chrome.tabs.query({ url: "https://www.youtube.com/*" });
      if (tabs[0]) tab = tabs[0];
    }

    debugLog("[YouTube Digest Panel] Found tab:", tab?.id, tab?.url);

    if (!tab?.url) {
      showState("welcome");
      return;
    }

    // Store the tab ID for reliable messaging later
    youtubeTabId = tab.id;

    const videoId = extractVideoId(tab.url);

    if (videoId) {
      currentVideoUrl = tab.url;

      try {
        // Route through background script for reliable message passing
        const result = await chrome.runtime.sendMessage({
          action: "relayToContent",
          payload: { action: "getVideoInfo" },
        });
        debugLog("[YouTube Digest Panel] getVideoInfo result:", result);
        if (result.success && result.response) {
          currentVideoTitle = result.response.title || "";
          currentChannelName = result.response.channelName || "";
          currentVideoDescription = result.response.description || "";
          currentVideoDuration = result.response.duration || 0;
        }
      } catch (e) {
        console.error("[YouTube Digest Panel] getVideoInfo error:", e);
        currentVideoTitle = "";
        currentChannelName = "";
        currentVideoDescription = "";
        currentVideoDuration = 0;
      }

      startDigest(videoId, tab.url);
    } else {
      showState("welcome");
    }
  } catch (error) {
    console.error("Tab check error:", error);
    showState("welcome");
  }
}

function extractVideoId(url) {
  try {
    const urlObj = new URL(url);

    if (
      urlObj.hostname.includes("youtube.com") &&
      urlObj.searchParams.has("v")
    ) {
      return urlObj.searchParams.get("v");
    }

    if (urlObj.hostname === "youtu.be") {
      return urlObj.pathname.slice(1);
    }

    if (urlObj.pathname.startsWith("/embed/")) {
      return urlObj.pathname.split("/")[2];
    }

    return null;
  } catch {
    return null;
  }
}

// ============================================================
// DIGEST PIPELINE
// ============================================================

async function startDigest(videoId, videoUrl) {
  // Check if we already have this video loaded in memory
  if (videoId === currentVideoId && currentAnalysis) {
    showState("results");
    return;
  }

  // Every video change invalidates observer work and in-flight translations.
  if (videoId !== currentVideoId) {
    translationGeneration += 1;
    if (transcriptScrollObserver) transcriptScrollObserver.disconnect();
    transcriptScrollObserver = null;
  }

  // Check cache for this video
  const cached = await loadFromCache(videoId);
  if (cached) {
    debugLog("Loading from cache:", videoId);
    currentVideoId = videoId;
    currentVideoUrl = videoUrl;
    currentAnalysis = cached.analysis || null;
    currentTranscript = cached.transcript;
    currentTranscriptText = cached.transcriptText;
    currentTranscriptTimestamped = cached.transcriptTimestamped;
    currentTranscriptLanguage = cached.transcriptLanguage || null;
    isAnalysisLoading = false;

    // Restore semantic-segment translations from persistent storage.
    if (cached.paragraphCache) {
      for (const [key, value] of Object.entries(cached.paragraphCache)) {
        transcriptParagraphCache.set(key, value);
      }
    }

    if (currentVideoTitle || currentChannelName) {
      const videoInfo = document.getElementById("videoInfo");
      document.getElementById("videoTitle").textContent = currentVideoTitle;
      document.getElementById("videoChannel").textContent = currentChannelName;
      videoInfo.style.display = "block";
    }

    // Always render transcript first
    renderTranscript();

    // Render analysis if we have it cached
    if (currentAnalysis) {
      renderAnalysisResults(currentAnalysis);
      highlightMomentsOnPage(currentAnalysis.keyMoments);
    }

    showState("results");
    document.getElementById("tabsNav").style.display = "flex";

    // Load the learning library views for this video
    refreshStudyViews();

    // Setup explain feature
    setupExplainFeature();
    if (currentTranscriptMode !== "original") translateTranscript();
    return;
  }

  currentVideoId = videoId;
  currentVideoUrl = videoUrl;
  currentAnalysis = null;
  currentTranscript = null;
  currentTranscriptText = null;
  currentTranscriptTimestamped = null;
  currentTranscriptLanguage = null;
  isAnalysisLoading = false;

  if (currentVideoTitle || currentChannelName) {
    const videoInfo = document.getElementById("videoInfo");
    document.getElementById("videoTitle").textContent = currentVideoTitle;
    document.getElementById("videoChannel").textContent = currentChannelName;
    videoInfo.style.display = "block";
  }

  showState("loading");
  updateLoading("Fetching transcript", "");

  const transcriptResult = await chrome.runtime.sendMessage({
    action: "fetchTranscript",
    videoId: videoId,
  });

  if (!transcriptResult.success) {
    if (transcriptResult.error === "NO_SUPADATA_KEY") {
      showError(
        "API key missing",
        "Add your Supadata API key in YouTube Digest Settings.",
      );
      return;
    }
    showError(
      "No transcript found",
      transcriptResult.message || transcriptResult.error,
    );
    return;
  }

  currentTranscript = transcriptResult.transcript;
  currentTranscriptText = transcriptResult.transcriptText;
  currentTranscriptTimestamped = transcriptResult.transcriptTextTimestamped;
  currentTranscriptLanguage = transcriptResult.language || null;

  // Render transcript immediately (no LLM needed)
  renderTranscript();
  showState("results");
  document.getElementById("tabsNav").style.display = "flex";

  // Load the learning library views for this video
  refreshStudyViews();

  // Setup explain feature for text selection
  setupExplainFeature();
  if (currentTranscriptMode !== "original") translateTranscript();

  // Save transcript to cache (without analysis)
  await saveToCache(videoId);

  // DON'T run LLM analysis automatically - wait for user to click Overview tab
  // This saves tokens when user just wants to see the transcript
}

// ============================================================
// RENDERING
// ============================================================

/**
 * Renders the analysis results into the Overview tab.
 * Shows chapters and key quotes only.
 */
function renderAnalysisResults(analysis) {
  // Chapters
  const chapterList = document.getElementById("chapterList");
  chapterList.innerHTML = "";
  (analysis.chapters || []).forEach((chapter) => {
    const li = document.createElement("li");
    li.className = "chapter-item";
    li.dataset.seconds = chapter.timestampSeconds;
    li.innerHTML = `
      <span class="chapter-timestamp">${escapeHtml(chapter.timestamp)}</span>
      <div class="chapter-content">
        <span class="chapter-title">${escapeHtml(chapter.title)}</span>
        <span class="chapter-summary">${escapeHtml(chapter.summary || "")}</span>
      </div>
    `;
    li.addEventListener("click", () => {
      debugLog(
        "[YouTube Digest Panel] Chapter clicked:",
        chapter.timestamp,
        chapter.timestampSeconds,
      );
      seekTo(chapter.timestampSeconds);
    });
    chapterList.appendChild(li);
  });

  // Quotes - sort by timestamp (chronological order)
  const quotesList = document.getElementById("quotesList");
  quotesList.innerHTML = "";
  const sortedQuotes = [...(analysis.keyQuotes || [])].sort(
    (a, b) => (a.timestampSeconds || 0) - (b.timestampSeconds || 0),
  );
  sortedQuotes.forEach((quote) => {
    const div = document.createElement("div");
    div.className = "quote-item";
    div.dataset.seconds = quote.timestampSeconds;
    div.innerHTML = `
      <div class="quote-text">${escapeHtml(quote.quote)}</div>
      ${quote.zh ? `<div class="quote-zh">${escapeHtml(quote.zh)}</div>` : ""}
      <div class="quote-meta">
        <span class="quote-timestamp">${escapeHtml(quote.timestamp)}</span>
        <div class="quote-actions">
          <button class="quote-save-note-btn" title="Save this quote as a note">收藏</button>
          <button class="quote-copy-btn" title="Copy this quote">⧉ Copy</button>
        </div>
      </div>
    `;
    div.addEventListener("click", () => {
      debugLog(
        "[YouTube Digest Panel] Quote clicked:",
        quote.timestamp,
        quote.timestampSeconds,
      );
      seekTo(quote.timestampSeconds);
    });

    const quoteCopyBtn = div.querySelector(".quote-copy-btn");
    quoteCopyBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(quote.quote);
        quoteCopyBtn.textContent = "✓ Copied";
        setTimeout(() => {
          quoteCopyBtn.textContent = "⧉ Copy";
        }, 1500);
      } catch (err) {
        console.error("Copy failed:", err);
      }
    });

    const quoteSaveNoteBtn = div.querySelector(".quote-save-note-btn");
    quoteSaveNoteBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      await saveQuoteAsNote(quote, quoteSaveNoteBtn);
    });

    quotesList.appendChild(div);
  });
}

/**
 * Saves a key quote as a timestamped note.
 */
async function saveQuoteAsNote(quote, btn) {
  if (!currentVideoId) return;

  const originalText = btn.textContent;
  btn.textContent = "Saving...";
  btn.disabled = true;

  try {
    const result = await chrome.runtime.sendMessage({
      action: "saveNote",
      videoId: currentVideoId,
      timestamp: quote.timestampSeconds,
      videoTitle: currentVideoTitle,
      channelName: currentChannelName,
    });

    if (result.success) {
      btn.textContent = "✓ Saved";
      setTimeout(() => {
        btn.textContent = originalText;
        btn.disabled = false;
      }, 1500);
      // Refresh the learning tab if it's active
      refreshStudyViews();
    } else {
      console.error("[YouTube Digest] Save quote as note failed:", result.error);
      btn.textContent = "Error";
      setTimeout(() => {
        btn.textContent = originalText;
        btn.disabled = false;
      }, 1500);
    }
  } catch (error) {
    console.error("[YouTube Digest] Save quote as note error:", error);
    btn.textContent = "Error";
    setTimeout(() => {
      btn.textContent = originalText;
      btn.disabled = false;
    }, 1500);
  }
}

/**
 * Legacy function for backwards compatibility with cached data.
 * Renders both transcript and analysis.
 */
function renderResults(analysis) {
  renderAnalysisResults(analysis);

  renderTranscript();

  document.getElementById("tabsNav").style.display = "flex";

  // Setup explain feature for text selection
  setupExplainFeature();
}

/**
 * Returns true while the user has a range of text selected.
 * Transcript row clicks must not seek in that state: the click emitted after
 * selection mouseup belongs to the selection/explain interaction, not playback.
 */
function hasNonCollapsedTextSelection() {
  const selection = window.getSelection();
  return Boolean(
    selection && selection.rangeCount > 0 && !selection.isCollapsed,
  );
}

/**
 * Preserves normal row-click seeking while keeping text selection inert.
 */
function seekFromTranscriptEntryClick(event, seconds) {
  if (hasNonCollapsedTextSelection()) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }

  seekTo(seconds);
}

function renderTranscript() {
  if (!currentTranscript) return;

  const transcriptList = document.getElementById("transcriptList");
  transcriptList.innerHTML = "";

  // Show a small badge indicating the transcript came from the video's
  // existing subtitles. (We no longer AI-transcribe audio, so subtitles
  // are the only source.)
  const existingBadge = document.getElementById("transcriptSourceBadge");
  if (existingBadge) existingBadge.remove();

  const badge = document.createElement("div");
  badge.id = "transcriptSourceBadge";
  badge.className = "transcript-source-badge";
  badge.innerHTML = `<span class="source-dot source-dot--subs"></span> From video subtitles · ${escapeHtml(getOriginalTranscriptLabel())}`;
  transcriptList.parentElement.insertBefore(badge, transcriptList);

  // Group entries using smart sentence-boundary + time-guardrail logic
  const grouped = groupTranscriptEntries(currentTranscript);

  grouped.forEach((group) => {
    const div = document.createElement("div");
    div.className = "transcript-entry";
    div.dataset.seconds = group.start;

    const minutes = Math.floor(group.start / 60);
    const seconds = Math.floor(group.start % 60);
    const timestamp = `${minutes}:${String(seconds).padStart(2, "0")}`;

    div.innerHTML = `
      <span class="transcript-time">${timestamp}</span>
      <span class="transcript-text">${renderSubtitleInlineMarkup(group.text)}</span>
    `;

    div.addEventListener("click", (event) =>
      seekFromTranscriptEntryClick(event, group.start),
    );
    decorateSegmentCopy(div, getEnabledLevels());
    transcriptList.appendChild(div);
  });

  // Start tracking video playback for auto-scroll
  startPlaybackTracking();

  // Apply saved-library marks (green checkmarks / phrase highlights) async.
  markSavedLibraryInTranscript();
}

function copyTranscript() {
  copyToClipboardWithFeedback(currentTranscriptText || "", "copyTranscriptBtn");
}

function exportTranscript() {
  const transcriptContent = currentTranscriptText || "";
  const videoUrl = `https://youtube.com/watch?v=${currentVideoId}`;

  let exportText = "";
  exportText += `TRANSCRIPT\n`;
  exportText += `${"=".repeat(60)}\n\n`;
  exportText += `Title: ${currentVideoTitle || "Unknown"}\n`;
  exportText += `Channel: ${currentChannelName || "Unknown"}\n`;
  exportText += `URL: ${videoUrl}\n`;
  exportText += `\n${"—".repeat(60)}\n\n`;

  if (currentVideoDescription) {
    exportText += `DESCRIPTION:\n${currentVideoDescription}\n`;
    exportText += `\n${"—".repeat(60)}\n\n`;
  }

  exportText += `TRANSCRIPT:\n\n${transcriptContent}\n`;
  exportText += `\n${"—".repeat(60)}\n`;
  exportText += `Exported by YouTube Digest\n`;

  const filename = `${sanitizeFilename(currentVideoTitle)}-transcript.txt`;
  downloadTextFile(exportText, filename);
}

// ============================================================
// UI STATE MANAGEMENT
// ============================================================

function showState(state) {
  document.getElementById("welcomeState").style.display =
    state === "welcome" ? "flex" : "none";
  document.getElementById("loadingState").style.display =
    state === "loading" ? "block" : "none";
  document.getElementById("errorState").style.display =
    state === "error" ? "block" : "none";
  const uploadEl = document.getElementById("uploadState");
  if (uploadEl) uploadEl.style.display = "none"; // Upload state removed — always hidden
  document.getElementById("resultsState").style.display =
    state === "results" ? "block" : "none";

  // The tab bar only belongs on the results view. We toggle it HERE, in one
  // place, so it tracks the view automatically. Previously each caller had to
  // remember to re-show it after showState("results"), and one path forgot —
  // which is why the tabs could vanish when re-opening an already-analyzed video.
  document.getElementById("tabsNav").style.display =
    state === "results" ? "flex" : "none";

  if (state !== "results") {
    stopPlaybackTracking();
  }
}

function updateLoading(title, subtitle) {
  document.getElementById("loadingText").textContent = title;
  document.getElementById("loadingSubtext").textContent = subtitle;
}

function showError(title, message) {
  errorAction = null;
  showState("error");
  document.getElementById("errorTitle").textContent = title;
  document.getElementById("errorMessage").textContent = message;
  document.getElementById("errorBtn").textContent = "Try Again";
}

function showConfigError(configStatus) {
  const missingKeys = [];
  if (!configStatus.hasSupadataKey) missingKeys.push("Supadata");
  if (!configStatus.hasAiKey) missingKeys.push("AI provider");

  showState("error");
  document.getElementById("errorTitle").textContent = "API Keys Missing";
  document.getElementById("errorMessage").textContent =
    `Add your ${missingKeys.join(" and ")} API key${missingKeys.length === 1 ? "" : "s"} in YouTube Digest Settings.`;
  document.getElementById("errorBtn").textContent = "Open Settings";
  errorAction = () => chrome.runtime.sendMessage({ action: "openOptions" });
}

// ============================================================
// TAB SWITCHING
// ============================================================

function switchTab(tabName) {
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.classList.toggle("active", tab.dataset.tab === tabName);
  });

  document.querySelectorAll(".tab-panel").forEach((panel) => {
    panel.classList.toggle("active", panel.dataset.panel === tabName);
  });

  // Start/stop playback tracking based on which tab is active
  if (tabName === "transcript") {
    startPlaybackTracking();
  } else {
    stopPlaybackTracking();
  }

  // Lazy-load LLM analysis when user switches to Overview tab
  if (tabName === "overview" && !currentAnalysis && !isAnalysisLoading) {
    triggerAnalysis();
  }

  // Render the learning tabs on demand (zero AI cost by default)
  if (tabName === "video-study") renderVideoStudyTab();
  if (tabName === "library") renderLibraryTab();
}

/**
 * Triggers the LLM analysis (lazy-loaded when user clicks Overview or Quotes tab).
 * This saves tokens by not running analysis until needed.
 */
async function triggerAnalysis() {
  if (!currentTranscriptTimestamped || isAnalysisLoading || currentAnalysis)
    return;

  isAnalysisLoading = true;

  // Show loading indicators in the Overview tab
  const chapterList = document.getElementById("chapterList");
  const quotesList = document.getElementById("quotesList");

  if (chapterList)
    chapterList.innerHTML =
      '<li class="chapter-item" style="color: var(--text-muted); border: none;">Loading chapters...</li>';
  if (quotesList)
    quotesList.innerHTML =
      '<div class="quote-item" style="color: var(--text-muted); border-left-color: var(--border);">Loading quotes...</div>';

  try {
    const analysisResult = await chrome.runtime.sendMessage({
      action: "analyzeTranscript",
      transcriptText: currentTranscriptTimestamped,
      videoTitle: currentVideoTitle,
      channelName: currentChannelName,
      videoDescription: currentVideoDescription,
      videoDuration: currentVideoDuration,
    });

    if (!analysisResult.success) {
      if (chapterList)
        chapterList.innerHTML = `<li class="chapter-item" style="color: var(--accent); border: none;">Analysis failed: ${escapeHtml(analysisResult.error || "Unknown error")}</li>`;
      isAnalysisLoading = false;
      return;
    }

    currentAnalysis = analysisResult.analysis;
    renderAnalysisResults(currentAnalysis);
    highlightMomentsOnPage(currentAnalysis.keyMoments);

    // Save to cache now that we have analysis
    await saveToCache(currentVideoId);
  } catch (error) {
    console.error("[YouTube Digest Panel] Analysis error:", error);
    if (chapterList)
      chapterList.innerHTML = `<li class="chapter-item" style="color: var(--accent); border: none;">Error: ${escapeHtml(error.message)}</li>`;
  }

  isAnalysisLoading = false;
}

// ============================================================
// TIMESTAMP / SEEK
// ============================================================

async function seekTo(seconds) {
  debugLog("[YouTube Digest Panel] seekTo called with:", seconds);
  if (seconds === undefined || seconds === null) {
    debugLog("[YouTube Digest Panel] seekTo aborted - no seconds value");
    return;
  }

  const payload = {
    action: "seekTo",
    seconds: Number(seconds),
  };

  try {
    // Try direct messaging to the stored YouTube tab first (fastest/reliable)
    if (youtubeTabId) {
      try {
        await chrome.tabs.sendMessage(youtubeTabId, payload);
        debugLog("[YouTube Digest Panel] seekTo direct success");
        return;
      } catch (directErr) {
        debugLog(
          "[YouTube Digest Panel] Direct seekTo failed, falling back to relay:",
          directErr.message,
        );
      }
    }

    // Fallback: route through background script
    const result = await chrome.runtime.sendMessage({
      action: "relayToContent",
      payload,
    });
    debugLog("[YouTube Digest Panel] seekTo relay result:", result);
  } catch (error) {
    console.error("[YouTube Digest Panel] seekTo error:", error);
  }
}

/**
 * Plays a saved note at its timestamp.
 * - If the note belongs to the video currently open, we seek the player in place.
 * - If it belongs to a DIFFERENT video (e.g. viewing "All Notes"), seeking the
 *   current player would jump to the wrong content, so we open that video in a
 *   new tab at the right timestamp instead.
 */
function playNote(note) {
  if (note.videoId && note.videoId === currentVideoId) {
    seekTo(note.timestampSeconds);
  } else {
    // note.timestampedUrl already includes the &t=<seconds>s anchor
    chrome.tabs.create({ url: note.timestampedUrl });
  }
}

async function highlightMomentsOnPage(moments) {
  if (!moments || !moments.length) return;

  try {
    // Route through background script for reliable message passing
    await chrome.runtime.sendMessage({
      action: "relayToContent",
      payload: {
        action: "highlightMoments",
        moments: moments,
        videoDuration: currentVideoDuration,
      },
    });
  } catch (error) {
    console.error("Highlight error:", error);
  }
}

// ============================================================
// UTILITY
// ============================================================

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text || "";
  return div.innerHTML;
}

/**
 * Renders the small subset of inline formatting commonly present in subtitle
 * tracks and model translations. Everything is escaped first; only exact,
 * attribute-free allowlisted tags are restored as markup afterwards.
 */
function renderSubtitleInlineMarkup(text) {
  return escapeHtml(text).replace(
    /&lt;(\/?)(i|em|b|strong|u)&gt;|&lt;br(?:\s*\/)?&gt;/gi,
    (_match, closing, tagName) =>
      tagName ? `<${closing}${tagName.toLowerCase()}>` : "<br>",
  );
}

async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (error) {
    console.error("Copy failed:", error);
    return false;
  }
}

async function copyToClipboardWithFeedback(text, buttonId) {
  const btn = document.getElementById(buttonId);
  const original = btn.textContent;

  const success = await copyToClipboard(text);
  if (success) {
    btn.textContent = "✓ Copied";
    setTimeout(() => {
      btn.textContent = original;
    }, 2000);
  }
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

function sanitizeFilename(str) {
  return (str || "untitled")
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, "-")
    .substring(0, 50)
    .toLowerCase();
}

// ============================================================
// TEXT SELECTION — EXPLAIN FEATURE
// ============================================================

/**
 * Sets up text selection handling in the transcript.
 * When user selects text, shows an "Explain" button.
 */
function setupExplainFeature() {
  const transcriptList = document.getElementById("transcriptList");
  if (!transcriptList) return;

  // Remove existing tooltip if any
  const existingTooltip = document.getElementById("explainTooltip");
  if (existingTooltip) existingTooltip.remove();

  // Create the explain tooltip/button
  const tooltip = document.createElement("div");
  tooltip.id = "explainTooltip";
  tooltip.className = "explain-tooltip";
  tooltip.innerHTML = `<button class="selection-save-btn">收藏</button><button class="explain-btn">💡 Explain</button>`;
  tooltip.style.display = "none";
  document.body.appendChild(tooltip);

  let selectedText = "";
  let selectedTimestampSeconds = 0;

  // Interacting with Explain must preserve the transcript selection and stay
  // isolated from document/row click behavior.
  tooltip.addEventListener("mousedown", (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
  tooltip.addEventListener("mouseup", (event) => {
    event.stopPropagation();
  });
  tooltip.addEventListener("click", (event) => {
    event.stopPropagation();
  });

  // Listen for text selection
  document.addEventListener("mouseup", (e) => {
    const selection = window.getSelection();
    const text = selection.toString().trim();

    // Only show if selecting within transcript
    const isInTranscript = transcriptList.contains(selection.anchorNode);

    // Allow any selection length (removed 10+ char requirement)
    if (text.length > 0 && isInTranscript) {
      selectedText = text;
      const anchorEl =
        selection.anchorNode?.nodeType === 1
          ? selection.anchorNode
          : selection.anchorNode?.parentElement;
      selectedTimestampSeconds =
        Number(anchorEl?.closest?.(".transcript-entry")?.dataset?.seconds) || 0;

      // Position the tooltip near the selection
      const range = selection.getRangeAt(0);
      const rect = range.getBoundingClientRect();

      tooltip.style.display = "block";
      tooltip.style.top = `${rect.bottom + window.scrollY + 8}px`;
      tooltip.style.left = `${rect.left + rect.width / 2}px`;
    } else {
      tooltip.style.display = "none";
    }
  });

  // Hide tooltip when clicking elsewhere
  document.addEventListener("mousedown", (e) => {
    if (!tooltip.contains(e.target)) {
      tooltip.style.display = "none";
    }
  });

  // Handle explain button click
  tooltip
    .querySelector(".explain-btn")
    .addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!selectedText) return;

      tooltip.style.display = "none";
      await showExplanation(selectedText);
    });

  // Handle save-to-library button click
  tooltip
    .querySelector(".selection-save-btn")
    .addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!selectedText) return;

      tooltip.style.display = "none";
      await saveSelectedText(selectedText, selectedTimestampSeconds);
    });
}

/**
 * Classifies selected transcript text into a library item type:
 * one word -> "word", a short group of words -> "phrase", anything long
 * enough or sentence-ending -> "sentence".
 */
function classifySelectedText(text) {
  const trimmed = String(text || "").trim();
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length === 0) return "";
  if (words.length === 1) return "word";
  if (words.length >= 6 || /[.!?]["'”’)]?\s*$/.test(trimmed)) return "sentence";
  return "phrase";
}

/**
 * Saves text selected in the transcript into the learning library as a
 * word, phrase, or sentence. Single words prefer the instant offline gloss
 * and the dictionary API for phonetic and definitions; phrases and
 * sentences get a Chinese meaning from the free translation API. Silent and
 * zero-cost on every failure path, and never duplicates an existing item.
 */
async function saveSelectedText(text, seconds, videoId = currentVideoId) {
  if (!videoId) return { success: false };
  const type = classifySelectedText(text);
  if (!type) return { success: false };

  const items = await YTD_LIBRARY.store().getByVideo(videoId);
  const existing = items.find(
    (it) => it.type === type && it.text === String(text).trim(),
  );
  if (existing) {
    await refreshStudyViews();
    return { success: true, existing: true };
  }

  let zh = "";
  let phonetic = "";
  let definitions = [];
  if (type === "word") {
    const entry = lookupEntry(String(text).toLowerCase());
    if (entry?.z) zh = entry.z;
    const lookup = await chrome.runtime.sendMessage({
      action: "lookupWord",
      word: String(text).trim(),
    });
    if (lookup?.success) {
      phonetic = lookup.result.phonetic || "";
      definitions = Array.isArray(lookup.result.definitions)
        ? lookup.result.definitions
        : [];
    }
  }
  if (!zh) {
    const translated = await chrome.runtime.sendMessage({
      action: "translateWordZh",
      word: String(text).trim(),
    });
    zh = translated?.success && translated.translation ? translated.translation : "";
  }

  const result = await YTD_LIBRARY.store().addItem({
    type,
    word: type === "word" ? String(text).trim().toLowerCase() : "",
    text: String(text).trim(),
    zh,
    phonetic,
    definitions,
    source: makeSource(
      videoId,
      currentVideoTitle,
      currentChannelName,
      Number(seconds) || 0,
    ),
  });
  await refreshStudyViews();
  markSavedLibraryInTranscript();
  return { success: true, item: result.item };
}

/**
 * Shows the explanation modal and fetches it from the configured AI provider.
 */
async function showExplanation(selectedText) {
  // Create modal
  const modal = document.createElement("div");
  modal.id = "explainModal";
  modal.className = "explain-modal-overlay";
  modal.innerHTML = `
    <div class="explain-modal">
      <div class="explain-modal-header">
        <div class="explain-modal-title">Explain</div>
        <button class="explain-modal-close" id="closeExplain">✕</button>
      </div>
      <div class="explain-selected-text">"${escapeHtml(selectedText.substring(0, 200))}${selectedText.length > 200 ? "..." : ""}"</div>
      <div class="explain-modal-content" id="explanationContent">
        <div class="explain-loading">
          <div class="loading-bar"></div>
          <span>Analyzing...</span>
        </div>
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  // Close handlers
  document
    .getElementById("closeExplain")
    .addEventListener("click", () => modal.remove());
  modal.addEventListener("click", (e) => {
    if (e.target === modal) modal.remove();
  });

  // Get some context around the selection from the transcript
  const transcriptContext = getTranscriptContext(selectedText);

  // Fetch explanation
  try {
    const result = await chrome.runtime.sendMessage({
      action: "explainSelection",
      selectedText: selectedText,
      transcriptContext: transcriptContext,
      videoTitle: currentVideoTitle,
    });

    const contentDiv = document.getElementById("explanationContent");
    if (result.success) {
      contentDiv.innerHTML = `<div class="explain-text">${escapeHtml(result.explanation).replace(/\n\n/g, "</p><p>").replace(/\n/g, "<br>")}</div>`;
    } else {
      contentDiv.innerHTML = `<div class="explain-error">Failed to get explanation: ${escapeHtml(result.error)}</div>`;
    }
  } catch (error) {
    const contentDiv = document.getElementById("explanationContent");
    contentDiv.innerHTML = `<div class="explain-error">Error: ${escapeHtml(error.message)}</div>`;
  }
}

/**
 * Gets surrounding context from the transcript for the selected text.
 */
function getTranscriptContext(selectedText) {
  const fullText = currentTranscriptText || "";
  const index = fullText.indexOf(selectedText);

  if (index === -1) return "";

  // Get 200 chars before and after
  const start = Math.max(0, index - 200);
  const end = Math.min(fullText.length, index + selectedText.length + 200);

  return fullText.substring(start, end);
}

// ============================================================
// CACHING
// ============================================================

/**
 * Saves the current digest results to persistent local storage.
 * Results survive browser restarts — reopening the same video loads from cache
 * without consuming API tokens or Supadata calls.
 * Cache expires after 30 days. Oldest entries evicted when > 20 videos cached.
 */
async function saveToCache(videoId) {
  if (!videoId || !currentTranscript) return;

  try {
    // Persist semantic-segment translations for this video.
    const paragraphCacheForVideo = {};
    for (const [key, value] of transcriptParagraphCache.entries()) {
      if (key.startsWith(`${videoId}:`)) {
        paragraphCacheForVideo[key] = value;
      }
    }

    const cacheData = {
      analysis: currentAnalysis, // May be null if not yet analyzed
      transcript: currentTranscript,
      transcriptText: currentTranscriptText,
      transcriptTimestamped: currentTranscriptTimestamped,
      transcriptLanguage: currentTranscriptLanguage,
      videoTitle: currentVideoTitle,
      channelName: currentChannelName,
      paragraphCache: paragraphCacheForVideo,
      timestamp: Date.now(),
    };

    await chrome.storage.local.set({ [`digest_${videoId}`]: cacheData });
    debugLog(
      "Saved to cache:",
      videoId,
      currentAnalysis ? "(with analysis)" : "(transcript only)",
    );

    // Evict old entries if we have more than 20 videos cached
    await evictOldCacheEntries(20);
  } catch (error) {
    console.error("Cache save error:", error);
  }
}

/**
 * Keeps the cache from growing unbounded.
 * Removes the oldest entries when we exceed maxEntries videos.
 *
 * @param {number} maxEntries - Maximum number of cached videos to keep
 */
async function evictOldCacheEntries(maxEntries) {
  try {
    const allData = await chrome.storage.local.get(null);
    let digestKeys = Object.keys(allData).filter((k) =>
      k.startsWith("digest_"),
    );
    const THIRTY_DAYS = 30 * 24 * 60 * 60 * 1000;
    const expired = digestKeys.filter((key) => {
      const timestamp = Number(allData[key]?.timestamp) || 0;
      return Date.now() - timestamp > THIRTY_DAYS;
    });
    if (expired.length) {
      await chrome.storage.local.remove(expired);
      const expiredSet = new Set(expired);
      digestKeys = digestKeys.filter((key) => !expiredSet.has(key));
    }

    if (digestKeys.length <= maxEntries) return;

    // Sort by timestamp (oldest first) and remove excess
    const sorted = digestKeys
      .map((k) => ({ key: k, ts: allData[k]?.timestamp || 0 }))
      .sort((a, b) => a.ts - b.ts);

    const toRemove = sorted
      .slice(0, sorted.length - maxEntries)
      .map((e) => e.key);
    if (toRemove.length > 0) {
      await chrome.storage.local.remove(toRemove);
      debugLog(`[YouTube Digest] Evicted ${toRemove.length} old cache entries`);
    }
  } catch (error) {
    console.error("Cache eviction error:", error);
  }
}

/**
 * Loads digest results from persistent local storage.
 * Returns null if not cached or expired (30-day expiry).
 */
async function loadFromCache(videoId) {
  if (!videoId) return null;

  try {
    const result = await chrome.storage.local.get(`digest_${videoId}`);
    const cached = result[`digest_${videoId}`];

    if (!cached) return null;

    // Cache expires after 30 days
    const THIRTY_DAYS = 30 * 24 * 60 * 60 * 1000;
    if (Date.now() - cached.timestamp > THIRTY_DAYS) {
      await chrome.storage.local.remove(`digest_${videoId}`);
      return null;
    }

    return cached;
  } catch (error) {
    console.error("Cache load error:", error);
    return null;
  }
}

/**
 * Updates the cache after enhance or translation operations.
 */
async function updateCache() {
  if (currentVideoId) {
    await saveToCache(currentVideoId);
  }
}

// ============================================================
// LEARNING LIBRARY — word highlighting, lookup popup, study tabs
// ============================================================

/**
 * Loads the normalized learning settings (target exam, difficulty, display
 * toggles) from storage. Everything has a default, so a missing or legacy
 * settings blob never breaks highlighting.
 */
async function loadSettings() {
  const stored = await chrome.storage.local.get(YTD_SETTINGS.STORAGE_KEY);
  currentSettings =
    typeof YTD_SETTINGS.normalize === "function"
      ? YTD_SETTINGS.normalize(stored[YTD_SETTINGS.STORAGE_KEY])
      : YTD_SETTINGS.DEFAULTS;
}

function getEnabledLevels(settings = currentSettings) {
  const difficulty = settings?.difficulty;
  return Array.isArray(difficulty) && difficulty.length
    ? difficulty
    : ["cet4", "cet6", "ielts", "spoken"];
}

/**
 * Re-applies the transcript highlight when the user flips the highlight
 * settings from the options page, without needing to reload the panel. The
 * translated modes re-render from their paragraph cache, so toggling the
 * switch never triggers a fresh AI translation.
 */
function setupSettingsChangeListener() {
  if (!chrome.storage?.onChanged?.addListener) return;
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    const change = changes?.[YTD_SETTINGS.STORAGE_KEY];
    if (!change) return;
    const normalize = (value) =>
      value && typeof value === "object"
        ? YTD_SETTINGS.normalize(value)
        : YTD_SETTINGS.DEFAULTS;
    const before = normalize(change.oldValue).highlightNonBasic;
    const after = normalize(change.newValue).highlightNonBasic;
    if (before === after) return;
    loadSettings().then(() => {
      if (!currentTranscript) return;
      if (currentTranscriptMode === "original") renderTranscript();
      else translateTranscript();
    });
  });
}

const ENGLISH_WORD_PATTERN = /[A-Za-z][A-Za-z'-]*/g;

/**
 * Splits English text into word tokens with positions so the decorator can
 * rebuild a text node around them. Non-English runs are left untouched.
 */
function tokenizeEnglishWords(text) {
  const tokens = [];
  const pattern = new RegExp(ENGLISH_WORD_PATTERN.source, "g");
  let match;
  while ((match = pattern.exec(String(text || "")))) {
    tokens.push({
      word: match[0],
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  return tokens;
}

function wordlistEntry(word) {
  const words =
    typeof YTD_WORDLISTS === "object" && YTD_WORDLISTS?.words
      ? YTD_WORDLISTS.words
      : null;
  return words ? words[String(word).toLowerCase()] : undefined;
}

/**
 * Looks a word up in the bundled offline glossary (data/glossary.js). The
 * glossary is a generated high-frequency EN->ZH subset; it supplies a Chinese
 * gloss (`z`) and, when known, an IPA phonetic (`ph`) for words the graded
 * wordlist does not cover. It never participates in highlighting.
 */
function glossaryEntry(word) {
  const words =
    typeof YTD_GLOSSARY === "object" && YTD_GLOSSARY?.words
      ? YTD_GLOSSARY.words
      : null;
  return words ? words[String(word).toLowerCase()] : undefined;
}

/**
 * Popup lookup chain: the graded wordlist first (level + gloss + spoken
 * forms), then the offline glossary (gloss + phonetic). Online sources are
 * merged separately and may override the phonetic.
 */
function lookupEntry(word) {
  return wordlistEntry(word) || glossaryEntry(word);
}

let basicWordSet = null;

/**
 * True when the word is on the everyday-basic list, i.e. the learner almost
 * certainly already knows it and it should stay visually quiet.
 */
function isBasicWord(word) {
  if (basicWordSet === null) {
    basicWordSet = new Set(
      typeof YTD_BASIC_WORDS === "object" &&
        Array.isArray(YTD_BASIC_WORDS?.words)
        ? YTD_BASIC_WORDS.words
        : [],
    );
  }
  return basicWordSet.has(String(word).toLowerCase());
}

/**
 * Whether transcript words outside the everyday-basic list should get the
 * dashed "not basic" highlight. Defaults on; the settings page can turn it
 * off. Also requires the static basic list to actually be loaded.
 */
function shouldHighlightNonBasic(settings = currentSettings) {
  return (
    settings?.highlightNonBasic !== false &&
    typeof YTD_BASIC_WORDS === "object" &&
    Array.isArray(YTD_BASIC_WORDS?.words) &&
    YTD_BASIC_WORDS.words.length > 0
  );
}

/**
 * Decides which highlighting classes a transcript word gets, in priority
 * order: a graded word matching an enabled level gets the hard-word highlight
 * plus its level classes; otherwise, when non-basic highlighting is on and the
 * word is outside the everyday-basic list, it gets a subtle general underline.
 * Anything else stays plain (still clickable).
 */
function highlightClassesForWord(word, enabledLevels, highlightNonBasic) {
  const entry = wordlistEntry(word);
  const levelMatch =
    entry &&
    Array.isArray(entry.l) &&
    enabledLevels.some((level) => entry.l.includes(level));
  if (levelMatch) {
    return [
      "ytd-word--hard",
      ...entry.l.map((level) => `ytd-word--${level}`),
    ];
  }
  if (highlightNonBasic && !isBasicWord(word)) {
    return ["ytd-word--general"];
  }
  return [];
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Marks the looked-up word in its original sentence (safe HTML). */
function highlightWordInSentence(sentence, word) {
  const escaped = escapeHtml(sentence);
  if (!word) return escaped;
  return escaped.replace(
    new RegExp(`(${escapeRegExp(word)})`, "i"),
    "<mark>$1</mark>",
  );
}

/**
 * Finds the first saved phrase that appears in `text`, requiring word
 * boundaries so "cozy" does not match inside "cozier". Returns
 * { start, end, phraseIndex } or null. Case-insensitive.
 */
function findPhraseMatch(text, phrases) {
  const source = String(text || "");
  if (!source || !Array.isArray(phrases) || !phrases.length) return null;
  const lower = source.toLowerCase();
  for (let i = 0; i < phrases.length; i++) {
    const phrase = String(phrases[i] || "").trim().toLowerCase();
    if (!phrase) continue;
    let index = lower.indexOf(phrase);
    while (index !== -1) {
      const beforeOk =
        index === 0 || !/[A-Za-z0-9]/.test(source[index - 1]);
      const end = index + phrase.length;
      const afterOk = end >= source.length || !/[A-Za-z0-9]/.test(source[end]);
      if (beforeOk && afterOk) {
        return { start: index, end, phraseIndex: i };
      }
      index = lower.indexOf(phrase, index + 1);
    }
  }
  return null;
}

/**
 * Reduces library items for the current video into the saved-marks shape
 * decorateSegmentCopy understands: lowercased saved words plus the raw text
 * of saved phrases. Sentences are deliberately not marked (they would light
 * up whole lines).
 */
function buildSavedMarks(items) {
  const list = Array.isArray(items) ? items : [];
  return {
    phrases: list
      .filter((it) => it?.type === "phrase" && it?.text)
      .map((it) => it.text),
    words: new Set(
      list
        .filter((it) => it?.type === "word" && it?.word)
        .map((it) => it.word.toLowerCase()),
    ),
  };
}

/**
 * Strips saved marks and word spans back to plain text so decorateSegmentCopy
 * can re-run idempotently (mode switches, library refreshes). The green
 * checkmark itself is a CSS pseudo-element, so it never appears in textContent.
 */
function resetSegmentDecoration(target) {
  target.querySelectorAll(".ytd-word").forEach((wordEl) => {
    const parent = wordEl.parentNode;
    parent.insertBefore(document.createTextNode(wordEl.textContent), wordEl);
    parent.removeChild(wordEl);
  });
  target.querySelectorAll(".ytd-saved-phrase").forEach((phraseEl) => {
    const parent = phraseEl.parentNode;
    while (phraseEl.firstChild) {
      parent.insertBefore(phraseEl.firstChild, phraseEl);
    }
    parent.removeChild(phraseEl);
  });
}

/**
 * Wraps every English word in a transcript row in a clickable .ytd-word span.
 * highlightClassesForWord decides the highlight: graded words matching an
 * enabled difficulty get the "hard word" treatment, words outside the
 * everyday-basic list get a subtle underline when non-basic highlighting is
 * on. Only text nodes are touched, so <i>/<b>/<br> subtitle markup and
 * translation rows survive. When `saved` (from buildSavedMarks) is passed,
 * saved phrases are wrapped green as a whole and saved words get a checkmark.
 * Idempotent: existing marks are stripped first, so re-decoration is safe.
 */
function decorateSegmentCopy(
  rowEl,
  enabledLevels,
  highlightNonBasic = shouldHighlightNonBasic(),
  saved = null,
) {
  if (!rowEl) return;
  const target =
    rowEl.querySelector(".transcript-original") ||
    rowEl.querySelector(".transcript-text");
  if (!target) return;

  resetSegmentDecoration(target);

  const savedPhrases = saved?.phrases || [];
  const savedWords = saved?.words || new Set();

  // Pass 1: wrap saved phrases that sit inside a single text node. A phrase
  // split across subtitle markup is left alone; subtitle text is usually a
  // plain run, so the common case is covered.
  if (savedPhrases.length) {
    const phraseWalker = document.createTreeWalker(
      target,
      NodeFilter.SHOW_TEXT,
    );
    const phraseTextNodes = [];
    while (phraseWalker.nextNode()) phraseTextNodes.push(phraseWalker.currentNode);
    for (const node of phraseTextNodes) {
      if (node.parentElement?.classList.contains("ytd-saved-phrase")) continue;
      const match = findPhraseMatch(node.nodeValue, savedPhrases);
      if (!match) continue;
      const wrapper = document.createElement("span");
      wrapper.className = "ytd-saved-phrase";
      wrapper.textContent = node.nodeValue.slice(match.start, match.end);
      const before = document.createTextNode(
        node.nodeValue.slice(0, match.start),
      );
      const after = document.createTextNode(node.nodeValue.slice(match.end));
      node.parentNode.insertBefore(after, node);
      node.parentNode.insertBefore(wrapper, node);
      node.parentNode.insertBefore(before, node);
      node.parentNode.removeChild(node);
    }
  }

  // Pass 2: wrap every word. This walker descends into the phrase spans too.
  const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
  const textNodes = [];
  while (walker.nextNode()) textNodes.push(walker.currentNode);

  for (const node of textNodes) {
    const text = node.nodeValue;
    const tokens = tokenizeEnglishWords(text);
    if (!tokens.length) continue;

    const pieces = [];
    let cursor = 0;
    for (const token of tokens) {
      if (token.start > cursor) {
        pieces.push(document.createTextNode(text.slice(cursor, token.start)));
      }
      const classes = highlightClassesForWord(
        token.word,
        enabledLevels,
        highlightNonBasic,
      );
      const span = document.createElement("span");
      span.className = classes.length
        ? `ytd-word ${classes.join(" ")}`
        : "ytd-word";
      span.dataset.word = token.word;
      span.textContent = token.word;
      if (savedWords.has(token.word.toLowerCase())) {
        span.classList.add("ytd-word--saved");
      }
      pieces.push(span);
      cursor = token.end;
    }
    if (cursor < text.length) {
      pieces.push(document.createTextNode(text.slice(cursor)));
    }
    node.replaceWith(...pieces);
  }
}

/**
 * Re-applies saved-library marks to every transcript row for the current
 * video: saved words get a green checkmark + hover tooltip, saved phrases are
 * wrapped in a green highlight. Loads the library asynchronously and re-runs
 * decoration, so it is safe to call after a save or a re-render.
 */
async function markSavedLibraryInTranscript() {
  if (!currentVideoId) return;
  let items = [];
  try {
    items = await YTD_LIBRARY.store().getByVideo(currentVideoId);
  } catch (error) {
    debugLog("Failed to load library for transcript marks:", error);
    return;
  }
  const saved = buildSavedMarks(items);
  const levels = getEnabledLevels();
  const highlightNonBasic = shouldHighlightNonBasic();
  document.querySelectorAll(".transcript-entry").forEach((row) => {
    if (!row.isConnected) return;
    decorateSegmentCopy(row, levels, highlightNonBasic, saved);
  });
}

/**
 * Capture-phase listener on the transcript list. Word spans are caught BEFORE
 * the row's bubble-phase seek handler, so a word click opens the lookup while
 * a background click still seeks. Drag-selection clicks stay inert.
 */
function setupWordClickInterception() {
  const transcriptList = document.getElementById("transcriptList");
  if (!transcriptList) return;
  transcriptList.addEventListener(
    "click",
    (event) => {
      const wordEl = event.target?.closest
        ? event.target.closest(".ytd-word")
        : null;
      if (!wordEl) return;
      if (hasNonCollapsedTextSelection()) return;
      event.preventDefault();
      event.stopPropagation();
      const row = wordEl.closest(".transcript-entry");
      const sentence =
        row?.querySelector(".transcript-original")?.textContent ||
        row?.querySelector(".transcript-text")?.textContent ||
        "";
      openWordLookup(
        wordEl.dataset.word,
        sentence,
        Number(row?.dataset.seconds) || 0,
      );
    },
    true,
  );
}

/** Pure source-builder shared by every library item saved from the panel. */
function makeSource(videoId, videoTitle, channelName, seconds) {
  const timestampSeconds = Math.max(0, Math.floor(Number(seconds) || 0));
  const minutes = Math.floor(timestampSeconds / 60);
  const secs = timestampSeconds % 60;
  const timestamp = `${minutes}:${String(secs).padStart(2, "0")}`;
  let timestampedUrl = "";
  if (
    videoId &&
    typeof YTD_SETTINGS === "object" &&
    typeof YTD_SETTINGS.canonicalYouTubeUrl === "function"
  ) {
    try {
      timestampedUrl = `${YTD_SETTINGS.canonicalYouTubeUrl(
        videoId,
      )}&t=${timestampSeconds}s`;
    } catch (error) {
      timestampedUrl = "";
    }
  }
  return {
    videoId: videoId || "",
    videoTitle: videoTitle || "",
    channelName: channelName || "",
    timestampSeconds,
    timestamp,
    timestampedUrl,
  };
}

// --- Word lookup popup ---

function openWordLookup(word, sentence, seconds) {
  const lower = String(word || "").toLowerCase();
  const entry = lookupEntry(lower) || {};
  wordLookupState = {
    word: lower,
    sentence: String(sentence || "").trim(),
    seconds: Number(seconds) || 0,
    entry,
    phonetic: entry.ph || "",
    definitions: [],
    itemId: null,
    lookupFailed: false,
    deepDive: null,
    studyNote: null,
  };
  showWordLookup();
  renderWordLookupLocal();
  mergeWordLookupOnline(lower);
}

function showWordLookup() {
  const popup = document.getElementById("wordLookupPopup");
  if (!popup) return;
  popup.style.display = "flex";
  document.getElementById("wordLookupBody").innerHTML = "";
  document.getElementById("wordLookupDeepDiveSection").innerHTML = "";
  document.getElementById("wordLookupStudySection").innerHTML = "";
  document.getElementById("wordLookupSaveBtn").disabled = false;
  document.getElementById("wordLookupDeepDiveBtn").disabled = false;
  document.getElementById("wordLookupStudyBtn").disabled = false;
}

function closeWordLookup() {
  const popup = document.getElementById("wordLookupPopup");
  if (popup) popup.style.display = "none";
}

function renderWordLookupLocal() {
  const state = wordLookupState;
  if (!state) return;
  document.getElementById("wordLookupWord").textContent = state.word;
  document.getElementById("wordLookupPhonetic").textContent =
    state.phonetic || "";

  const levelsEl = document.getElementById("wordLookupLevels");
  levelsEl.textContent = "";
  if (Array.isArray(state.entry?.l)) {
    state.entry.l.forEach((level) => {
      const pill = document.createElement("span");
      pill.className = `level-pill level-pill--${level}`;
      pill.textContent = String(level).toUpperCase();
      levelsEl.appendChild(pill);
    });
  }

  const body = document.getElementById("wordLookupBody");
  body.innerHTML = "";
  if (state.entry?.z) {
    const zh = document.createElement("div");
    zh.id = "wordLookupZh";
    zh.className = "word-lookup-zh";
    zh.textContent = state.entry.z;
    body.appendChild(zh);
  }
  if (state.sentence) {
    const sentenceEl = document.createElement("div");
    sentenceEl.className = "word-lookup-sentence";
    sentenceEl.innerHTML = `<span class="word-lookup-sentence-label">原句</span> ${highlightWordInSentence(
      state.sentence,
      state.word,
    )}`;
    body.appendChild(sentenceEl);
  }
  const definitions = document.createElement("div");
  definitions.id = "wordLookupDefinitions";
  definitions.className = "word-lookup-definitions";
  definitions.innerHTML =
    '<span class="word-lookup-note">正在获取在线释义…</span>';
  body.appendChild(definitions);
}

async function mergeWordLookupOnline(word) {
  const result = await chrome.runtime.sendMessage({
    action: "lookupWord",
    word,
  });
  const definitionsEl = document.getElementById("wordLookupDefinitions");
  if (!definitionsEl || !wordLookupState) return;
  if (!result?.success) {
    wordLookupState.lookupFailed = true;
    definitionsEl.innerHTML =
      '<span class="word-lookup-note">在线释义暂不可用</span>';
  } else {
    // The online phonetic is more authoritative than the offline one; keep the
    // offline value only when the API had none.
    if (result.result.phonetic) {
      wordLookupState.phonetic = result.result.phonetic;
      document.getElementById("wordLookupPhonetic").textContent =
        wordLookupState.phonetic;
    }
    wordLookupState.definitions = Array.isArray(result.result.definitions)
      ? result.result.definitions
      : [];
    renderWordLookupDefinitions(wordLookupState.definitions);
  }
  // Chinese fallback for words the offline glossary did not cover.
  if (!wordLookupState.entry.z) {
    mergeWordLookupZh(word);
  }
}

/**
 * Zero-cost fallback Chinese gloss: a free, keyless translation API fills in
 * the gloss for words absent from the bundled glossary. Silent on failure, so
 * the popup never blocks on it.
 */
async function mergeWordLookupZh(word) {
  const result = await chrome.runtime.sendMessage({
    action: "translateWordZh",
    word,
  });
  if (!wordLookupState || !result?.success || !result.translation) return;
  wordLookupState.entry = { ...wordLookupState.entry, z: result.translation };
  renderWordLookupZh(result.translation);
}

function renderWordLookupZh(zh) {
  const body = document.getElementById("wordLookupBody");
  if (!body || !zh) return;
  let el = document.getElementById("wordLookupZh");
  if (!el) {
    el = document.createElement("div");
    el.id = "wordLookupZh";
    el.className = "word-lookup-zh";
    body.insertBefore(el, body.firstChild);
  }
  el.textContent = zh;
}

function renderWordLookupDefinitions(definitions) {
  const definitionsEl = document.getElementById("wordLookupDefinitions");
  if (!definitionsEl) return;
  if (!definitions.length) {
    definitionsEl.innerHTML = '<span class="word-lookup-note">暂无在线释义</span>';
    return;
  }
  definitionsEl.innerHTML = "";
  definitions.forEach((def) => {
    const item = document.createElement("div");
    item.className = "word-definition";
    item.innerHTML = `${
      def.pos
        ? `<span class="word-definition-pos">${escapeHtml(def.pos)}</span>`
        : ""
    } <span>${escapeHtml(def.en)}</span>`;
    definitionsEl.appendChild(item);
  });
}

function setupWordLookup() {
  document.getElementById("wordLookupClose")?.addEventListener("click", () => {
    closeWordLookup();
  });
  document.getElementById("wordLookupPopup")?.addEventListener(
    "click",
    (event) => {
      if (event.target === document.getElementById("wordLookupPopup")) {
        closeWordLookup();
      }
    },
  );
  document.getElementById("wordLookupSaveBtn")?.addEventListener("click", () => {
    saveLookupWord();
  });
  document
    .getElementById("wordLookupDeepDiveBtn")
    ?.addEventListener("click", () => {
      runLookupDeepDive();
    });
  document.getElementById("wordLookupStudyBtn")?.addEventListener("click", () => {
    runLookupStudySentence();
  });
}

async function findLibraryItemByWord(word) {
  const items = await YTD_LIBRARY.store().getAll();
  const lower = String(word).toLowerCase();
  return (
    items.find(
      (item) =>
        item.type === "word" &&
        String(item.word || "").toLowerCase() === lower &&
        item.source?.videoId === currentVideoId,
    ) || null
  );
}

async function findLibrarySentence(text) {
  const items = await YTD_LIBRARY.store().getAll();
  const normalized = String(text || "").trim();
  return (
    items.find(
      (item) =>
        item.type === "sentence" &&
        item.text === normalized &&
        item.source?.videoId === currentVideoId,
    ) || null
  );
}

function flashWordButton(id, text) {
  const button = document.getElementById(id);
  if (!button) return;
  const original = button.textContent;
  button.textContent = text;
  setTimeout(() => {
    button.textContent = original;
  }, 1800);
}

async function saveLookupWord() {
  const state = wordLookupState;
  if (!state || !currentVideoId) return;
  const existing = await findLibraryItemByWord(state.word);
  if (existing) {
    state.itemId = existing.id;
    flashWordButton("wordLookupSaveBtn", "已在库中");
    return;
  }
  const result = await YTD_LIBRARY.store().addItem({
    type: state.word.split(/\s+/).length > 1 ? "phrase" : "word",
    word: state.word,
    text: state.sentence || state.word,
    zh: state.entry?.z || "",
    level: state.entry?.l?.[0] || "",
    phonetic: state.phonetic,
    definitions: state.definitions,
    deepDive: state.deepDive,
    source: makeSource(
      currentVideoId,
      currentVideoTitle,
      currentChannelName,
      state.seconds,
    ),
  });
  state.itemId = result.item.id;
  flashWordButton("wordLookupSaveBtn", "已收藏 ✓");
  await refreshStudyViews();
  markSavedLibraryInTranscript();
}

async function runLookupDeepDive() {
  const state = wordLookupState;
  if (!state) return;
  const section = document.getElementById("wordLookupDeepDiveSection");
  const button = document.getElementById("wordLookupDeepDiveBtn");
  section.innerHTML =
    '<div class="study-loading"><div class="loading-bar"></div><span>正在深挖这个词的用法…</span></div>';
  button.disabled = true;
  const result = await chrome.runtime.sendMessage({
    action: "deepDiveWord",
    word: state.word,
    sentence: state.sentence,
    videoTitle: currentVideoTitle,
  });
  button.disabled = false;
  if (!result?.success) {
    section.innerHTML = `<div class="study-error">${escapeHtml(
      result?.error || "深挖失败",
    )}</div>`;
    return;
  }
  state.deepDive = result.deepDive;
  section.innerHTML = renderDeepDiveHtml(result.deepDive);
  if (state.itemId) {
    await YTD_LIBRARY.store().updateItem(state.itemId, {
      deepDive: result.deepDive,
    });
  }
}

function renderDeepDiveHtml(deepDive) {
  const collocations = (deepDive.collocations || [])
    .map((c) => `<span class="collocation-chip">${escapeHtml(c)}</span>`)
    .join("");
  const lines = [];
  if (deepDive.meaning)
    lines.push(`<p class="study-card-line"><b>含义</b> ${escapeHtml(deepDive.meaning)}</p>`);
  if (collocations)
    lines.push(
      `<p class="study-card-line"><b>搭配</b></p><div class="collocation-row">${collocations}</div>`,
    );
  if (deepDive.tone)
    lines.push(`<p class="study-card-line"><b>语气</b> ${escapeHtml(deepDive.tone)}</p>`);
  if (deepDive.register)
    lines.push(`<p class="study-card-line"><b>语域</b> ${escapeHtml(deepDive.register)}</p>`);
  if (deepDive.example)
    lines.push(`<p class="study-card-line"><b>例句</b> ${escapeHtml(deepDive.example)}</p>`);
  if (deepDive.why)
    lines.push(`<p class="study-card-line"><b>为什么</b> ${escapeHtml(deepDive.why)}</p>`);
  return `<div class="study-card"><div class="study-card-title">为什么这么用</div>${lines.join(
    "",
  )}</div>`;
}

async function runLookupStudySentence() {
  const state = wordLookupState;
  if (!state || !state.sentence || !currentVideoId) return;

  // The sentence is always its own library item, separate from the word saved
  // by 收藏. Find-or-create it so the AI study note lands on the sentence.
  const existing = await findLibrarySentence(state.sentence);
  const sentenceItem =
    existing ||
    (
      await YTD_LIBRARY.store().addItem({
        type: "sentence",
        text: state.sentence,
        source: makeSource(
          currentVideoId,
          currentVideoTitle,
          currentChannelName,
          state.seconds,
        ),
      })
    ).item;
  state.itemId = sentenceItem.id;
  await refreshStudyViews();

  const section = document.getElementById("wordLookupStudySection");
  const button = document.getElementById("wordLookupStudyBtn");
  section.innerHTML =
    '<div class="study-loading"><div class="loading-bar"></div><span>正在拆解句型…</span></div>';
  button.disabled = true;
  const result = await chrome.runtime.sendMessage({
    action: "studySentence",
    sentence: state.sentence,
    videoTitle: currentVideoTitle,
  });
  button.disabled = false;
  if (!result?.success) {
    section.innerHTML = `<div class="study-error">${escapeHtml(
      result?.error || "拆解失败",
    )}。句子已收藏到本片学习。</div>`;
    return;
  }
  state.studyNote = result.studyNote;
  section.innerHTML = renderStudyNoteHtml(result.studyNote);
  await YTD_LIBRARY.store().updateItem(state.itemId, {
    studyNote: result.studyNote,
  });
}

function renderStudyNoteHtml(note) {
  const alternatives = (note.alternatives || [])
    .map((alt) => `<li>${escapeHtml(alt)}</li>`)
    .join("");
  const lines = [];
  if (note.structure)
    lines.push(`<p class="study-card-line"><b>结构</b> ${escapeHtml(note.structure)}</p>`);
  if (note.meaning)
    lines.push(`<p class="study-card-line"><b>意思</b> ${escapeHtml(note.meaning)}</p>`);
  if (note.tone)
    lines.push(`<p class="study-card-line"><b>语气</b> ${escapeHtml(note.tone)}</p>`);
  if (alternatives)
    lines.push(
      `<p class="study-card-line"><b>换种说法</b></p><ul class="study-alternatives">${alternatives}</ul>`,
    );
  if (note.rewrite)
    lines.push(`<p class="study-card-line"><b>仿写</b> ${escapeHtml(note.rewrite)}</p>`);
  return `<div class="study-card"><div class="study-card-title">句型拆解</div>${lines.join(
    "",
  )}</div>`;
}

// --- 本片学习 tab ---

function groupLibraryItemsByType(items) {
  const groups = { word: [], phrase: [], sentence: [], expression: [] };
  for (const item of items) {
    if (groups[item.type]) groups[item.type].push(item);
  }
  return groups;
}

async function renderVideoStudyTab() {
  const container = document.getElementById("videoStudyList");
  const summary = document.getElementById("videoStudySummary");
  if (!container) return;
  const items = await YTD_LIBRARY.store().getAll();
  const videoItems = items.filter(
    (item) => item.source && item.source.videoId === currentVideoId,
  );
  if (summary) {
    summary.textContent = videoItems.length
      ? `本视频已收藏 ${videoItems.length} 条`
      : "在本视频字幕里点词、收藏或学这句，就会出现在这里。";
  }
  container.innerHTML = "";
  const groups = groupLibraryItemsByType(videoItems);
  const ORDER = ["expression", "sentence", "word", "phrase"];
  const TITLES = {
    expression: "表达",
    sentence: "句子",
    word: "单词",
    phrase: "短语",
  };
  let total = 0;
  for (const type of ORDER) {
    const itemsInGroup = groups[type] || [];
    if (!itemsInGroup.length) continue;
    total += itemsInGroup.length;
    const groupEl = document.createElement("div");
    groupEl.className = "study-group";
    const titleEl = document.createElement("div");
    titleEl.className = "study-group-title";
    titleEl.textContent = `${TITLES[type]}（${itemsInGroup.length}）`;
    groupEl.appendChild(titleEl);
    itemsInGroup.forEach((item) => {
      groupEl.appendChild(renderLibraryItemCard(item, false));
    });
    container.appendChild(groupEl);
  }
  if (!total) {
    container.innerHTML = '<div class="study-empty">还没有收藏。点字幕里的单词试试。</div>';
  }
}

function renderLibraryItemCard(item, showVideoTitle) {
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
    ? `<span class="library-item-source" data-seconds="${item.source.timestampSeconds}">${escapeHtml(
        item.source.timestamp,
      )}</span>`
    : "";
  const videoTitle =
    showVideoTitle && item.source?.videoTitle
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
    .addEventListener("click", async (event) => {
      event.stopPropagation();
      await YTD_LIBRARY.store().removeItem(item.id);
      await refreshStudyViews();
      markSavedLibraryInTranscript();
    });
  const sourceEl = card.querySelector(".library-item-source");
  if (sourceEl) {
    sourceEl.addEventListener("click", () => seekToLibraryItem(item));
  }
  return card;
}

function seekToLibraryItem(item) {
  const source = item.source || {};
  if (source.videoId && source.videoId === currentVideoId) {
    seekTo(source.timestampSeconds);
  } else if (source.timestampedUrl) {
    chrome.tabs.create({ url: source.timestampedUrl });
  }
}

// --- 表达快照 ---

async function generateExpressionSnapshot() {
  if (!currentTranscriptTimestamped) {
    flashSnapshotMessage("先加载字幕才能生成快照。");
    return;
  }
  const button = document.getElementById("snapshotBtn");
  const preview = document.getElementById("snapshotPreview");
  button.disabled = true;
  preview.innerHTML =
    '<div class="study-loading"><div class="loading-bar"></div><span>正在从字幕里找地道表达…</span></div>';
  const result = await chrome.runtime.sendMessage({
    action: "generateExpressionSnapshot",
    transcriptText: currentTranscriptTimestamped,
    videoTitle: currentVideoTitle,
  });
  button.disabled = false;
  if (!result?.success) {
    preview.innerHTML = `<div class="study-error">${escapeHtml(
      result?.error || "生成失败",
    )}</div>`;
    return;
  }
  if (!Array.isArray(result.expressions) || !result.expressions.length) {
    preview.innerHTML =
      '<div class="study-empty">这集没挑出值得学的表达，换个更口语化的视频试试。</div>';
    return;
  }
  await renderSnapshotPreview(result.expressions);
}

async function renderSnapshotPreview(expressions) {
  const preview = document.getElementById("snapshotPreview");
  const items = await YTD_LIBRARY.store().getAll();
  const existing = new Set(
    items
      .filter(
        (item) =>
          item.type === "expression" &&
          item.source?.videoId === currentVideoId,
      )
      .map((item) => String(item.word || item.text || "").toLowerCase()),
  );
  const rows = expressions.map((exp) => ({
    exp,
    checked: !existing.has(String(exp.expression || "").toLowerCase()),
  }));

  preview.innerHTML = "";
  const box = document.createElement("div");
  box.className = "snapshot-preview";
  const title = document.createElement("div");
  title.className = "snapshot-preview-title";
  title.textContent = "预览（勾选要导入的）";
  box.appendChild(title);

  rows.forEach((row, index) => {
    const label = document.createElement("label");
    label.className = "snapshot-row";
    label.innerHTML = `
      <input type="checkbox" class="snapshot-check" data-index="${index}" ${
        row.checked ? "checked" : ""
      }>
      <span class="snapshot-exp">${escapeHtml(row.exp.expression)}</span>
      <span class="snapshot-meaning">${escapeHtml(row.exp.meaning)}</span>
      <span class="snapshot-time">${escapeHtml(row.exp.timestamp)}</span>
    `;
    box.appendChild(label);
  });

  const importButton = document.createElement("button");
  importButton.className = "enhance-btn";
  importButton.id = "snapshotImportBtn";
  importButton.type = "button";
  importButton.textContent = `导入选中（${rows.filter((r) => r.checked).length}）`;
  box.appendChild(importButton);
  preview.appendChild(box);

  box.addEventListener("change", (event) => {
    if (event.target.classList.contains("snapshot-check")) {
      const count = box.querySelectorAll(".snapshot-check:checked").length;
      importButton.textContent = `导入选中（${count}）`;
    }
  });
  importButton.addEventListener("click", async () => {
    await importSnapshotExpressions(rows, box, importButton);
  });
}

async function importSnapshotExpressions(rows, box, button) {
  const selected = rows.filter((row, index) => {
    const check = box.querySelector(`.snapshot-check[data-index="${index}"]`);
    return check && check.checked;
  });
  if (!selected.length) return;
  button.disabled = true;
  button.textContent = "导入中…";
  for (const row of selected) {
    await YTD_LIBRARY.store().addItem({
      type: "expression",
      word: row.exp.expression,
      text: row.exp.context || row.exp.expression,
      zh: row.exp.meaning,
      source: makeSource(
        currentVideoId,
        currentVideoTitle,
        currentChannelName,
        row.exp.timestampSeconds,
      ),
    });
  }
  button.disabled = false;
  button.textContent = `已导入 ${selected.length} 条 ✓`;
  box
    .querySelectorAll(".snapshot-check")
    .forEach((check) => (check.checked = false));
  await renderVideoStudyTab();
}

function flashSnapshotMessage(message) {
  const preview = document.getElementById("snapshotPreview");
  if (!preview) return;
  preview.innerHTML = `<div class="study-error">${escapeHtml(message)}</div>`;
}

// --- 主题拓展 ---

async function generateTopicExtension() {
  if (!currentTranscriptTimestamped) {
    flashTopicMessage("先加载字幕才能生成主题拓展。");
    return;
  }
  const button = document.getElementById("topicBtn");
  const preview = document.getElementById("topicPreview");
  button.disabled = true;
  preview.innerHTML =
    '<div class="study-loading"><div class="loading-bar"></div><span>正在分析主题并拓展学习内容…</span></div>';
  const result = await chrome.runtime.sendMessage({
    action: "generateTopicExtension",
    transcriptText: currentTranscriptTimestamped,
    videoTitle: currentVideoTitle,
    channelName: currentChannelName,
  });
  button.disabled = false;
  if (!result?.success) {
    preview.innerHTML = `<div class="study-error">${escapeHtml(
      result?.message || result?.error || "生成失败",
    )}</div>`;
    return;
  }
  const ext = result.topicExtension;
  if (!ext) {
    preview.innerHTML =
      '<div class="study-error">没有生成出可用内容，请重试。</div>';
    return;
  }
  await renderTopicPreview(ext);
}

async function renderTopicPreview(ext) {
  const preview = document.getElementById("topicPreview");
  const items = await YTD_LIBRARY.store().getAll();
  const existing = new Set(
    items
      .filter((item) => item.source?.videoId === currentVideoId)
      .map((item) => String(item.word || item.text || "").toLowerCase()),
  );

  preview.innerHTML = "";
  const box = document.createElement("div");
  box.className = "snapshot-preview";
  const topicLabel = ext.topicEn
    ? `${ext.topic} · ${ext.topicEn}`
    : ext.topic;
  const title = document.createElement("div");
  title.className = "snapshot-preview-title";
  title.textContent = `主题：${topicLabel} — 勾选要导入的`;
  box.appendChild(title);

  const groups = [
    { key: "words", label: "词汇", rows: ext.words },
    { key: "phrases", label: "短语", rows: ext.phrases },
    { key: "expressions", label: "口语表达", rows: ext.expressions },
  ];
  const flat = [];

  for (const group of groups) {
    const rows = Array.isArray(group.rows) ? group.rows : [];
    if (!rows.length) continue;
    const groupTitle = document.createElement("div");
    groupTitle.className = "topic-group-title";
    groupTitle.textContent = group.label;
    box.appendChild(groupTitle);
    rows.forEach((row, index) => {
      const text = row.word || row.phrase || row.expression || "";
      const secondary = row.phonetic
        ? `${row.phonetic} · ${row.zh || ""}`
        : row.zh || "";
      const label = document.createElement("label");
      label.className = "snapshot-row";
      label.innerHTML = `
        <input type="checkbox" class="snapshot-check" data-group="${group.key}" data-index="${index}" checked>
        <span class="snapshot-exp">${escapeHtml(text)}</span>
        <span class="snapshot-meaning">${escapeHtml(secondary)}</span>
      `;
      box.appendChild(label);
      flat.push({ group: group.key, row, index });
    });
  }

  if (!flat.length) {
    preview.innerHTML =
      '<div class="study-error">主题拓展没有可用内容，请重试。</div>';
    return;
  }

  const importButton = document.createElement("button");
  importButton.className = "enhance-btn";
  importButton.id = "topicImportBtn";
  importButton.type = "button";
  importButton.textContent = `导入选中（${flat.length}）`;
  box.appendChild(importButton);
  preview.appendChild(box);

  box.addEventListener("change", (event) => {
    if (event.target.classList.contains("snapshot-check")) {
      const count = box.querySelectorAll(".snapshot-check:checked").length;
      importButton.textContent = `导入选中（${count}）`;
    }
  });
  importButton.addEventListener("click", async () => {
    await importTopicItems(flat, box, importButton, existing);
  });
}

async function importTopicItems(flat, box, button, existing) {
  const selected = flat.filter((entry) => {
    const check = box.querySelector(
      `.snapshot-check[data-group="${entry.group}"][data-index="${entry.index}"]`,
    );
    return check && check.checked;
  });
  if (!selected.length) return;
  button.disabled = true;
  button.textContent = "导入中…";
  let imported = 0;
  for (const entry of selected) {
    const item = entry.row;
    const text = item.word || item.phrase || item.expression || "";
    if (existing.has(String(text).toLowerCase())) continue;
    const payload =
      entry.group === "words"
        ? {
            type: "word",
            word: String(item.word).toLowerCase(),
            text: item.word,
            zh: item.zh || "",
            phonetic: item.phonetic || "",
          }
        : entry.group === "phrases"
          ? { type: "phrase", text: item.phrase, zh: item.zh || "" }
          : {
              type: "expression",
              word: item.expression,
              text: item.context || item.expression,
              zh: item.zh || "",
            };
    await YTD_LIBRARY.store().addItem({
      ...payload,
      source: makeSource(currentVideoId, currentVideoTitle, currentChannelName, 0),
    });
    imported += 1;
  }
  button.disabled = false;
  button.textContent = `已导入 ${imported} 条 ✓`;
  box
    .querySelectorAll(".snapshot-check")
    .forEach((check) => (check.checked = false));
  await renderVideoStudyTab();
  markSavedLibraryInTranscript();
}

function flashTopicMessage(message) {
  const preview = document.getElementById("topicPreview");
  if (!preview) return;
  preview.innerHTML = `<div class="study-error">${escapeHtml(message)}</div>`;
}

// --- 学习库 tab ---

function filterLibraryItems(items, filters, currentVideoId) {
  return items.filter((item) => {
    if (filters.scopeVideo && item.source?.videoId !== currentVideoId) {
      return false;
    }
    if (filters.type && item.type !== filters.type) return false;
    if (filters.level && item.level !== filters.level) return false;
    if (filters.mastery && item.mastery !== filters.mastery) return false;
    return true;
  });
}

function setLibraryScope(scopeVideo) {
  libraryFilters.scopeVideo = scopeVideo;
  const all = document.getElementById("libraryScopeAll");
  const video = document.getElementById("libraryScopeVideo");
  all?.classList.toggle("active", !scopeVideo);
  all?.setAttribute("aria-pressed", String(!scopeVideo));
  video?.classList.toggle("active", scopeVideo);
  video?.setAttribute("aria-pressed", String(scopeVideo));
  renderLibraryTab();
}

async function renderLibraryTab() {
  const listEl = document.getElementById("libraryList");
  if (!listEl) return;
  const items = await YTD_LIBRARY.store().getAll();
  const filtered = filterLibraryItems(items, libraryFilters, currentVideoId);
  const summary = document.getElementById("librarySummary");
  if (summary) {
    summary.textContent = filtered.length
      ? `共 ${filtered.length} 条`
      : "学习库是空的。在本视频字幕里点词收藏就会出现在这里。";
  }
  listEl.innerHTML = "";
  filtered.forEach((item) => {
    listEl.appendChild(renderLibraryItemCard(item, libraryFilters.scopeVideo));
  });
}

async function exportLibrary(kind) {
  const items = await YTD_LIBRARY.store().getAll();
  const filtered = filterLibraryItems(items, libraryFilters, currentVideoId);
  if (!filtered.length) {
    const summary = document.getElementById("librarySummary");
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

/** Re-renders whichever learning tab is active after the library changes. */
async function refreshStudyViews() {
  const activePanel = document
    .querySelector(".tab-panel.active")
    ?.getAttribute("data-panel");
  if (activePanel === "video-study") await renderVideoStudyTab();
  if (activePanel === "library") await renderLibraryTab();
}

// ============================================================
// AUTO-SCROLL — Follow video playback in transcript
// ============================================================
// While a video plays, the transcript automatically scrolls to show which
// 30-second chunk is currently being spoken. If the user manually scrolls
// (e.g., to read ahead), auto-scroll pauses and a "Follow playback" button
// appears so they can resume it. Highlight always stays active regardless.

/**
 * Starts polling the video's current time and highlighting/scrolling
 * to the matching transcript entry.
 */
function startPlaybackTracking() {
  if (!currentTranscript || !currentTranscript.length) return;

  // Don't restart if already tracking (preserves user's auto-scroll state)
  if (autoScrollInterval) return;

  autoScrollEnabled = true;
  document.getElementById("followPlaybackBtn").style.display = "none";

  // Poll video time every 500ms
  autoScrollInterval = setInterval(() => playbackTrackingTick(), 500);

  // Listen for manual scrolls on the content area
  const contentArea = document.getElementById("contentArea");
  contentArea.removeEventListener("scroll", onContentAreaScroll);
  contentArea.addEventListener("scroll", onContentAreaScroll);
}

/**
 * Stops playback tracking entirely. Called when leaving transcript tab,
 * starting a new digest, or leaving results state.
 */
function stopPlaybackTracking() {
  if (autoScrollInterval) {
    clearInterval(autoScrollInterval);
    autoScrollInterval = null;
  }
  autoScrollEnabled = true; // Reset for next time
  lastAutoScrollTime = 0;
  document.getElementById("followPlaybackBtn").style.display = "none";

  // Remove active highlights
  document
    .querySelectorAll(".transcript-entry.active-playback")
    .forEach((el) => {
      el.classList.remove("active-playback");
    });
}

/**
 * One tick of the playback tracker. Gets current video time from the
 * YouTube tab and highlights + scrolls to the matching transcript entry.
 */
async function playbackTrackingTick() {
  try {
    const result = await chrome.runtime.sendMessage({
      action: "relayToContent",
      payload: { action: "getCurrentTime" },
    });

    if (!result.success || !result.response) return;

    const currentTime = result.response.currentTime || 0;
    highlightActiveEntry(currentTime);
  } catch (error) {
    // Silently ignore — YouTube tab might be closed or navigated away
  }
}

/**
 * Scrolls the transcript to the entry currently being spoken (the one
 * carrying the active-playback highlight). Returns false if nothing is
 * highlighted yet. Stamps lastAutoScrollTime BEFORE scrolling so the scroll
 * events from our own smooth animation aren't mistaken for the user
 * scrolling away (which would re-disable auto-scroll immediately).
 */
function scrollToActiveEntry() {
  const activeEntry = document.querySelector(
    "#transcriptList .transcript-entry.active-playback",
  );
  if (!activeEntry) return false;

  lastAutoScrollTime = Date.now();
  activeEntry.scrollIntoView({ behavior: "smooth", block: "center" });
  return true;
}

/**
 * Finds the transcript entry matching the current playback time,
 * highlights it, and scrolls to it (if auto-scroll is enabled).
 *
 * @param {number} currentSeconds - Current video playback time in seconds
 */
function highlightActiveEntry(currentSeconds) {
  const transcriptList = document.getElementById("transcriptList");
  if (!transcriptList) return;

  const entries = transcriptList.querySelectorAll(".transcript-entry");
  if (entries.length === 0) return;

  // Find the entry whose time range contains the current playback time
  let activeEntry = null;
  entries.forEach((entry, index) => {
    const entrySeconds = parseInt(entry.dataset.seconds);
    const nextEntry = entries[index + 1];
    const nextSeconds = nextEntry
      ? parseInt(nextEntry.dataset.seconds)
      : Infinity;

    if (currentSeconds >= entrySeconds && currentSeconds < nextSeconds) {
      activeEntry = entry;
    }
  });

  if (!activeEntry) return;

  // Skip if this entry is already highlighted (no DOM thrashing)
  if (activeEntry.classList.contains("active-playback")) return;

  // Remove old highlight, add new one
  entries.forEach((e) => e.classList.remove("active-playback"));
  activeEntry.classList.add("active-playback");

  // Only scroll if auto-scroll is enabled
  if (autoScrollEnabled) {
    lastAutoScrollTime = Date.now();
    activeEntry.scrollIntoView({ behavior: "smooth", block: "center" });
  }
}

/**
 * Scroll event handler for the content area.
 * Detects manual scrolling and disables auto-scroll so the user
 * can read at their own pace without being yanked back.
 */
function onContentAreaScroll() {
  // Ignore scroll events within 1 second of a programmatic scroll
  // (smooth scroll animations can last longer than a simple boolean flag)
  if (Date.now() - lastAutoScrollTime < 1000) return;

  // User scrolled manually — disable auto-scroll and show the button
  if (autoScrollEnabled && autoScrollInterval) {
    autoScrollEnabled = false;
    document.getElementById("followPlaybackBtn").style.display = "block";
  }
}

// ============================================================
// TRANSCRIPT MODE UI — Original / Chinese / aligned bilingual
// ============================================================

function getOriginalTranscriptLabel() {
  const language = String(currentTranscriptLanguage || "").trim();
  return /^[A-Za-z0-9-]{1,20}$/.test(language)
    ? `Original (${language})`
    : "Original";
}

function getActiveTranscriptSegments() {
  return groupTranscriptEntries(currentTranscript || []);
}

function transcriptTranslationCacheKey(segment) {
  return `${currentVideoId}:zh:semantic:${segment.id}`;
}

function setTranscriptModeButtons(mode) {
  document.querySelectorAll(".transcript-mode-btn").forEach((button) => {
    const active = button.dataset.transcriptMode === mode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
}

async function handleTranscriptModeChange(mode) {
  if (!["original", "zh", "bilingual"].includes(mode)) return;
  if (mode === currentTranscriptMode) return;

  currentTranscriptMode = mode;
  translationGeneration += 1;
  translationWorkCount = 0;
  setTranslatingSpinner(false);
  if (transcriptScrollObserver) transcriptScrollObserver.disconnect();
  transcriptScrollObserver = null;
  setTranscriptModeButtons(mode);

  if (mode === "original") {
    renderTranscript();
    return;
  }

  await translateTranscript();
}

function renderTranscriptSegmentContent(segment, mode, translated, error) {
  const original = renderSubtitleInlineMarkup(segment.text);
  let translationHtml = "";
  if (translated) {
    translationHtml = renderSubtitleInlineMarkup(translated);
  } else if (error) {
    translationHtml = `${escapeHtml(error)}<button class="translation-retry-btn" type="button">Retry</button>`;
  } else {
    translationHtml = "Waiting for translation…";
  }

  if (mode === "bilingual") {
    return `<span class="transcript-copy"><span class="transcript-original">${original}</span><span class="transcript-translation ${translated ? "" : error ? "translation-error" : "translation-pending"}">${translationHtml}</span></span>`;
  }

  return `<span class="transcript-copy"><span class="transcript-translation ${translated ? "" : error ? "translation-error" : "translation-pending"}">${translationHtml}</span></span>`;
}

function renderTranscriptModeRows(segments, mode) {
  const transcriptList = document.getElementById("transcriptList");
  if (!transcriptList) return [];
  transcriptList.innerHTML = "";

  const existingBadge = document.getElementById("transcriptSourceBadge");
  if (existingBadge) existingBadge.remove();
  const badge = document.createElement("div");
  badge.id = "transcriptSourceBadge";
  badge.className = "transcript-source-badge";
  const originalLabel = getOriginalTranscriptLabel();
  const modeLabel =
    mode === "bilingual"
      ? `${originalLabel} + 简体中文`
      : `简体中文 · translated from ${originalLabel}`;
  badge.innerHTML = `<span class="source-dot source-dot--subs"></span> From video subtitles · ${modeLabel}`;
  transcriptList.parentElement.insertBefore(badge, transcriptList);

  const rows = [];
  segments.forEach((segment, index) => {
    const div = document.createElement("div");
    const cached = transcriptParagraphCache.get(
      transcriptTranslationCacheKey(segment),
    );
    div.className = `transcript-entry ${cached ? "translated" : "translating"}`;
    div.dataset.seconds = segment.start;
    div.dataset.segmentId = segment.id;
    div.dataset.segmentIndex = index;

    const minutes = Math.floor(segment.start / 60);
    const seconds = Math.floor(segment.start % 60);
    const timestamp = `${minutes}:${String(seconds).padStart(2, "0")}`;
    div.innerHTML = `
      <span class="transcript-time">${timestamp}</span>
      ${renderTranscriptSegmentContent(segment, mode, cached, "")}
    `;
    div.addEventListener("click", (event) =>
      seekFromTranscriptEntryClick(event, segment.start),
    );
    decorateSegmentCopy(div, getEnabledLevels());
    transcriptList.appendChild(div);
    rows.push(div);
  });

  startPlaybackTracking();
  markSavedLibraryInTranscript();
  return rows;
}

/**
 * Rebuilds a provider response in source order. Unknown IDs are ignored and
 * missing IDs remain explicit errors, never positional guesses.
 */
function alignTranslatedSegmentBatch(sourceSegments, responseSegments) {
  const translatedById = new Map();
  if (Array.isArray(responseSegments)) {
    responseSegments.forEach((item) => {
      if (!item || typeof item.id !== "string" || typeof item.text !== "string")
        return;
      const text = item.text.trim();
      if (text && !translatedById.has(item.id)) {
        translatedById.set(item.id, text);
      }
    });
  }

  return sourceSegments.map((segment) => ({
    id: segment.id,
    text: translatedById.get(segment.id) || "",
    error: translatedById.has(segment.id) ? "" : "Translation unavailable.",
  }));
}

function updateTranslatedRow(segment, index, alignedItem, generation) {
  if (generation !== translationGeneration) return;
  const row = document.querySelector(
    `.transcript-entry[data-segment-id="${CSS.escape(segment.id)}"]`,
  );
  if (!row) return;

  if (alignedItem.text) {
    transcriptParagraphCache.set(
      transcriptTranslationCacheKey(segment),
      alignedItem.text,
    );
  }

  const copy = row.querySelector(".transcript-copy");
  if (copy) {
    copy.outerHTML = renderTranscriptSegmentContent(
      segment,
      currentTranscriptMode,
      alignedItem.text,
      alignedItem.error,
    );
  }
  row.classList.toggle("translated", !!alignedItem.text);
  row.classList.toggle("translating", false);
  row.classList.toggle("translation-failed", !alignedItem.text);

  // The outerHTML swap rebuilt the original span, so re-wrap its words.
  decorateSegmentCopy(row, getEnabledLevels());

  const retry = row.querySelector(".translation-retry-btn");
  if (retry) {
    ["mousedown", "mouseup"].forEach((eventName) => {
      retry.addEventListener(eventName, (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
    });
    retry.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      retryTranslationSegment(index, generation);
    });
  }
}

let activeTranslationQueue = null;

async function requestTranscriptTranslationBatch(
  indices,
  segments,
  generation,
  videoId,
  mode,
) {
  const sourceBatch = indices.map((index) => segments[index]);
  setTranslatingSpinner(true);
  try {
    const result = await sendTranslationMessage({
      action: "translateContent",
      content: {
        segments: sourceBatch.map(({ id, text }) => ({ id, text })),
      },
      contentType: "transcriptBatch",
      targetLanguage: "zh",
      videoTitle: currentVideoTitle,
    });

    const isStale =
      generation !== translationGeneration ||
      videoId !== currentVideoId ||
      mode !== currentTranscriptMode;
    if (isStale) return;

    const responseSegments = result?.success
      ? result.translatedContent?.segments
      : [];
    const aligned = alignTranslatedSegmentBatch(sourceBatch, responseSegments);
    aligned.forEach((item, batchIndex) => {
      if (!result?.success) {
        item.error = result?.error || "Translation failed.";
      }
      updateTranslatedRow(
        sourceBatch[batchIndex],
        indices[batchIndex],
        item,
        generation,
      );
    });
    await updateCache();
  } catch (error) {
    if (generation !== translationGeneration) return;
    sourceBatch.forEach((segment, batchIndex) => {
      updateTranslatedRow(
        segment,
        indices[batchIndex],
        { id: segment.id, text: "", error: error.message || "Translation failed." },
        generation,
      );
    });
  } finally {
    setTranslatingSpinner(false);
  }
}

function retryTranslationSegment(index, generation) {
  if (generation !== translationGeneration || !activeTranslationQueue) return;
  const row = document.querySelector(
    `.transcript-entry[data-segment-index="${index}"]`,
  );
  if (row) {
    row.classList.add("translating");
    row.classList.remove("translation-failed");
    const translation = row.querySelector(".transcript-translation");
    if (translation) {
      translation.className = "transcript-translation translation-pending";
      translation.textContent = "Retrying…";
    }
  }
  activeTranslationQueue.enqueue(index, true);
}

/**
 * Renders immediately, translates the first small batch, then observes the
 * remaining rows. Batches are sequential so the provider is never flooded.
 */
async function translateTranscript() {
  const segments = getActiveTranscriptSegments();
  if (!segments.length || currentTranscriptMode === "original") return;

  translationGeneration += 1;
  const generation = translationGeneration;
  const videoId = currentVideoId;
  const mode = currentTranscriptMode;
  if (transcriptScrollObserver) transcriptScrollObserver.disconnect();

  const rows = renderTranscriptModeRows(segments, mode);
  const queue = [];
  const queued = new Set();
  let processing = false;

  const processNext = async () => {
    if (processing || queue.length === 0 || generation !== translationGeneration)
      return;
    processing = true;
    const indices = queue.splice(0, 3);
    indices.forEach((index) => queued.delete(index));
    try {
      await requestTranscriptTranslationBatch(
        indices,
        segments,
        generation,
        videoId,
        mode,
      );
    } finally {
      processing = false;
      if (queue.length && generation === translationGeneration) processNext();
    }
  };

  const enqueue = (index, force = false) => {
    if (!Number.isInteger(index) || !segments[index]) return;
    const cached = transcriptParagraphCache.has(
      transcriptTranslationCacheKey(segments[index]),
    );
    if ((!force && cached) || queued.has(index)) return;
    queue.push(index);
    queued.add(index);
    // Let all entries reported in the same viewport turn collect before the
    // worker starts, producing one small contextual multi-segment request.
    Promise.resolve().then(processNext);
  };
  activeTranslationQueue = { enqueue };

  transcriptScrollObserver = new IntersectionObserver(
    (observerEntries) => {
      observerEntries
        .filter((entry) => entry.isIntersecting)
        .sort(
          (a, b) =>
            Number(a.target.dataset.segmentIndex) -
            Number(b.target.dataset.segmentIndex),
        )
        .forEach((entry) => enqueue(Number(entry.target.dataset.segmentIndex)));
    },
    {
      root: document.getElementById("contentArea"),
      rootMargin: "320px 0px",
      threshold: 0,
    },
  );

  rows.forEach((row, index) => {
    if (!row.classList.contains("translated")) transcriptScrollObserver.observe(row);
    if (index < 3) enqueue(index);
  });
}

function setTranslatingSpinner(show) {
  if (show) translationWorkCount += 1;
  else translationWorkCount = Math.max(0, translationWorkCount - 1);
  const isTranslating = translationWorkCount > 0;
  const spinner = document.getElementById("langSpinner");
  if (spinner) spinner.classList.toggle("visible", isTranslating);
}

// Pure helpers are exposed for the repository's Node tests. The extension does
// not read this object at runtime.
globalThis.__YTD_TRANSCRIPT_TESTING__ = {
  sendTranslationMessage,
  groupTranscriptEntries,
  splitOversizedThought,
  alignTranslatedSegmentBatch,
  renderSubtitleInlineMarkup,
  renderTranscriptSegmentContent,
};

// Pure learning-library helpers exposed for Node tests. The extension does not
// read this object at runtime.
globalThis.__YTD_SIDEPANEL_STUDY_TESTING__ = {
  tokenizeEnglishWords,
  wordlistEntry,
  glossaryEntry,
  lookupEntry,
  isBasicWord,
  shouldHighlightNonBasic,
  highlightClassesForWord,
  getEnabledLevels,
  makeSource,
  groupLibraryItemsByType,
  filterLibraryItems,
  highlightWordInSentence,
  escapeRegExp,
  classifySelectedText,
  saveSelectedText,
  findPhraseMatch,
  buildSavedMarks,
};
