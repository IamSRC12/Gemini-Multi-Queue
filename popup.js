/* ─────────────────────────────────────────────────────────
   popup.js — Gemini Multi-Queue Popup Controller
   - Independent per-tab workspaces (control multiple Gemini tabs separately)
   - Multiple CSV / Quick Prompt queues + repeats + duplicates per tab
   - Model detection & per-tab target model enforcement
   - Delay strictly after final output + per-run/merged CSV export
   ───────────────────────────────────────────────────────── */
"use strict";

const $ = (id) => document.getElementById(id);

const dom = {
  // Header
  convLockLabel: $("conv-lock-label"),
  geminiBadge: $("gemini-status-badge"),
  geminiLabel: $("gemini-status-label"),
  geminiModelLabel: $("gemini-model-label"),

  // Multi-tab bar
  tabStrip: $("tab-strip"),
  activeRunsBox: $("active-runs-box"),
  btnStartAll: $("btn-start-all"),
  btnStopAll: $("btn-stop-all"),
  btnNewTab: $("btn-new-tab"),
  btnRefreshTabs: $("btn-refresh-tabs"),
  noticeLogin: $("notice-login"),
  openGeminiLink: $("open-gemini-link"),
  scopePillAdd: $("scope-pill-add"),

  // Mode switch
  tabCsv: $("tab-csv"),
  tabText: $("tab-text"),
  modeCsv: $("mode-csv"),
  modeText: $("mode-text"),

  // CSV draft
  fileInput: $("file-input"),
  uploadZone: $("upload-zone"),
  csvDraftCard: $("csv-draft-card"),
  draftFileName: $("draft-file-name"),
  draftFileMeta: $("draft-file-meta"),
  btnClearCsv: $("btn-clear-csv"),
  promptCol: $("input-prompt-col"),
  responseCol: $("input-response-col"),
  startRow: $("input-start-row"),
  csvRepeat: $("input-csv-repeat"),
  chkSkipFilled: $("chk-skip-filled"),
  btnAddCsvQueue: $("btn-add-csv-queue"),
  errCsv: $("error-csv"),

  // Text draft
  textName: $("input-text-name"),
  textRepeat: $("input-text-repeat"),
  textPrompts: $("input-text-prompts"),
  chkSplitDashes: $("chk-split-dashes"),
  btnAddTextQueue: $("btn-add-text-queue"),
  errText: $("error-text"),

  // Queue list
  tagQueues: $("tag-queues"),
  tagTotalPrompts: $("tag-total-prompts"),
  btnClearAll: $("btn-clear-all"),
  emptyQueues: $("empty-queues"),
  queueList: $("queue-list"),

  // Settings
  selectModel: $("select-model"),
  btnDetectModels: $("btn-detect-models"),
  inputCustomModel: $("input-custom-model"),
  modelDetectStatus: $("model-detect-status"),
  postDelay: $("input-post-delay"),
  settleSec: $("input-settle-sec"),
  chkAutoDownload: $("chk-auto-download"),
  chkAutoFocus: $("chk-auto-focus"),

  // Controls & Progress
  progressWrap: $("progress-wrap"),
  progressLabel: $("progress-label"),
  progressPct: $("progress-pct"),
  progressBar: $("progress-bar"),
  progressCurrent: $("progress-current"),
  phaseBanner: $("phase-banner"),
  delayBanner: $("delay-banner"),
  delayText: $("delay-text"),
  delayRatio: $("delay-ratio"),
  delayBar: $("delay-bar"),
  btnStart: $("btn-start"),
  btnPause: $("btn-pause"),
  btnResume: $("btn-resume"),
  btnStop: $("btn-stop"),

  // Results & Log
  sectionResults: $("section-results"),
  resultsList: $("results-list"),
  btnDownloadAll: $("btn-download-all"),
  sectionLog: $("section-log"),
  logBody: $("log-body"),
  btnClearLog: $("btn-clear-log"),
};

// ── State ─────────────────────────────────────────────────
let openTabs = []; // [{ id, title, url, active, status, model }]
let selectedTabId = null;
let tabWorkspaces = {}; // String(tabId) -> workspace object
let detectedModels = [];
let csvDraft = null;

const PRESET_MODELS = ["Fast", "Thinking", "Pro", "2.5 Flash", "2.5 Pro"];
const LOG_TYPES = new Set(["info", "ok", "warn", "error"]);
const LOG_MAX = 200;

function makeWorkspace() {
  return {
    queues: [],
    settings: {
      modelChoice: "",
      customModel: "",
      postDelay: "3",
      settleSec: "2.5",
      autoDownload: true,
      autoFocus: false,
    },
    engineStatus: "idle",
    current: 0,
    total: 0,
    currentPrompt: "",
    delayRemainingSec: 0,
    liveJobs: [],
    completedJobs: [],
    rowTemplates: {}, // queueId -> allRows (stored once per queue, not per repeat)
    jobTemplates: {},
    downloadedJobIds: [],
    logs: [],
  };
}

function getWs(tabId = selectedTabId) {
  if (tabId == null) return makeWorkspace();
  const key = String(tabId);
  if (!tabWorkspaces[key]) {
    tabWorkspaces[key] = makeWorkspace();
  }
  return tabWorkspaces[key];
}

function isTabActive(ws) {
  return (
    ws.engineStatus === "running" ||
    ws.engineStatus === "waiting" ||
    ws.engineStatus === "paused"
  );
}

// ── Utilities ─────────────────────────────────────────────
function uid(prefix = "id") {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function trunc(s, n) {
  return s.length <= n ? s : s.slice(0, n) + "…";
}

function pad(n) {
  return String(n).padStart(2, "0");
}

function sanitizeFilePart(s) {
  return (
    (s || "queue")
      .replace(/\.[^.]+$/, "")
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "") || "queue"
  );
}

function shortTabTitle(tab) {
  if (!tab) return "No tab";
  const raw = (tab.title || "")
    .replace(/^Google\s+Gemini\s*[-–]?\s*/i, "")
    .trim();
  if (raw && raw.toLowerCase() !== "gemini") return raw;
  try {
    const p = new URL(tab.url).pathname;
    if (p && p !== "/app" && p !== "/") return p.replace(/^\/app\/?/, "Chat ");
  } catch {}
  return "New chat";
}

// ── Logging (Per-Tab) ─────────────────────────────────────
function logForTab(tabId, type, msg) {
  if (tabId == null) return;
  const ws = getWs(tabId);
  const safeType = LOG_TYPES.has(type) ? type : "info";
  const t = new Date();
  const time = `${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}`;
  ws.logs.push({ time, type: safeType, msg });
  if (ws.logs.length > LOG_MAX) ws.logs.splice(0, ws.logs.length - LOG_MAX);

  if (tabId === selectedTabId) {
    renderLogs();
  }
}

function renderLogs() {
  const ws = getWs();
  const has = ws.logs.length > 0;
  dom.sectionLog.classList.toggle("hidden", !has);
  dom.logBody.innerHTML = "";
  for (const entryData of ws.logs) {
    const entry = document.createElement("div");
    entry.className = "log-entry";

    const timeSpan = document.createElement("span");
    timeSpan.className = "log-time";
    timeSpan.textContent = entryData.time;

    const msgSpan = document.createElement("span");
    msgSpan.className = `log-msg ${entryData.type}`;
    msgSpan.textContent = entryData.msg;

    entry.append(timeSpan, msgSpan);
    dom.logBody.appendChild(entry);
  }
  dom.logBody.scrollTop = dom.logBody.scrollHeight;
}

dom.btnClearLog.addEventListener("click", () => {
  if (selectedTabId == null) return;
  getWs().logs = [];
  chrome.runtime
    .sendMessage({ type: "CLEAR_TAB_LOGS", payload: { tabId: selectedTabId } })
    .catch(() => {});
  renderLogs();
});

// ── Persistence ───────────────────────────────────────────
async function saveLocalState() {
  try {
    const persistedWorkspaces = {};
    for (const [k, ws] of Object.entries(tabWorkspaces)) {
      persistedWorkspaces[k] = {
        queues: ws.queues,
        settings: ws.settings,
      };
    }
    await chrome.storage.local.set({
      mq_tabWorkspaces: persistedWorkspaces,
      mq_detectedModels: detectedModels,
      mq_selectedTabId: selectedTabId,
    });
  } catch {}
}

async function saveSessionTemplates() {
  try {
    const allRowTemplates = {};
    const allTemplates = {};
    const allDownloaded = {};
    for (const [k, ws] of Object.entries(tabWorkspaces)) {
      if (Object.keys(ws.rowTemplates).length) {
        allRowTemplates[k] = ws.rowTemplates;
      }
      if (Object.keys(ws.jobTemplates).length) {
        allTemplates[k] = ws.jobTemplates;
      }
      if (ws.downloadedJobIds.length) {
        allDownloaded[k] = ws.downloadedJobIds;
      }
    }
    await chrome.storage.session.set({
      mq_tabRowTemplates: allRowTemplates,
      mq_tabJobTemplates: allTemplates,
      mq_tabDownloadedIds: allDownloaded,
    });
  } catch {}
}

async function loadAllSavedState() {
  try {
    const [local, session] = await Promise.all([
      chrome.storage.local.get([
        "mq_tabWorkspaces",
        "mq_detectedModels",
        "mq_selectedTabId",
      ]),
      chrome.storage.session.get([
        "mq_tabRowTemplates",
        "mq_tabJobTemplates",
        "mq_tabDownloadedIds",
      ]),
    ]);

    if (Array.isArray(local.mq_detectedModels)) {
      detectedModels = local.mq_detectedModels;
    }
    if (local.mq_selectedTabId != null) {
      selectedTabId = Number(local.mq_selectedTabId);
    }

    if (local.mq_tabWorkspaces && typeof local.mq_tabWorkspaces === "object") {
      for (const [k, saved] of Object.entries(local.mq_tabWorkspaces)) {
        const ws = makeWorkspace();
        if (Array.isArray(saved.queues)) ws.queues = saved.queues;
        if (saved.settings) ws.settings = { ...ws.settings, ...saved.settings };
        tabWorkspaces[k] = ws;
      }
    }

    if (session.mq_tabRowTemplates) {
      for (const [k, rowsMap] of Object.entries(session.mq_tabRowTemplates)) {
        getWs(Number(k)).rowTemplates = rowsMap || {};
      }
    }
    if (session.mq_tabJobTemplates) {
      for (const [k, tpls] of Object.entries(session.mq_tabJobTemplates)) {
        getWs(Number(k)).jobTemplates = tpls || {};
      }
    }
    if (session.mq_tabDownloadedIds) {
      for (const [k, ids] of Object.entries(session.mq_tabDownloadedIds)) {
        getWs(Number(k)).downloadedJobIds = Array.isArray(ids) ? ids : [];
      }
    }
  } catch {}
}

// ── Model Options UI ──────────────────────────────────────
function renderModelOptions(selectedVal) {
  const ws = getWs();
  const val = selectedVal !== undefined ? selectedVal : ws.settings.modelChoice;
  dom.selectModel.innerHTML = "";

  const defOpt = document.createElement("option");
  defOpt.value = "";
  defOpt.textContent = "Default (keep current model)";
  dom.selectModel.appendChild(defOpt);

  const merged = [...new Set([...detectedModels, ...PRESET_MODELS])];
  for (const name of merged) {
    const opt = document.createElement("option");
    opt.value = name;
    opt.textContent = detectedModels.includes(name) ? `${name} (detected)` : name;
    dom.selectModel.appendChild(opt);
  }

  const custOpt = document.createElement("option");
  custOpt.value = "__custom__";
  custOpt.textContent = "Custom model name...";
  dom.selectModel.appendChild(custOpt);

  if (val === "__custom__") {
    dom.selectModel.value = "__custom__";
  } else if (val && merged.includes(val)) {
    dom.selectModel.value = val;
  } else if (val) {
    dom.selectModel.value = "__custom__";
    dom.inputCustomModel.value = val;
  } else {
    dom.selectModel.value = "";
  }

  dom.inputCustomModel.classList.toggle(
    "hidden",
    dom.selectModel.value !== "__custom__",
  );
}

function getEffectiveTargetModel(ws = getWs()) {
  if (ws.settings.modelChoice === "__custom__") {
    return (ws.settings.customModel || "").trim();
  }
  return (ws.settings.modelChoice || "").trim();
}

// ── Tab Discovery & Multi-Tab Strip ───────────────────────
async function probeGeminiTab(tab) {
  try {
    const [inj] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const hasInput = !!document.querySelector(
          'rich-textarea, .ql-editor, input-area-v2, div[contenteditable="true"]',
        );
        const signInCandidates = [
          ...document.querySelectorAll(
            'a[href*="ServiceLogin"], a[href*="accounts.google.com/v3/signin"], button[data-sign-in], [data-action="sign in"], a, button',
          ),
        ];
        const hasSignIn = signInCandidates.some((el) => {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return false;
          if (
            el.matches(
              'a[href*="ServiceLogin"], a[href*="accounts.google.com/v3/signin"], button[data-sign-in], [data-action="sign in"]',
            )
          ) {
            return true;
          }
          const txt = (el.textContent || "").trim().toLowerCase();
          return txt === "sign in" || txt === "log in";
        });
        const isLoggedOut = hasSignIn && !hasInput;

        const isVisible = (el) => {
          if (!el) return false;
          const st = getComputedStyle(el);
          if (
            st.display === "none" ||
            st.visibility === "hidden" ||
            st.opacity === "0"
          ) {
            return false;
          }
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const deepQueryAll = (root, selector, out = []) => {
          if (!root) return out;
          try {
            root.querySelectorAll?.(selector).forEach((el) => out.push(el));
          } catch {}
          for (const el of root.querySelectorAll?.("*") || []) {
            if (el.shadowRoot) deepQueryAll(el.shadowRoot, selector, out);
          }
          return out;
        };
        const stripIcons = (s) =>
          String(s || "")
            .replace(
              /\b(keyboard_arrow_down|keyboard_arrow_up|arrow_drop_down|expand_more|expand_less|check|done)\b/gi,
              " ",
            )
            .replace(/\s+/g, " ")
            .trim();

        let model = null;
        const selList = [
          '[data-test-id="bard-mode-menu-button"]',
          "bard-mode-switcher button",
          "model-selector-button",
          '[data-test-id="model-selector"]',
          ".model-selector",
          'button[class*="mode-switch" i]',
          'button[class*="model-selector" i]',
          'button[aria-label*="Switch model" i]',
          'button[aria-label*="Switch mode" i]',
          'button[aria-label*="model" i]',
          'button[aria-label*="Model"]',
          'input-area-v2 button[aria-haspopup]',
          '.input-area button[aria-haspopup]',
          '.trailing-actions-wrapper button[aria-haspopup]',
        ];
        const candidates = deepQueryAll(document, selList.join(",")).filter(
          isVisible,
        );
        for (const el of candidates) {
          const clone = el.cloneNode(true);
          clone
            .querySelectorAll(
              'mat-icon, .mat-icon, .google-symbols, svg, [aria-hidden="true"]',
            )
            .forEach((n) => n.remove());
          const txt = stripIcons(clone.textContent);
          if (txt && txt.length > 0 && txt.length < 40) {
            model = txt;
            break;
          }
        }
        return { isLoggedOut, model };
      },
    });
    const res = inj?.result;
    if (!res) return { status: "logged-in", model: null };
    return {
      status: res.isLoggedOut ? "logged-out" : "logged-in",
      model: res.model || null,
    };
  } catch {
    return { status: "logged-in", model: null };
  }
}

async function refreshGeminiTabs() {
  try {
    const rawTabs = await chrome.tabs.query({
      url: "https://gemini.google.com/*",
    });
    const appTabs = rawTabs.filter(
      (t) =>
        t.url && !t.url.includes("accounts.google") && !t.url.includes("/auth"),
    );

    const prevMap = new Map(openTabs.map((t) => [t.id, t]));
    openTabs = appTabs.map((t) => ({
      id: t.id,
      title: t.title || "",
      url: t.url || "",
      active: !!t.active,
      status: prevMap.get(t.id)?.status || "logged-in",
      model: prevMap.get(t.id)?.model || null,
    }));

    // Choose selectedTabId if none or closed (prefer an actively running tab)
    if (!openTabs.some((t) => t.id === selectedTabId)) {
      const runningTab = openTabs.find((t) => isTabActive(getWs(t.id)));
      const activeWinTab = openTabs.find((t) => t.active);
      selectedTabId = runningTab
        ? runningTab.id
        : activeWinTab
          ? activeWinTab.id
          : openTabs[0]?.id ?? null;
    }

    // Probe selected tab (plus any unprobed tab)
    const selTab = openTabs.find((t) => t.id === selectedTabId);
    if (selTab) {
      const probe = await probeGeminiTab(selTab);
      selTab.status = probe.status;
      selTab.model = probe.model;
    }

    renderTabStrip();
    renderSelectedTabHeader();
    refreshControls();
  } catch {
    openTabs = [];
    selectedTabId = null;
    renderTabStrip();
    renderSelectedTabHeader();
    refreshControls();
  }
}

function renderActiveRunsBanner() {
  const activeEntries = [];
  for (const [k, ws] of Object.entries(tabWorkspaces)) {
    if (!isTabActive(ws)) continue;
    const tid = Number(k);
    const tab = openTabs.find((t) => t.id === tid);
    activeEntries.push({ tid, ws, tab });
  }

  dom.activeRunsBox.innerHTML = "";
  dom.activeRunsBox.classList.toggle("hidden", activeEntries.length === 0);

  for (const { tid, ws, tab } of activeEntries) {
    const row = document.createElement("div");
    row.className = "active-run-row";

    const info = document.createElement("div");
    info.className = "active-run-info";

    const title = document.createElement("span");
    title.className = "active-run-title";
    const tabLabel = tab ? shortTabTitle(tab) : `Tab #${tid}`;
    const stateTxt =
      ws.engineStatus === "waiting"
        ? `waiting ${ws.delayRemainingSec}s`
        : ws.engineStatus === "paused"
          ? "paused"
          : `${ws.current}/${ws.total}`;
    title.textContent = `Active: ${tabLabel} (${stateTxt})`;

    const sub = document.createElement("span");
    sub.className = "active-run-sub";
    sub.textContent = ws.currentPrompt
      ? `"${trunc(ws.currentPrompt, 42)}"`
      : "Running...";

    info.append(title, sub);

    const acts = document.createElement("div");
    acts.className = "active-run-actions";

    if (tid !== selectedTabId && tab) {
      const btnView = document.createElement("button");
      btnView.type = "button";
      btnView.className = "text-btn";
      btnView.textContent = "View";
      btnView.addEventListener("click", () => selectTab(tid));
      acts.appendChild(btnView);
    }

    const btnStopOne = document.createElement("button");
    btnStopOne.type = "button";
    btnStopOne.className = "text-btn danger";
    btnStopOne.textContent = "Stop";
    btnStopOne.addEventListener("click", () => stopTabBatch(tid));
    acts.appendChild(btnStopOne);

    row.append(info, acts);
    dom.activeRunsBox.appendChild(row);
  }
}

function renderTabStrip() {
  dom.tabStrip.innerHTML = "";

  if (!openTabs.length) {
    const empty = document.createElement("span");
    empty.style.cssText = "font-size:11px;color:var(--text-muted);";
    empty.textContent = "No open Gemini tabs. Click + to open one.";
    dom.tabStrip.appendChild(empty);
    dom.btnStartAll.classList.add("hidden");
    const hasOrphanActive = Object.values(tabWorkspaces).some(isTabActive);
    dom.btnStopAll.classList.toggle("hidden", !hasOrphanActive);
    renderActiveRunsBanner();
    return;
  }

  let readyTabsCount = 0;
  let activeTabsCount = 0;

  for (const tab of openTabs) {
    const ws = getWs(tab.id);
    if (isTabActive(ws)) activeTabsCount++;
    else if (ws.queues.length > 0 && tab.status === "logged-in") readyTabsCount++;

    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = "tab-pill" + (tab.id === selectedTabId ? " selected" : "");
    pill.title = `${shortTabTitle(tab)} (${tab.url})`;

    const dot = document.createElement("span");
    dot.className = `tab-dot ${ws.engineStatus}`;

    const title = document.createElement("span");
    title.className = "tab-title";
    title.textContent = shortTabTitle(tab);

    pill.append(dot, title);

    let badgeTxt = "";
    if (ws.engineStatus === "running") badgeTxt = `${ws.current}/${ws.total}`;
    else if (ws.engineStatus === "waiting") badgeTxt = `${ws.delayRemainingSec}s`;
    else if (ws.engineStatus === "paused") badgeTxt = "Paused";
    else if (ws.engineStatus === "done") badgeTxt = "Done";
    else if (ws.queues.length > 0) {
      const pCount = ws.queues.reduce((s, q) => s + q.items.length * q.repeat, 0);
      badgeTxt = `${pCount}p`;
    }

    if (badgeTxt) {
      const badge = document.createElement("span");
      badge.className = "tab-badge";
      badge.textContent = badgeTxt;
      pill.appendChild(badge);
    }

    pill.addEventListener("click", () => selectTab(tab.id));
    dom.tabStrip.appendChild(pill);
  }

  // Also count any background session that might still be active
  const anyActive =
    activeTabsCount > 0 || Object.values(tabWorkspaces).some(isTabActive);
  dom.btnStartAll.classList.toggle("hidden", readyTabsCount < 2);
  dom.btnStopAll.classList.toggle("hidden", !anyActive);
  renderActiveRunsBanner();
}

function renderSelectedTabHeader() {
  const tab = openTabs.find((t) => t.id === selectedTabId);
  dom.geminiBadge.className = "status-badge";

  if (!tab) {
    dom.geminiBadge.classList.add("status-unknown");
    dom.geminiLabel.textContent = "No tab";
    dom.geminiModelLabel.classList.add("hidden");
    dom.convLockLabel.textContent = "Open a Gemini tab to begin";
    dom.scopePillAdd.textContent = "";
    dom.noticeLogin.classList.remove("hidden");
    return;
  }

  const label = shortTabTitle(tab);
  dom.scopePillAdd.textContent = `→ ${trunc(label, 18)}`;

  if (tab.status === "logged-out") {
    dom.geminiBadge.classList.add("status-logged-out");
    dom.geminiLabel.textContent = "Not logged in";
    dom.geminiModelLabel.classList.add("hidden");
    dom.convLockLabel.textContent = `Login required: ${label}`;
    dom.noticeLogin.classList.remove("hidden");
  } else {
    dom.geminiBadge.classList.add("status-logged-in");
    dom.geminiLabel.textContent = "Connected";
    if (tab.model) {
      dom.geminiModelLabel.textContent = tab.model;
      dom.geminiModelLabel.classList.remove("hidden");
    } else {
      dom.geminiModelLabel.classList.add("hidden");
    }
    dom.convLockLabel.textContent = `Tab #${tab.id}: ${label}`;
    dom.noticeLogin.classList.add("hidden");
  }
}

async function selectTab(tabId) {
  selectedTabId = tabId;
  saveLocalState();
  renderAllForSelectedTab();
  const tab = openTabs.find((t) => t.id === tabId);
  if (tab) {
    const probe = await probeGeminiTab(tab);
    tab.status = probe.status;
    tab.model = probe.model;
    renderSelectedTabHeader();
    refreshControls();
  }
}

dom.btnNewTab.addEventListener("click", () => {
  chrome.tabs.create({ url: "https://gemini.google.com/app", active: false }, (tab) => {
    if (tab?.id) selectedTabId = tab.id;
    setTimeout(refreshGeminiTabs, 1200);
  });
});

dom.btnRefreshTabs.addEventListener("click", refreshGeminiTabs);

dom.openGeminiLink.addEventListener("click", (e) => {
  e.preventDefault();
  chrome.tabs.create({ url: "https://gemini.google.com/app" }, (tab) => {
    if (tab?.id) selectedTabId = tab.id;
    setTimeout(refreshGeminiTabs, 2000);
  });
});

// ── Render Selected Tab Workspace ─────────────────────────
function renderAllForSelectedTab() {
  const ws = getWs();

  // Settings
  dom.inputCustomModel.value = ws.settings.customModel || "";
  renderModelOptions(ws.settings.modelChoice || "");
  dom.postDelay.value = ws.settings.postDelay ?? "3";
  dom.settleSec.value = ws.settings.settleSec ?? "2.5";
  dom.chkAutoDownload.checked = ws.settings.autoDownload !== false;
  dom.chkAutoFocus.checked = !!ws.settings.autoFocus;
  dom.modelDetectStatus.classList.add("hidden");

  // Progress
  if (isTabActive(ws) || ws.engineStatus === "done") {
    updateProgress(ws.current, ws.total, ws.currentPrompt ? `"${trunc(ws.currentPrompt, 48)}"` : "");
  } else {
    dom.progressWrap.classList.add("hidden");
  }
  if (ws.engineStatus === "waiting" && ws.delayRemainingSec > 0) {
    renderDelayCountdown(
      ws.delayRemainingSec,
      Number(ws.settings.postDelay) || ws.delayRemainingSec,
    );
  } else {
    dom.delayBanner.classList.add("hidden");
  }
  if (ws.engineStatus !== "running") {
    dom.phaseBanner.classList.add("hidden");
  }

  renderTabStrip();
  renderSelectedTabHeader();
  renderQueueList();
  renderResults();
  renderLogs();
  refreshControls();
}

// ── Mode Tabs (CSV vs Quick Prompts) ──────────────────────
dom.tabCsv.addEventListener("click", () => switchInputMode("csv"));
dom.tabText.addEventListener("click", () => switchInputMode("text"));

function switchInputMode(mode) {
  const isCsv = mode === "csv";
  dom.tabCsv.classList.toggle("active", isCsv);
  dom.tabText.classList.toggle("active", !isCsv);
  dom.tabCsv.setAttribute("aria-selected", String(isCsv));
  dom.tabText.setAttribute("aria-selected", String(!isCsv));
  dom.modeCsv.classList.toggle("hidden", !isCsv);
  dom.modeText.classList.toggle("hidden", isCsv);
}

// ── CSV Parser & Serializer ───────────────────────────────
function parseCsv(text) {
  const clean = text.replace(/^\uFEFF/, "");
  const lines = [];
  let line = [];
  let cur = "";
  let inQuote = false;

  const push = () => {
    line.push(cur.trim());
    cur = "";
  };

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    const next = clean[i + 1];
    if (inQuote) {
      if (ch === '"' && next === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuote = false;
      } else {
        cur += ch;
      }
    } else {
      if (ch === '"') {
        inQuote = true;
      } else if (ch === ",") {
        push();
      } else if (ch === "\r" && next === "\n") {
        push();
        lines.push(line);
        line = [];
        i++;
      } else if (ch === "\n" || ch === "\r") {
        push();
        lines.push(line);
        line = [];
      } else {
        cur += ch;
      }
    }
  }
  push();
  if (line.some((c) => c !== "")) lines.push(line);
  return lines;
}

function serializeCsv(rows) {
  return rows
    .map((cols) =>
      cols
        .map((c) => {
          const s = String(c ?? "");
          return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        })
        .join(","),
    )
    .join("\r\n");
}

const COL_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
function colLabel(idx1) {
  const letter = idx1 <= 26 ? COL_LETTERS[idx1 - 1] : String(idx1);
  return `${letter} (Col ${idx1})`;
}

// ── CSV Upload & Draft Preview ────────────────────────────
dom.uploadZone.addEventListener("click", () => dom.fileInput.click());
dom.uploadZone.addEventListener("dragover", (e) => {
  e.preventDefault();
  dom.uploadZone.classList.add("drag-over");
});
dom.uploadZone.addEventListener("dragleave", () =>
  dom.uploadZone.classList.remove("drag-over"),
);
dom.uploadZone.addEventListener("drop", (e) => {
  e.preventDefault();
  dom.uploadZone.classList.remove("drag-over");
  const f = e.dataTransfer.files?.[0];
  if (f) handleCsvFile(f);
});
dom.fileInput.addEventListener("change", (e) => {
  const f = e.target.files?.[0];
  if (f) handleCsvFile(f);
});
dom.btnClearCsv.addEventListener("click", clearCsvDraft);

function handleCsvFile(file) {
  dom.errCsv.classList.add("hidden");
  if (!file.name.match(/\.(csv|txt)$/i)) {
    showCsvError("Only .csv or .txt files are supported.");
    return;
  }

  const reader = new FileReader();
  reader.onload = (e) => {
    const rows = parseCsv(e.target.result || "");
    if (!rows.length) {
      showCsvError("The CSV file is empty.");
      return;
    }

    csvDraft = {
      fileName: file.name,
      baseFileName: file.name.replace(/\.[^.]+$/, ""),
      rows,
      sizeBytes: file.size,
    };

    const maxCols = Math.max(2, ...rows.slice(0, 20).map((r) => r.length));
    populateDraftCols(maxCols, rows[0] || []);
    dom.promptCol.value = "1";
    dom.responseCol.value = "2";
    dom.startRow.value = rows.length > 1 ? "2" : "1";
    dom.csvRepeat.value = "1";

    dom.uploadZone.classList.add("hidden");
    dom.csvDraftCard.classList.remove("hidden");
    dom.draftFileName.textContent = file.name;
    updateCsvDraftMeta();
  };
  reader.onerror = () => showCsvError("Could not read file.");
  reader.readAsText(file, "UTF-8");
}

function populateDraftCols(count, headers) {
  [dom.promptCol, dom.responseCol].forEach((sel) => {
    sel.innerHTML = "";
    for (let i = 1; i <= count; i++) {
      const opt = document.createElement("option");
      opt.value = String(i);
      const hdr = headers[i - 1]?.trim();
      opt.textContent = hdr ? `${colLabel(i)}: ${trunc(hdr, 20)}` : colLabel(i);
      sel.appendChild(opt);
    }
  });
}

function extractCsvItems(draft) {
  const pIdx = Math.max(0, (parseInt(dom.promptCol.value, 10) || 1) - 1);
  const rIdx = Math.max(0, (parseInt(dom.responseCol.value, 10) || 2) - 1);
  const startIdx = Math.max(0, (parseInt(dom.startRow.value, 10) || 2) - 1);
  const skipFilled = dom.chkSkipFilled.checked;

  const items = [];
  let skipped = 0;

  for (let i = startIdx; i < draft.rows.length; i++) {
    const prompt = draft.rows[i]?.[pIdx]?.trim() || "";
    const existing = draft.rows[i]?.[rIdx]?.trim() || "";
    if (!prompt) continue;
    if (skipFilled && existing) {
      skipped++;
      continue;
    }
    items.push({ row: i + 1, prompt });
  }
  return { items, skipped, pIdx, rIdx };
}

function updateCsvDraftMeta() {
  if (!csvDraft) return;
  const { items, skipped } = extractCsvItems(csvDraft);
  const kb = (csvDraft.sizeBytes / 1024).toFixed(1);
  dom.draftFileMeta.textContent =
    `${csvDraft.rows.length} rows · ${items.length} prompts` +
    (skipped ? ` · ${skipped} skipped` : "") +
    ` · ${kb} KB`;
  dom.btnAddCsvQueue.disabled = items.length === 0;
}

[dom.promptCol, dom.responseCol, dom.startRow, dom.chkSkipFilled].forEach(
  (el) => el.addEventListener("change", updateCsvDraftMeta),
);

function clearCsvDraft() {
  csvDraft = null;
  dom.fileInput.value = "";
  dom.csvDraftCard.classList.add("hidden");
  dom.uploadZone.classList.remove("hidden");
  dom.errCsv.classList.add("hidden");
}

function showCsvError(msg) {
  dom.errCsv.textContent = msg;
  dom.errCsv.classList.remove("hidden");
}

function expandQueueToJobs(ws, q) {
  ws.rowTemplates[q.id] = q.allRows.map((row) => [...row]);
  const expanded = [];
  for (let r = 1; r <= q.repeat; r++) {
    const jobId = uid("job");
    expanded.push({
      jobId,
      queueId: q.id,
      name: q.name,
      runIndex: r,
      totalRuns: q.repeat,
      items: q.items.map((it, idx) => ({
        idx,
        row: it.row,
        prompt: it.prompt,
      })),
    });
    ws.jobTemplates[jobId] = {
      queueId: q.id,
      baseFileName: q.baseFileName,
      promptColIdx: q.promptColIdx,
      responseColIdx: q.responseColIdx,
      name: q.name,
      runIndex: r,
      totalRuns: q.repeat,
    };
  }
  return expanded;
}

async function appendQueueIfTabActive(tabId, q) {
  const ws = getWs(tabId);
  if (!isTabActive(ws)) return false;

  const newJobs = expandQueueToJobs(ws, q);
  for (const j of newJobs) {
    ws.liveJobs.push({
      ...j,
      status: "pending",
      items: j.items.map((it) => ({
        ...it,
        status: "pending",
        response: "",
        error: "",
      })),
    });
  }
  const addedCount = newJobs.reduce((s, j) => s + j.items.length, 0);
  ws.total += addedCount;
  await saveSessionTemplates();

  chrome.runtime.sendMessage({
    type: "APPEND_TAB_JOBS",
    payload: { tabId, jobs: newJobs, resetTimer: true },
  });

  if (tabId === selectedTabId) {
    updateProgress(
      ws.current,
      ws.total,
      ws.currentPrompt ? `"${trunc(ws.currentPrompt, 48)}"` : "",
    );
    if (ws.engineStatus === "waiting") {
      const fullDelay = Math.max(0, Number(ws.settings.postDelay) || 0);
      ws.delayRemainingSec = Math.ceil(fullDelay);
      renderDelayCountdown(ws.delayRemainingSec, fullDelay);
    }
  }
  return true;
}

dom.btnAddCsvQueue.addEventListener("click", async () => {
  if (!csvDraft || selectedTabId == null) return;
  const { items, pIdx, rIdx } = extractCsvItems(csvDraft);
  if (!items.length) {
    showCsvError("No prompts to queue with the current column/row settings.");
    return;
  }
  const repeat = Math.min(100, Math.max(1, parseInt(dom.csvRepeat.value, 10) || 1));
  const ws = getWs();

  const newQueue = {
    id: uid("q"),
    name: csvDraft.fileName,
    baseFileName: sanitizeFilePart(csvDraft.baseFileName),
    sourceType: "csv",
    repeat,
    promptColIdx: pIdx,
    responseColIdx: rIdx,
    allRows: csvDraft.rows.map((r) => [...r]),
    items,
  };
  ws.queues.push(newQueue);

  saveLocalState();
  const appended = await appendQueueIfTabActive(selectedTabId, newQueue);
  renderQueueList();
  renderTabStrip();
  if (!appended) {
    logForTab(
      selectedTabId,
      "info",
      `Added "${csvDraft.fileName}" (${items.length} prompts × ${repeat})`,
    );
  }
  clearCsvDraft();
});

// ── Quick Prompts Queue Creation ──────────────────────────
dom.btnAddTextQueue.addEventListener("click", async () => {
  if (selectedTabId == null) return;
  dom.errText.classList.add("hidden");
  const raw = dom.textPrompts.value.trim();
  if (!raw) {
    dom.errText.textContent = "Enter at least one prompt.";
    dom.errText.classList.remove("hidden");
    return;
  }

  const splitDashes = dom.chkSplitDashes.checked;
  const parts = splitDashes
    ? raw.split(/^\s*---\s*$/m).map((s) => s.trim()).filter(Boolean)
    : raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);

  if (!parts.length) {
    dom.errText.textContent = "No valid prompts found.";
    dom.errText.classList.remove("hidden");
    return;
  }

  const ws = getWs();
  const name =
    dom.textName.value.trim() || `Prompt Queue #${ws.queues.length + 1}`;
  const repeat = Math.min(100, Math.max(1, parseInt(dom.textRepeat.value, 10) || 1));

  const allRows = [["Prompt", "Response"], ...parts.map((p) => [p, ""])];
  const items = parts.map((p, i) => ({ row: i + 2, prompt: p }));

  const newQueue = {
    id: uid("q"),
    name,
    baseFileName: sanitizeFilePart(name),
    sourceType: "text",
    repeat,
    promptColIdx: 0,
    responseColIdx: 1,
    allRows,
    items,
  };
  ws.queues.push(newQueue);

  saveLocalState();
  const appended = await appendQueueIfTabActive(selectedTabId, newQueue);
  renderQueueList();
  renderTabStrip();
  if (!appended) {
    logForTab(
      selectedTabId,
      "info",
      `Added "${name}" (${items.length} prompts × ${repeat})`,
    );
  }

  dom.textName.value = "";
  dom.textPrompts.value = "";
  dom.textRepeat.value = "1";
});

// ── Render Queue List (Selected Tab) ──────────────────────
function renderQueueList() {
  const ws = getWs();
  const hasQueues = ws.queues.length > 0;
  const locked = isTabActive(ws);

  dom.emptyQueues.classList.toggle("hidden", hasQueues);
  dom.queueList.classList.toggle("hidden", !hasQueues);
  dom.btnClearAll.classList.toggle("hidden", !hasQueues || locked);

  const totalRuns = ws.queues.reduce((s, q) => s + q.repeat, 0);
  const totalPrompts = ws.queues.reduce((s, q) => s + q.items.length * q.repeat, 0);

  dom.tagQueues.textContent =
    totalRuns === ws.queues.length
      ? `${ws.queues.length} queue${ws.queues.length !== 1 ? "s" : ""}`
      : `${ws.queues.length} queue${ws.queues.length !== 1 ? "s" : ""} (${totalRuns} runs)`;
  dom.tagTotalPrompts.textContent = `${totalPrompts} prompt${totalPrompts !== 1 ? "s" : ""}`;

  dom.queueList.innerHTML = "";

  ws.queues.forEach((q, idx) => {
    const card = document.createElement("div");
    card.className = "queue-card";

    const top = document.createElement("div");
    top.className = "queue-card-top";

    const titleWrap = document.createElement("div");
    titleWrap.className = "queue-card-title-wrap";

    const num = document.createElement("span");
    num.className = "queue-num";
    num.textContent = `#${idx + 1}`;

    const nameEl = document.createElement("span");
    nameEl.className = "queue-name";
    nameEl.title = q.name;
    nameEl.textContent = q.name;

    const badge = document.createElement("span");
    badge.className = "queue-type";
    badge.textContent = q.sourceType === "csv" ? "CSV" : "Text";

    titleWrap.append(num, nameEl, badge);

    const actions = document.createElement("div");
    actions.className = "queue-actions";

    const stepper = document.createElement("div");
    stepper.className = "repeat-stepper";
    stepper.title = "Run this same queue N times";

    const btnMinus = document.createElement("button");
    btnMinus.type = "button";
    btnMinus.className = "repeat-btn";
    btnMinus.textContent = "−";
    btnMinus.disabled = locked || q.repeat <= 1;
    btnMinus.addEventListener("click", () => {
      q.repeat = Math.max(1, q.repeat - 1);
      saveLocalState();
      renderQueueList();
      renderTabStrip();
    });

    const repVal = document.createElement("span");
    repVal.className = "repeat-val";
    repVal.textContent = `${q.repeat}×`;

    const btnPlus = document.createElement("button");
    btnPlus.type = "button";
    btnPlus.className = "repeat-btn";
    btnPlus.textContent = "+";
    btnPlus.disabled = locked || q.repeat >= 100;
    btnPlus.addEventListener("click", () => {
      q.repeat = Math.min(100, q.repeat + 1);
      saveLocalState();
      renderQueueList();
      renderTabStrip();
    });

    stepper.append(btnMinus, repVal, btnPlus);

    const btnDup = document.createElement("button");
    btnDup.type = "button";
    btnDup.className = "icon-btn";
    btnDup.title = locked
      ? "Duplicate & append to running batch (resets delay timer)"
      : "Duplicate this queue into this tab's list";
    btnDup.textContent = "⧉";
    btnDup.addEventListener("click", async () => {
      const clone = {
        ...q,
        id: uid("q"),
        allRows: q.allRows.map((r) => [...r]),
        items: q.items.map((it) => ({ ...it })),
      };
      if (locked) {
        ws.queues.push(clone);
        saveLocalState();
        await appendQueueIfTabActive(selectedTabId, clone);
      } else {
        ws.queues.splice(idx + 1, 0, clone);
        saveLocalState();
        logForTab(selectedTabId, "info", `Duplicated queue "${q.name}"`);
      }
      renderQueueList();
      renderTabStrip();
    });

    const btnUp = document.createElement("button");
    btnUp.type = "button";
    btnUp.className = "icon-btn";
    btnUp.title = "Move up";
    btnUp.textContent = "↑";
    btnUp.disabled = locked || idx === 0;
    btnUp.addEventListener("click", () => {
      [ws.queues[idx - 1], ws.queues[idx]] = [ws.queues[idx], ws.queues[idx - 1]];
      saveLocalState();
      renderQueueList();
    });

    const btnDown = document.createElement("button");
    btnDown.type = "button";
    btnDown.className = "icon-btn";
    btnDown.title = "Move down";
    btnDown.textContent = "↓";
    btnDown.disabled = locked || idx === ws.queues.length - 1;
    btnDown.addEventListener("click", () => {
      [ws.queues[idx + 1], ws.queues[idx]] = [ws.queues[idx], ws.queues[idx + 1]];
      saveLocalState();
      renderQueueList();
    });

    const btnDel = document.createElement("button");
    btnDel.type = "button";
    btnDel.className = "icon-btn";
    btnDel.title = "Remove queue";
    btnDel.textContent = "✕";
    btnDel.disabled = locked;
    btnDel.addEventListener("click", () => {
      ws.queues.splice(idx, 1);
      saveLocalState();
      renderQueueList();
      renderTabStrip();
    });

    actions.append(stepper, btnDup, btnUp, btnDown, btnDel);
    top.append(titleWrap, actions);

    const sub = document.createElement("div");
    sub.className = "queue-card-sub";
    const firstPrompt = q.items[0]?.prompt ? trunc(q.items[0].prompt, 44) : "";
    const leftSub = document.createElement("span");
    leftSub.textContent = `${q.items.length} prompt${q.items.length !== 1 ? "s" : ""} · ${q.items.length * q.repeat} total`;
    const rightSub = document.createElement("span");
    rightSub.textContent = firstPrompt ? `"${firstPrompt}"` : "";
    sub.append(leftSub, rightSub);

    card.append(top, sub);
    dom.queueList.appendChild(card);
  });

  refreshControls();
}

dom.btnClearAll.addEventListener("click", () => {
  const ws = getWs();
  if (isTabActive(ws)) return;
  ws.queues = [];
  saveLocalState();
  renderQueueList();
  renderTabStrip();
});

// ── Settings & Model Detection Listeners ──────────────────
dom.selectModel.addEventListener("change", () => {
  const ws = getWs();
  ws.settings.modelChoice = dom.selectModel.value;
  dom.inputCustomModel.classList.toggle(
    "hidden",
    dom.selectModel.value !== "__custom__",
  );
  saveLocalState();
  if (selectedTabId != null && isTabActive(ws)) {
    chrome.runtime.sendMessage({
      type: "UPDATE_TAB_CONFIG",
      payload: {
        tabId: selectedTabId,
        targetModel: getEffectiveTargetModel(ws),
      },
    });
  }
});

dom.inputCustomModel.addEventListener("input", () => {
  const ws = getWs();
  ws.settings.customModel = dom.inputCustomModel.value;
  saveLocalState();
  if (selectedTabId != null && isTabActive(ws)) {
    chrome.runtime.sendMessage({
      type: "UPDATE_TAB_CONFIG",
      payload: {
        tabId: selectedTabId,
        targetModel: getEffectiveTargetModel(ws),
      },
    });
  }
});

dom.btnDetectModels.addEventListener("click", async () => {
  if (selectedTabId == null) {
    dom.modelDetectStatus.textContent = "Select an open Gemini tab first.";
    dom.modelDetectStatus.className = "detect-status warn";
    dom.modelDetectStatus.classList.remove("hidden");
    return;
  }
  dom.btnDetectModels.disabled = true;
  dom.btnDetectModels.textContent = "...";
  dom.modelDetectStatus.classList.add("hidden");
  try {
    const [inj] = await chrome.scripting.executeScript({
      target: { tabId: selectedTabId },
      func: async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const isVisible = (el) => {
          if (!el) return false;
          const st = getComputedStyle(el);
          if (
            st.display === "none" ||
            st.visibility === "hidden" ||
            st.opacity === "0"
          ) {
            return false;
          }
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const deepQueryAll = (root, selector, out = []) => {
          if (!root) return out;
          try {
            root.querySelectorAll?.(selector).forEach((el) => out.push(el));
          } catch {}
          for (const el of root.querySelectorAll?.("*") || []) {
            if (el.shadowRoot) deepQueryAll(el.shadowRoot, selector, out);
          }
          return out;
        };
        const stripIcons = (s) =>
          String(s || "")
            .replace(
              /\b(keyboard_arrow_down|keyboard_arrow_up|arrow_drop_down|expand_more|expand_less|check|done|arrow_forward)\b/gi,
              " ",
            )
            .replace(/\s+/g, " ")
            .trim();
        const cleanText = (el) => {
          if (!el) return "";
          try {
            const clone = el.cloneNode(true);
            clone
              .querySelectorAll(
                'mat-icon, .mat-icon, .google-symbols, svg, [aria-hidden="true"]',
              )
              .forEach((n) => n.remove());
            const txt = stripIcons(clone.textContent);
            if (txt) return txt;
          } catch {}
          return stripIcons(el.innerText || el.textContent || "");
        };

        const btnSels = [
          '[data-test-id="bard-mode-menu-button"]',
          "bard-mode-switcher button",
          "model-selector-button",
          '[data-test-id="model-selector"]',
          ".model-selector",
          'button[class*="mode-switch" i]',
          'button[class*="model-selector" i]',
          'button[aria-label*="Switch model" i]',
          'button[aria-label*="Switch mode" i]',
          'button[aria-label*="model" i]',
          'button[aria-label*="Model"]',
          'button[aria-label*="mode" i][aria-haspopup]',
          'input-area-v2 button[aria-haspopup]',
          '.input-area button[aria-haspopup]',
          '.trailing-actions-wrapper button[aria-haspopup]',
        ];
        let btn = null;
        for (const s of btnSels) {
          const matches = deepQueryAll(document, s).filter((el) => {
            if (!isVisible(el)) return false;
            const t = cleanText(el);
            return t.length >= 2 && t.length <= 40;
          });
          if (matches.length) {
            btn = matches[0];
            break;
          }
        }
        if (!btn) {
          return { ok: false, error: "Model switcher button not found on page." };
        }

        const current = cleanText(btn);
        const primaryMenuSel = [
          '[role="menuitem"]',
          '[role="menuitemradio"]',
          '[role="menuitemcheckbox"]',
          '[role="option"]',
          "button.mat-mdc-menu-item",
          ".bard-mode-list-button",
        ].join(",");
        const fallbackMenuSel = [
          ".cdk-overlay-container button",
          ".cdk-overlay-pane button",
          ".cdk-overlay-pane [role]",
          '[role="menu"] button',
          '[role="listbox"] button',
          ":popover-open button",
        ].join(",");

        const getMenuItems = () => {
          const p = deepQueryAll(document, primaryMenuSel).filter(
            (el) => isVisible(el) && cleanText(el).length > 0,
          );
          if (p.length) return [...new Set(p)];
          return deepQueryAll(document, fallbackMenuSel).filter((el) => {
            if (!isVisible(el)) return false;
            const t = cleanText(el);
            return t.length > 0 && t.length < 160;
          });
        };

        const wasAlreadyOpen = getMenuItems().length > 0;
        if (!wasAlreadyOpen) btn.click();

        let items = [];
        const start = Date.now();
        while (Date.now() - start < 2800) {
          items = getMenuItems();
          if (items.length) break;
          await sleep(120);
        }

        const models = [];
        for (const item of items) {
          const lines = (item.innerText || cleanText(item))
            .split(/\r?\n/)
            .map((l) => stripIcons(l))
            .filter((l) => l.length > 0 && l.length < 60);
          const uniqueLines = [...new Set(lines)];
          let label = "";
          if (uniqueLines.length >= 2) {
            label = `${uniqueLines[0]} (${uniqueLines[1]})`;
          } else if (uniqueLines.length === 1) {
            label = uniqueLines[0];
          }
          if (label && !models.includes(label)) models.push(label);
        }

        if (!wasAlreadyOpen) {
          const backdrop = document.querySelector(".cdk-overlay-backdrop");
          if (backdrop) {
            backdrop.click();
          } else {
            (document.activeElement || document).dispatchEvent(
              new KeyboardEvent("keydown", {
                key: "Escape",
                bubbles: true,
                composed: true,
              }),
            );
            await sleep(80);
            if (getMenuItems().length) btn.click();
          }
        }

        return { ok: true, current, models };
      },
    });

    const res = inj?.result;
    if (res?.ok && res.models?.length) {
      detectedModels = res.models;
      renderModelOptions(dom.selectModel.value);
      saveLocalState();
      dom.modelDetectStatus.textContent = `Detected ${res.models.length} option(s): ${res.models.join(", ")}`;
      dom.modelDetectStatus.className = "detect-status";
      dom.modelDetectStatus.classList.remove("hidden");
      logForTab(selectedTabId, "ok", `Detected models: ${res.models.join(", ")}`);
    } else if (res?.current) {
      if (!detectedModels.includes(res.current)) {
        detectedModels = [res.current, ...detectedModels];
      }
      renderModelOptions(dom.selectModel.value);
      saveLocalState();
      dom.modelDetectStatus.textContent = `Current model detected: "${res.current}" (menu options not exposed).`;
      dom.modelDetectStatus.className = "detect-status";
      dom.modelDetectStatus.classList.remove("hidden");
      logForTab(selectedTabId, "info", `Current model: ${res.current}`);
    } else {
      const msg = res?.error || "Could not detect models from Gemini.";
      dom.modelDetectStatus.textContent = msg;
      dom.modelDetectStatus.className = "detect-status warn";
      dom.modelDetectStatus.classList.remove("hidden");
      logForTab(selectedTabId, "warn", msg);
    }
  } catch (err) {
    dom.modelDetectStatus.textContent = `Detect failed: ${err.message}`;
    dom.modelDetectStatus.className = "detect-status warn";
    dom.modelDetectStatus.classList.remove("hidden");
    logForTab(selectedTabId, "warn", `Model detect failed: ${err.message}`);
  } finally {
    dom.btnDetectModels.disabled = false;
    dom.btnDetectModels.textContent = "Detect";
  }
});

[dom.postDelay, dom.settleSec, dom.chkAutoDownload, dom.chkAutoFocus].forEach(
  (el) => {
    el.addEventListener("change", () => {
      const ws = getWs();
      ws.settings.postDelay = dom.postDelay.value;
      ws.settings.settleSec = dom.settleSec.value;
      ws.settings.autoDownload = dom.chkAutoDownload.checked;
      ws.settings.autoFocus = dom.chkAutoFocus.checked;
      saveLocalState();

      if (selectedTabId != null && isTabActive(ws)) {
        chrome.runtime.sendMessage({
          type: "UPDATE_TAB_CONFIG",
          payload: {
            tabId: selectedTabId,
            postOutputDelaySec: Math.max(0, Number(dom.postDelay.value) || 0),
            autoFocusTab: dom.chkAutoFocus.checked,
          },
        });
      }
    });
  },
);

// ── Per-Tab Controls ──────────────────────────────────────
function refreshControls() {
  const ws = getWs();
  const active = isTabActive(ws);
  const paused = ws.engineStatus === "paused";
  const tab = openTabs.find((t) => t.id === selectedTabId);
  const loggedIn = tab ? tab.status !== "logged-out" : false;

  dom.btnStart.classList.toggle("hidden", active);
  dom.btnPause.classList.toggle("hidden", !active || paused);
  dom.btnResume.classList.toggle("hidden", !paused);
  dom.btnStop.classList.toggle("hidden", !active);

  dom.btnStart.disabled =
    active || !tab || ws.queues.length === 0 || !loggedIn;
  dom.settleSec.disabled = active;
  dom.btnDetectModels.disabled = active || !tab || !loggedIn;
}

async function startTabBatch(tabId) {
  const ws = getWs(tabId);
  const tab = openTabs.find((t) => t.id === tabId);
  if (!tab || tab.status === "logged-out" || !ws.queues.length || isTabActive(ws)) {
    return;
  }

  const expandedJobs = [];
  ws.jobTemplates = {};
  ws.downloadedJobIds = [];
  ws.completedJobs = [];

  for (const q of ws.queues) {
    expandedJobs.push(...expandQueueToJobs(ws, q));
  }

  ws.liveJobs = expandedJobs.map((j) => ({
    ...j,
    status: "pending",
    items: j.items.map((it) => ({
      ...it,
      status: "pending",
      response: "",
      error: "",
    })),
  }));

  await saveSessionTemplates();

  const postOutputDelaySec = Math.max(0, Number(ws.settings.postDelay) || 0);
  const settleTimeMs = Math.max(
    500,
    Math.round((Number(ws.settings.settleSec) || 2.5) * 1000),
  );
  const targetModel = getEffectiveTargetModel(ws);
  const autoFocusTab = !!ws.settings.autoFocus;

  ws.engineStatus = "running";
  ws.current = 0;
  ws.total = expandedJobs.reduce((s, j) => s + j.items.length, 0);
  ws.currentPrompt = "";
  ws.delayRemainingSec = 0;

  chrome.runtime.sendMessage({
    type: "START_TAB_BATCH",
    payload: {
      tabId,
      jobs: expandedJobs,
      postOutputDelaySec,
      settleTimeMs,
      targetModel,
      autoFocusTab,
    },
  });

  if (tabId === selectedTabId) {
    renderAllForSelectedTab();
  } else {
    renderTabStrip();
  }
}

function stopTabBatch(tabId) {
  const ws = getWs(tabId);
  ws.engineStatus = "idle";
  ws.delayRemainingSec = 0;
  chrome.runtime.sendMessage({
    type: "STOP_TAB_BATCH",
    payload: { tabId },
  });

  for (const lj of ws.liveJobs) {
    const hasDone = lj.items.some((it) => it.status === "done");
    const alreadySaved = ws.completedJobs.some((cj) => cj.jobId === lj.jobId);
    if (hasDone && !alreadySaved) {
      ws.completedJobs.push({ ...lj, status: "stopped" });
    }
  }
  if (tabId === selectedTabId) {
    renderAllForSelectedTab();
  } else {
    renderTabStrip();
  }
}

dom.btnStart.addEventListener("click", () => {
  if (selectedTabId != null) startTabBatch(selectedTabId);
});

dom.btnPause.addEventListener("click", () => {
  if (selectedTabId == null) return;
  const ws = getWs();
  ws.engineStatus = "paused";
  chrome.runtime.sendMessage({
    type: "PAUSE_TAB_BATCH",
    payload: { tabId: selectedTabId },
  });
  renderTabStrip();
  refreshControls();
});

dom.btnResume.addEventListener("click", () => {
  if (selectedTabId == null) return;
  const ws = getWs();
  ws.engineStatus = "running";
  chrome.runtime.sendMessage({
    type: "RESUME_TAB_BATCH",
    payload: { tabId: selectedTabId },
  });
  renderTabStrip();
  refreshControls();
});

dom.btnStop.addEventListener("click", () => {
  if (selectedTabId != null) stopTabBatch(selectedTabId);
});

dom.btnStartAll.addEventListener("click", async () => {
  for (const tab of openTabs) {
    const ws = getWs(tab.id);
    if (tab.status !== "logged-out" && ws.queues.length > 0 && !isTabActive(ws)) {
      await startTabBatch(tab.id);
    }
  }
});

dom.btnStopAll.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "STOP_ALL_BATCHES" }).catch(() => {});
  for (const [k, ws] of Object.entries(tabWorkspaces)) {
    if (isTabActive(ws)) {
      stopTabBatch(Number(k));
    }
  }
  renderAllForSelectedTab();
});

// ── Progress & Results ────────────────────────────────────
function renderDelayCountdown(remainingSec, totalSec) {
  dom.phaseBanner.classList.add("hidden");
  dom.delayBanner.classList.remove("hidden");
  dom.delayText.textContent = `Task done — sending next prompt in ${remainingSec}s`;
  const tot = Math.max(1, Number(totalSec) || remainingSec || 1);
  dom.delayRatio.textContent = `${remainingSec}s / ${tot}s`;
  const pct = Math.max(0, Math.min(100, Math.round((remainingSec / tot) * 100)));
  dom.delayBar.style.width = `${pct}%`;
}

function updateProgress(current, total, text) {
  dom.progressWrap.classList.remove("hidden");
  const pct = total === 0 ? 0 : Math.round((current / total) * 100);
  dom.progressLabel.textContent = `Prompt ${current} / ${total}`;
  dom.progressPct.textContent = `${pct}%`;
  dom.progressBar.style.width = `${pct}%`;
  dom.progressCurrent.textContent = text ? text : "";
}

function getTemplateRows(ws, tpl) {
  if (!tpl) return null;
  if (tpl.queueId && ws.rowTemplates[tpl.queueId]) {
    return ws.rowTemplates[tpl.queueId];
  }
  return tpl.allRows || null;
}

function buildCsvForJob(ws, job) {
  const tpl = ws.jobTemplates[job.jobId];
  const tplRows = getTemplateRows(ws, tpl);
  const rows = tplRows
    ? tplRows.map((r) => [...r])
    : [["Row", "Prompt", "Response"]];
  const rColIdx = tpl ? tpl.responseColIdx : 2;

  if (tplRows) {
    for (const item of job.items || []) {
      const rIdx = (item.row || 1) - 1;
      if (rows[rIdx]) {
        while (rows[rIdx].length <= rColIdx) rows[rIdx].push("");
        rows[rIdx][rColIdx] = item.response || "";
      }
    }
  } else {
    for (const item of job.items || []) {
      rows.push([item.row, item.prompt || "", item.response || ""]);
    }
  }
  return serializeCsv(rows);
}

function triggerCsvDownload(csvText, fileName) {
  const blob = new Blob(["\uFEFF" + csvText], {
    type: "text/csv;charset=utf-8;",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function getJobFileName(ws, job) {
  const tpl = ws.jobTemplates[job.jobId];
  const base = tpl?.baseFileName || sanitizeFilePart(job.name);
  return job.totalRuns > 1
    ? `${base}_run${job.runIndex}_result.csv`
    : `${base}_result.csv`;
}

function maybeAutoDownloadJob(tabId, job) {
  const ws = getWs(tabId);
  if (ws.settings.autoDownload === false) return;
  if (ws.downloadedJobIds.includes(job.jobId)) return;
  const doneCount = (job.items || []).filter((i) => i.status === "done").length;
  if (doneCount === 0) return;

  const fileName = getJobFileName(ws, job);
  triggerCsvDownload(buildCsvForJob(ws, job), fileName);
  ws.downloadedJobIds.push(job.jobId);
  saveSessionTemplates();
  logForTab(tabId, "ok", `Downloaded ${fileName}`);
}

function renderResults() {
  const ws = getWs();
  const has = ws.completedJobs.length > 0;
  dom.sectionResults.classList.toggle("hidden", !has);
  dom.resultsList.innerHTML = "";

  ws.completedJobs.forEach((job) => {
    const row = document.createElement("div");
    row.className = "result-row";

    const info = document.createElement("div");
    info.className = "result-info";

    const name = document.createElement("div");
    name.className = "result-name";
    name.textContent =
      job.totalRuns > 1
        ? `${job.name} (Run ${job.runIndex}/${job.totalRuns})`
        : job.name;

    const doneCount = (job.items || []).filter((i) => i.status === "done").length;
    const errCount = (job.items || []).filter((i) => i.status === "error").length;

    const meta = document.createElement("div");
    meta.className = "result-meta";
    meta.textContent =
      `${doneCount}/${job.items.length} done` +
      (errCount ? ` · ${errCount} error` : "");

    info.append(name, meta);

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-ghost";
    btn.style.padding = "5px 9px";
    btn.style.fontSize = "11px";
    btn.textContent = "Download CSV";
    btn.addEventListener("click", () => {
      const fn = getJobFileName(ws, job);
      triggerCsvDownload(buildCsvForJob(ws, job), fn);
      if (!ws.downloadedJobIds.includes(job.jobId)) {
        ws.downloadedJobIds.push(job.jobId);
        saveSessionTemplates();
      }
    });

    row.append(info, btn);
    dom.resultsList.appendChild(row);
  });
}

dom.btnDownloadAll.addEventListener("click", () => {
  const ws = getWs();
  if (!ws.completedJobs.length) return;
  const merged = [["Queue", "Run", "Row", "Prompt", "Response", "Status"]];
  for (const job of ws.completedJobs) {
    const tpl = ws.jobTemplates[job.jobId];
    const tplRows = getTemplateRows(ws, tpl);
    for (const item of job.items || []) {
      const prompt =
        item.prompt ||
        tplRows?.[item.row - 1]?.[tpl?.promptColIdx ?? 0] ||
        "";
      merged.push([
        job.name,
        `${job.runIndex}/${job.totalRuns}`,
        item.row,
        prompt,
        item.response || item.error || "",
        item.status,
      ]);
    }
  }
  triggerCsvDownload(
    serializeCsv(merged),
    `gemini_tab_${selectedTabId}_all_results.csv`,
  );
  logForTab(selectedTabId, "ok", "Downloaded merged CSV for this tab");
});

// ── Background Runtime Messages ───────────────────────────
chrome.runtime.onMessage.addListener((msg) => {
  if (!msg?.type) return;
  const tabId = msg.tabId ?? msg.payload?.tabId;
  if (tabId == null) return;
  const ws = getWs(tabId);
  const isCurrent = tabId === selectedTabId;

  switch (msg.type) {
    case "TAB_LOG":
      if (msg.entry) {
        ws.logs.push(msg.entry);
        if (ws.logs.length > LOG_MAX) ws.logs.splice(0, ws.logs.length - LOG_MAX);
        if (isCurrent) renderLogs();
      }
      break;

    case "JOB_STARTED":
      break;

    case "ITEM_PROGRESS": {
      ws.engineStatus = "running";
      ws.current = msg.current;
      ws.total = msg.total;
      ws.currentPrompt = msg.prompt;
      ws.delayRemainingSec = 0;

      if (isCurrent) {
        dom.delayBanner.classList.add("hidden");
        dom.phaseBanner.classList.remove("hidden");
        dom.phaseBanner.textContent = "Sending prompt & waiting for Gemini to finish...";
        const tpl = ws.jobTemplates[msg.jobId];
        const prefix = tpl
          ? tpl.totalRuns > 1
            ? `[${tpl.name} · Run ${tpl.runIndex}/${tpl.totalRuns}] `
            : `[${tpl.name}] `
          : "";
        updateProgress(
          msg.current,
          msg.total,
          `${prefix}"${trunc(msg.prompt, 42)}"`,
        );
        refreshControls();
      }
      renderTabStrip();
      break;
    }

    case "ITEM_DONE":
      if (ws.liveJobs[msg.jobIdx]?.items?.[msg.itemIdx]) {
        ws.liveJobs[msg.jobIdx].items[msg.itemIdx].status = "done";
        ws.liveJobs[msg.jobIdx].items[msg.itemIdx].response = msg.response || "";
      }
      break;

    case "ITEM_ERROR":
      if (ws.liveJobs[msg.jobIdx]?.items?.[msg.itemIdx]) {
        ws.liveJobs[msg.jobIdx].items[msg.itemIdx].status = "error";
        ws.liveJobs[msg.jobIdx].items[msg.itemIdx].error = msg.error || "";
      }
      break;

    case "MODEL_SWITCHED":
      break;

    case "GENERATING_STATUS":
      if (isCurrent) {
        dom.delayBanner.classList.add("hidden");
        dom.phaseBanner.classList.remove("hidden");
        if (msg.manualWait) {
          dom.phaseBanner.textContent = `Auto-detected active prompt — waiting for finish (${msg.elapsedSec}s)...`;
        } else {
          dom.phaseBanner.textContent = msg.generating
            ? `Waiting for Gemini to finish task (${msg.elapsedSec}s)...`
            : `Verifying output is final (${msg.elapsedSec}s)...`;
        }
      }
      break;

    case "WAITING_DELAY":
      ws.engineStatus = "waiting";
      ws.delayRemainingSec = msg.remainingSec;
      if (isCurrent) {
        renderDelayCountdown(msg.remainingSec, msg.totalSec);
        refreshControls();
      }
      renderTabStrip();
      break;

    case "JOB_DONE": {
      const job = {
        jobId: msg.jobId,
        name: ws.jobTemplates[msg.jobId]?.name || "Queue",
        runIndex: ws.jobTemplates[msg.jobId]?.runIndex || 1,
        totalRuns: ws.jobTemplates[msg.jobId]?.totalRuns || 1,
        status: msg.status,
        items: msg.items || [],
      };
      const existingIdx = ws.completedJobs.findIndex(
        (j) => j.jobId === job.jobId,
      );
      if (existingIdx >= 0) ws.completedJobs[existingIdx] = job;
      else ws.completedJobs.push(job);
      if (isCurrent) renderResults();
      maybeAutoDownloadJob(tabId, job);
      break;
    }

    case "BATCH_DONE":
      ws.engineStatus = "done";
      ws.delayRemainingSec = 0;
      if (isCurrent) {
        dom.delayBanner.classList.add("hidden");
        dom.phaseBanner.classList.add("hidden");
        renderQueueList();
        refreshControls();
      }
      renderTabStrip();
      break;

    case "JOBS_UPDATED":
      ws.current = msg.current;
      ws.total = msg.total;
      if (isCurrent && isTabActive(ws)) {
        updateProgress(
          ws.current,
          ws.total,
          ws.currentPrompt ? `"${trunc(ws.currentPrompt, 42)}"` : "",
        );
      }
      renderTabStrip();
      break;

    case "TAB_STATUS":
      ws.engineStatus = msg.status || "idle";
      if (isCurrent) refreshControls();
      renderTabStrip();
      break;
  }
});

// ── Sync All Background Sessions on Popup Open ────────────
async function syncAllWithBackground() {
  try {
    const resp = await chrome.runtime.sendMessage({ type: "GET_ALL_STATES" });
    const bgSessions = resp?.sessions || {};
    for (const [k, bg] of Object.entries(bgSessions)) {
      const tabId = Number(k);
      const ws = getWs(tabId);
      ws.engineStatus = bg.status || "idle";
      ws.current = bg.current || 0;
      ws.total = bg.total || 0;
      ws.currentPrompt = bg.currentPrompt || "";
      ws.delayRemainingSec = bg.delayRemainingSec || 0;
      if (Array.isArray(bg.logs) && bg.logs.length > 0) {
        ws.logs = bg.logs.slice(-LOG_MAX);
      }

      if (Array.isArray(bg.jobs) && bg.jobs.length > 0) {
        ws.liveJobs = bg.jobs.map((j) => {
          const tpl = ws.jobTemplates[j.jobId];
          const tplRows = getTemplateRows(ws, tpl);
          return {
            ...j,
            items: j.items.map((it) => ({
              ...it,
              prompt:
                it.prompt ||
                tplRows?.[it.row - 1]?.[tpl?.promptColIdx ?? 0] ||
                "",
            })),
          };
        });
        ws.completedJobs = ws.liveJobs.filter(
          (j) => j.status === "done" || j.status === "error",
        );
        ws.completedJobs.forEach((job) => maybeAutoDownloadJob(tabId, job));
      }
    }
  } catch {}
}

// ── Init ──────────────────────────────────────────────────
(async () => {
  await loadAllSavedState();
  await syncAllWithBackground();
  await refreshGeminiTabs();
  renderAllForSelectedTab();
  setInterval(refreshGeminiTabs, 8000);
})();
