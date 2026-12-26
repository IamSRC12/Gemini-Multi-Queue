/* ─────────────────────────────────────────────────────────
   background.js — Gemini Multi-Queue Service Worker
   - Independent per-tab queue engines (control multiple Gemini tabs separately)
   - SW-driven polling (immune to 5-min background webpage timer throttling)
   - Keeps tabs non-discardable & requests system keep-awake during active runs
   - Never changes a tab's conversation URL
   - Enforces configurable delay AFTER output is confirmed final
   ───────────────────────────────────────────────────────── */
"use strict";

// ── Per-Tab Session Store ─────────────────────────────────
const sessions = new Map(); // tabId -> TabSession
const pauseResolvers = new Map(); // tabId -> resolve()
const activeRunLoops = new Set(); // tabIds currently running runTabBatch

function createEmptySession(tabId) {
  return {
    tabId,
    runToken: 0,
    status: "idle", // idle | running | waiting | paused | done
    jobs: [],
    currentJobIdx: 0,
    current: 0,
    total: 0,
    currentPrompt: "",
    postOutputDelaySec: 3,
    settleTimeMs: 2500,
    targetModel: "",
    autoFocusTab: false,
    delayRemainingSec: 0,
    delayResetRequested: false,
    logs: [],
  };
}

function getOrCreateSession(tabId) {
  if (!sessions.has(tabId)) {
    sessions.set(tabId, createEmptySession(tabId));
  }
  return sessions.get(tabId);
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function appendTabLog(s, type, msg) {
  if (!s) return;
  const d = new Date();
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  const entry = { time, type, msg };
  s.logs.push(entry);
  if (s.logs.length > 200) s.logs.splice(0, s.logs.length - 200);
  persistTabLogs();
  broadcast({ type: "TAB_LOG", tabId: s.tabId, entry });
}

async function persistTabLogs() {
  try {
    const logsMap = {};
    for (const [tabId, s] of sessions.entries()) {
      if (s.logs.length) logsMap[String(tabId)] = s.logs;
    }
    await chrome.storage.local.set({ mq_tabLogs: logsMap });
  } catch {}
}

async function restoreTabLogs() {
  try {
    const data = await chrome.storage.local.get("mq_tabLogs");
    const map = data.mq_tabLogs;
    if (!map || typeof map !== "object") return;
    for (const [k, logs] of Object.entries(map)) {
      const tabId = Number(k);
      if (!Number.isFinite(tabId) || !Array.isArray(logs)) continue;
      const s = getOrCreateSession(tabId);
      if (s.logs.length === 0) s.logs = logs.slice(-200);
    }
  } catch {}
}

function serializeSession(s) {
  return {
    tabId: s.tabId,
    runToken: s.runToken || 0,
    status: s.status,
    currentJobIdx: s.currentJobIdx,
    current: s.current,
    total: s.total,
    currentPrompt: s.currentPrompt,
    postOutputDelaySec: s.postOutputDelaySec,
    settleTimeMs: s.settleTimeMs,
    targetModel: s.targetModel,
    autoFocusTab: !!s.autoFocusTab,
    delayRemainingSec: s.delayRemainingSec,
    jobs: s.jobs.map((job) => ({
      jobId: job.jobId,
      queueId: job.queueId,
      name: job.name,
      runIndex: job.runIndex,
      totalRuns: job.totalRuns,
      status: job.status === "active" ? "pending" : job.status,
      items: job.items.map((it) => ({
        idx: it.idx,
        row: it.row,
        prompt: it.prompt || "",
        status: it.status === "active" ? "pending" : it.status,
        response: it.status === "done" ? it.response || "" : "",
        error: it.error || "",
      })),
    })),
  };
}

async function persistAllSessions() {
  try {
    const obj = {};
    for (const [tabId, s] of sessions.entries()) {
      obj[String(tabId)] = serializeSession(s);
    }
    await chrome.storage.session.set({ bgSessions: obj });
  } catch {}
}

async function restoreAllSessions() {
  try {
    await chrome.storage.session.remove("bgState").catch(() => {});
    await restoreTabLogs();
    const data = await chrome.storage.session.get("bgSessions");
    const saved = data.bgSessions;
    if (!saved || typeof saved !== "object") return;
    for (const [k, s] of Object.entries(saved)) {
      const tabId = Number(k);
      if (!Number.isFinite(tabId)) continue;
      const existing = sessions.get(tabId);
      if (existing && existing.jobs.length > 0) continue;
      sessions.set(tabId, {
        ...createEmptySession(tabId),
        ...s,
        tabId,
        logs: existing?.logs || [],
        jobs: Array.isArray(s.jobs) ? s.jobs : [],
      });
    }
  } catch {}
}

function hasAnyActiveSession() {
  for (const s of sessions.values()) {
    if (
      s.status === "running" ||
      s.status === "waiting" ||
      s.status === "paused"
    ) {
      return true;
    }
  }
  return false;
}

function syncPowerAndKeepalive() {
  if (hasAnyActiveSession()) {
    try {
      chrome.power?.requestKeepAwake("system");
    } catch {}
    chrome.alarms.create("sw-keepalive", { periodInMinutes: 0.5 });
  } else {
    try {
      chrome.power?.releaseKeepAwake();
    } catch {}
    chrome.alarms.clear("sw-keepalive");
  }
}

function setTabBadge(tabId, text, color) {
  try {
    chrome.action?.setBadgeText({ tabId, text: text || "" });
    if (color) chrome.action?.setBadgeBackgroundColor({ tabId, color });
  } catch {}
}

function updateTabHud(tabId, mode, text) {
  execInTab(tabId, pageUpdateHud, [mode, text]).catch(() => {});
}

function clearTabIndicators(tabId) {
  setTabBadge(tabId, "");
  execInTab(tabId, pageClearHud, []).catch(() => {});
}

function stopSessionInternal(tabId) {
  const s = sessions.get(tabId);
  if (s) {
    s.runToken = (s.runToken || 0) + 1;
    s.status = "idle";
    s.jobs = [];
    s.currentJobIdx = 0;
    s.current = 0;
    s.total = 0;
    s.currentPrompt = "";
    s.delayRemainingSec = 0;
    s.delayResetRequested = false;
  }
  const res = pauseResolvers.get(tabId);
  if (res) {
    pauseResolvers.delete(tabId);
    res();
  }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  const s = sessions.get(tabId);
  if (!s) return;
  stopSessionInternal(tabId);
  sessions.delete(tabId);
  persistAllSessions();
  persistTabLogs();
  syncPowerAndKeepalive();
  broadcast({ type: "TAB_STATUS", tabId, status: "idle" });
});

// ── MV3 Keepalive & Crash Recovery ────────────────────────
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== "sw-keepalive") return;

  await restoreAllSessions();
  for (const [tabId, s] of sessions.entries()) {
    if (activeRunLoops.has(tabId)) continue;
    const hasPending = s.jobs.some((j) =>
      j.items.some((it) => it.status === "pending"),
    );
    if ((s.status === "running" || s.status === "waiting") && hasPending) {
      s.status = "running";
      s.runToken = (s.runToken || 0) + 1;
      appendTabLog(s, "warn", "Service worker restarted — resuming queue.");
      runTabBatch(tabId, s.runToken);
    }
  }

  syncPowerAndKeepalive();
});

// ── Message Router ────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg?.type) return false;

  if (msg.type === "GET_ALL_STATES") {
    Promise.all([restoreAllSessions(), chrome.tabs.query({})]).then(
      ([, allOpenTabs]) => {
        const openIds = new Set(allOpenTabs.map((t) => t.id));
        let pruned = false;
        for (const [tabId] of [...sessions.entries()]) {
          if (!openIds.has(tabId)) {
            stopSessionInternal(tabId);
            sessions.delete(tabId);
            pruned = true;
          }
        }
        if (pruned) {
          persistAllSessions();
          persistTabLogs();
        }

        const out = {};
        for (const [tabId, s] of sessions.entries()) {
          out[String(tabId)] = {
            tabId: s.tabId,
            status: s.status,
            currentJobIdx: s.currentJobIdx,
            current: s.current,
            total: s.total,
            currentPrompt: s.currentPrompt,
            postOutputDelaySec: s.postOutputDelaySec,
            settleTimeMs: s.settleTimeMs,
            targetModel: s.targetModel,
            autoFocusTab: !!s.autoFocusTab,
            delayRemainingSec: s.delayRemainingSec,
            logs: s.logs,
            jobs: s.jobs.map((job) => ({
              jobId: job.jobId,
              queueId: job.queueId,
              name: job.name,
              runIndex: job.runIndex,
              totalRuns: job.totalRuns,
              status: job.status,
              items: job.items.map(({ idx, row, prompt, status, response, error }) => ({
                idx,
                row,
                prompt: prompt || "",
                status,
                response: response || "",
                error: error || "",
              })),
            })),
          };
        }
        sendResponse({ sessions: out });
      },
    );
    return true;
  }

  if (msg.type === "STOP_ALL_BATCHES") {
    for (const [tid, s] of [...sessions.entries()]) {
      appendTabLog(s, "warn", "Batch stopped (Stop All).");
      stopSessionInternal(tid);
      clearTabIndicators(tid);
      broadcast({ type: "TAB_STATUS", tabId: tid, status: "idle" });
    }
    sessions.clear();
    syncPowerAndKeepalive();
    chrome.storage.session.remove(["bgSessions", "bgState"]).catch(() => {});
    sendResponse({ ok: true });
    return true;
  }

  const tabId = Number(msg.payload?.tabId);
  if (!Number.isFinite(tabId)) return false;

  switch (msg.type) {
    case "START_TAB_BATCH": {
      const s = getOrCreateSession(tabId);
      if (s.status !== "running" && s.status !== "waiting") {
        s.jobs = (msg.payload.jobs || []).map((job) => ({
          ...job,
          status: "pending",
          items: (job.items || []).map((it, idx) => ({
            ...it,
            idx,
            status: "pending",
            response: "",
            error: "",
          })),
        }));
        s.postOutputDelaySec = Math.max(
          0,
          Number(msg.payload.postOutputDelaySec ?? 3),
        );
        s.settleTimeMs = Math.max(
          500,
          Number(msg.payload.settleTimeMs ?? 2500),
        );
        s.targetModel = (msg.payload.targetModel || "").trim();
        s.autoFocusTab = !!msg.payload.autoFocusTab;
        s.currentJobIdx = 0;
        s.current = 0;
        s.total = s.jobs.reduce(
          (sum, j) => sum + j.items.filter((i) => i.status === "pending").length,
          0,
        );
        s.currentPrompt = "";
        s.delayRemainingSec = 0;
        s.delayResetRequested = false;
        s.runToken = (s.runToken || 0) + 1;
        s.status = "running";

        chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
        appendTabLog(
          s,
          "info",
          `Started: ${s.jobs.length} run(s), ${s.total} prompt(s), model=${s.targetModel || "Default"}, delay=${s.postOutputDelaySec}s`,
        );
        persistAllSessions();
        syncPowerAndKeepalive();
        runTabBatch(tabId, s.runToken);
      }
      sendResponse({ ok: true });
      return true;
    }

    case "PAUSE_TAB_BATCH": {
      const s = sessions.get(tabId);
      if (s && (s.status === "running" || s.status === "waiting")) {
        s.status = "paused";
        appendTabLog(s, "warn", "Batch paused.");
        setTabBadge(tabId, "||", "#d97706");
        updateTabHud(tabId, "paused", `Paused (${s.current}/${s.total})`);
        persistAllSessions();
        syncPowerAndKeepalive();
      }
      sendResponse({ ok: true });
      return true;
    }

    case "RESUME_TAB_BATCH": {
      const s = sessions.get(tabId);
      if (s && s.status === "paused") {
        s.status = "running";
        appendTabLog(s, "info", "Batch resumed.");
        setTabBadge(tabId, "...", "#6366f1");
        persistAllSessions();
        syncPowerAndKeepalive();
        const res = pauseResolvers.get(tabId);
        if (res) {
          pauseResolvers.delete(tabId);
          res();
        }
      }
      sendResponse({ ok: true });
      return true;
    }

    case "STOP_TAB_BATCH": {
      const s = sessions.get(tabId);
      if (s) appendTabLog(s, "warn", "Batch stopped by user.");
      stopSessionInternal(tabId);
      clearTabIndicators(tabId);
      persistAllSessions();
      syncPowerAndKeepalive();
      broadcast({ type: "TAB_STATUS", tabId, status: "idle" });
      sendResponse({ ok: true });
      return true;
    }

    case "UPDATE_TAB_CONFIG": {
      const s = getOrCreateSession(tabId);
      if (msg.payload?.postOutputDelaySec !== undefined) {
        s.postOutputDelaySec = Math.max(
          0,
          Number(msg.payload.postOutputDelaySec),
        );
        if (s.status === "waiting") {
          s.delayResetRequested = true;
        }
      }
      if (msg.payload?.targetModel !== undefined) {
        s.targetModel = String(msg.payload.targetModel || "").trim();
      }
      if (msg.payload?.autoFocusTab !== undefined) {
        s.autoFocusTab = !!msg.payload.autoFocusTab;
      }
      persistAllSessions();
      sendResponse({ ok: true });
      return true;
    }

    case "APPEND_TAB_JOBS": {
      const s = sessions.get(tabId);
      if (
        s &&
        (s.status === "running" ||
          s.status === "waiting" ||
          s.status === "paused")
      ) {
        const added = (msg.payload.jobs || []).map((job) => ({
          ...job,
          status: "pending",
          items: (job.items || []).map((it, idx) => ({
            ...it,
            idx,
            status: "pending",
            response: "",
            error: "",
          })),
        }));
        s.jobs.push(...added);
        s.total = s.jobs.reduce((sum, j) => sum + j.items.length, 0);
        if (msg.payload?.resetTimer !== false && s.status === "waiting") {
          s.delayResetRequested = true;
        }
        appendTabLog(
          s,
          "info",
          `Appended ${added.length} run(s) mid-batch (total ${s.total} prompts).`,
        );
        persistAllSessions();
        broadcast({
          type: "JOBS_UPDATED",
          tabId,
          current: s.current,
          total: s.total,
        });
      }
      sendResponse({ ok: true });
      return true;
    }

    case "RESET_TAB_DELAY": {
      const s = sessions.get(tabId);
      if (s && s.status === "waiting") {
        s.delayResetRequested = true;
      }
      sendResponse({ ok: true });
      return true;
    }

    case "CLEAR_TAB_LOGS": {
      const s = sessions.get(tabId);
      if (s) {
        s.logs = [];
        persistTabLogs();
      }
      sendResponse({ ok: true });
      return true;
    }
  }

  return false;
});

// ── Per-Tab Batch Runner ──────────────────────────────────
async function runTabBatch(tabId, expectedToken) {
  const s = sessions.get(tabId);
  if (!s || s.runToken !== expectedToken) return;

  activeRunLoops.add(tabId);
  try {
    while (
      s.runToken === expectedToken &&
      (s.status === "running" ||
        s.status === "waiting" ||
        s.status === "paused")
    ) {
      if (s.status === "paused") {
        await waitForTabResume(tabId);
        if (s.runToken !== expectedToken || s.status === "idle") return;
      }

      const jobIdx = s.jobs.findIndex((j) =>
        j.items.some((it) => it.status === "pending"),
      );
      if (jobIdx === -1) break;

      s.currentJobIdx = jobIdx;
      const job = s.jobs[jobIdx];
      if (job.status !== "active") {
        job.status = "active";
        const label =
          job.totalRuns > 1
            ? `${job.name} (Run ${job.runIndex}/${job.totalRuns})`
            : job.name;
        appendTabLog(s, "info", `Running queue: ${label}`);
        broadcast({ type: "JOB_STARTED", tabId, jobIdx, jobId: job.jobId });
      }

      const itemIdx = job.items.findIndex((it) => it.status === "pending");
      if (itemIdx === -1) {
        finalizeJob(s, jobIdx);
        continue;
      }

      const item = job.items[itemIdx];
      s.current++;
      s.currentPrompt = item.prompt;
      item.status = "active";
      persistAllSessions();

      broadcast({
        type: "ITEM_PROGRESS",
        tabId,
        jobIdx,
        jobId: job.jobId,
        itemIdx,
        current: s.current,
        total: s.total,
        prompt: item.prompt,
      });

      try {
        const response = await processPromptOnTab(s, expectedToken, item.prompt);
        if (s.runToken !== expectedToken || s.status === "idle") return;

        item.status = "done";
        item.response = response;
        appendTabLog(
          s,
          "ok",
          `Run ${job.runIndex}/${job.totalRuns} Row ${item.row}: Final output captured`,
        );
        persistAllSessions();
        broadcast({
          type: "ITEM_DONE",
          tabId,
          jobIdx,
          jobId: job.jobId,
          itemIdx,
          row: item.row,
          response,
        });
      } catch (err) {
        if (s.runToken !== expectedToken || s.status === "idle") return;

        item.status = "error";
        item.error = err.message;
        appendTabLog(
          s,
          "error",
          `Run ${job.runIndex}/${job.totalRuns} Row ${item.row}: ${err.message}`,
        );
        persistAllSessions();
        broadcast({
          type: "ITEM_ERROR",
          tabId,
          jobIdx,
          jobId: job.jobId,
          itemIdx,
          row: item.row,
          error: err.message,
        });
      }

      if (!job.items.some((it) => it.status === "pending")) {
        finalizeJob(s, jobIdx);
      }

      const hasMorePending = s.jobs.some((j) =>
        j.items.some((it) => it.status === "pending"),
      );

      if (hasMorePending && s.postOutputDelaySec > 0) {
        if (s.status === "paused") {
          await waitForTabResume(tabId);
          if (s.runToken !== expectedToken || s.status === "idle") return;
        }
        if (s.status === "running") {
          await waitPostOutputDelay(s, expectedToken, s.postOutputDelaySec);
          if (s.runToken !== expectedToken || s.status === "idle") return;
        }
      }
    }

    if (s.runToken !== expectedToken || s.status === "idle") return;

    s.status = "done";
    s.delayRemainingSec = 0;
    appendTabLog(s, "ok", "All queues and repeats finished in this tab.");
    clearTabIndicators(tabId);
    persistAllSessions();
    syncPowerAndKeepalive();
    broadcast({ type: "BATCH_DONE", tabId });
  } finally {
    if (s.runToken === expectedToken || s.status === "idle" || s.status === "done") {
      activeRunLoops.delete(tabId);
    }
    syncPowerAndKeepalive();
  }
}

function finalizeJob(s, jobIdx) {
  const job = s.jobs[jobIdx];
  if (!job) return;
  const doneCount = job.items.filter((i) => i.status === "done").length;
  job.status = doneCount > 0 ? "done" : "error";
  persistAllSessions();
  broadcast({
    type: "JOB_DONE",
    tabId: s.tabId,
    jobIdx,
    jobId: job.jobId,
    status: job.status,
    items: job.items,
  });
}

async function waitPostOutputDelay(s, expectedToken, seconds) {
  let remainingMs = Math.round(seconds * 1000);
  s.delayResetRequested = false;
  s.status = "waiting";
  s.delayRemainingSec = Math.ceil(remainingMs / 1000);
  persistAllSessions();

  const notifyTick = () => {
    setTabBadge(s.tabId, `${s.delayRemainingSec}s`, "#0284c7");
    updateTabHud(
      s.tabId,
      "waiting",
      `Task done · Sending next in ${s.delayRemainingSec}s (${s.current}/${s.total})`,
    );
    broadcast({
      type: "WAITING_DELAY",
      tabId: s.tabId,
      remainingSec: s.delayRemainingSec,
      totalSec: s.postOutputDelaySec,
    });
  };
  notifyTick();

  while (remainingMs > 0) {
    if (s.runToken !== expectedToken || s.status === "idle") return;
    if (s.status === "paused") {
      await waitForTabResume(s.tabId);
      if (s.runToken !== expectedToken || s.status === "idle") return;
      s.status = "waiting";
      notifyTick();
    }
    if (s.delayResetRequested) {
      s.delayResetRequested = false;
      remainingMs = Math.round(s.postOutputDelaySec * 1000);
      s.delayRemainingSec = Math.ceil(remainingMs / 1000);
      persistAllSessions();
      notifyTick();
      if (remainingMs <= 0) break;
    }

    const step = Math.min(250, remainingMs);
    await sleep(step);
    remainingMs -= step;

    const nextSec = Math.max(0, Math.ceil(remainingMs / 1000));
    if (nextSec !== s.delayRemainingSec) {
      s.delayRemainingSec = nextSec;
      notifyTick();
    }
  }

  s.delayRemainingSec = 0;
  s.delayResetRequested = false;
  if (s.status === "waiting") {
    s.status = "running";
  }
  persistAllSessions();
}

function waitForTabResume(tabId) {
  return new Promise((resolve) => {
    pauseResolvers.set(tabId, resolve);
  });
}

// ── SW-Driven Tab Execution (Zero Webpage Timer Throttling) ──
async function execInTab(tabId, func, args = []) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func,
    args,
  });
  return results?.[0]?.result;
}

function waitForTabComplete(tabId, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (tab.status === "complete") {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        chrome.tabs.onUpdated.removeListener(onUpd);
        resolve();
      }, timeoutMs);

      const onUpd = (id, info) => {
        if (id === tabId && info.status === "complete") {
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(onUpd);
          resolve();
        }
      };
      chrome.tabs.onUpdated.addListener(onUpd);
    });
  });
}

function checkAborted(s, expectedToken) {
  if (s.runToken !== expectedToken || s.status === "idle") {
    throw new Error("Stopped by user.");
  }
}

function isInProgressText(text, hasActionBar) {
  if (hasActionBar) return false;
  return (
    /^(thinking|analyzing|reasoning|getting|working|loading|searching|planning)\b/i.test(
      text,
    ) ||
    (text.length < 140 && /\.\.\.$|…$/.test(text))
  );
}

function isPageBusyWithExistingPrompt(st) {
  if (!st) return false;
  if (st.generating) return true;
  if ((st.userCount || 0) > (st.responseCount || 0)) return true;
  if ((st.responseCount || 0) > 0 && !st.hasActionBar && !st.composerIdle) {
    return true;
  }
  if (
    (st.responseCount || 0) > 0 &&
    isInProgressText(st.latestText || "", st.hasActionBar)
  ) {
    return true;
  }
  return false;
}

async function waitForTurnCompletion(
  s,
  expectedToken,
  { responsesBefore = null, prompt = "", isManualWait = false } = {},
) {
  const tabId = s.tabId;
  const MAX_WAIT_MS = 30 * 60 * 1000;
  const POLL_MS = 1200;

  const pollStartMs = Date.now();
  let lastText = "";
  let stableStart = 0;
  let hadStopOrBusy = false;
  let emptyDoneStart = 0;
  let retriedSubmit = false;
  let lastGenBroadcastSec = -1;

  while (Date.now() - pollStartMs < MAX_WAIT_MS) {
    checkAborted(s, expectedToken);
    await sleep(POLL_MS);
    checkAborted(s, expectedToken);

    const st = await execInTab(tabId, pageInspectState, [responsesBefore]);
    if (!st) continue;

    if (st.generating) hadStopOrBusy = true;

    const elapsedSec = Math.floor((Date.now() - pollStartMs) / 1000);
    if (elapsedSec !== lastGenBroadcastSec) {
      lastGenBroadcastSec = elapsedSec;
      const hudLabel = isManualWait
        ? `Waiting for active prompt (${elapsedSec}s) · ${s.current}/${s.total}`
        : st.generating
          ? `Generating output (${elapsedSec}s) · ${s.current}/${s.total}`
          : `Checking output finality (${elapsedSec}s) · ${s.current}/${s.total}`;
      updateTabHud(tabId, "running", hudLabel);
      broadcast({
        type: "GENERATING_STATUS",
        tabId,
        elapsedSec,
        generating: !!st.generating,
        hasActionBar: !!st.hasActionBar,
        manualWait: isManualWait,
      });
    }

    if (!isManualWait) {
      const elapsedTotal = Date.now() - pollStartMs;
      if (
        !retriedSubmit &&
        elapsedTotal > 4000 &&
        elapsedTotal < 20000 &&
        !st.hasNewTurn &&
        !st.generating &&
        st.inputText.length >= Math.min(3, prompt.trim().length)
      ) {
        retriedSubmit = true;
        await execInTab(tabId, pageRetrySubmit, []);
        continue;
      }
      if (!st.hasNewTurn) {
        stableStart = 0;
        continue;
      }
    } else if ((st.userCount || 0) > (st.responseCount || 0)) {
      // Manual prompt was sent, awaiting Gemini to even create the response container
      stableStart = 0;
      continue;
    }

    const text = st.latestText || "";
    const now = Date.now();

    if (st.generating) {
      if (text && text !== lastText) lastText = text;
      stableStart = 0;
      emptyDoneStart = 0;
      continue;
    }

    if (
      isInProgressText(text, st.hasActionBar) ||
      (!st.hasActionBar && !st.composerIdle)
    ) {
      stableStart = 0;
      if (text && text !== lastText) lastText = text;
      continue;
    }

    const requiredSettle = st.hasActionBar
      ? s.settleTimeMs
      : Math.max(s.settleTimeMs, 180000);

    if (text.length > 0) {
      emptyDoneStart = 0;
      if (text === lastText) {
        if (stableStart === 0) stableStart = now - POLL_MS;
        if (now - stableStart >= requiredSettle) {
          return text;
        }
      } else {
        stableStart = 0;
        lastText = text;
      }
    } else if (isManualWait && st.composerIdle && (st.responseCount || 0) === 0) {
      return "";
    } else if (hadStopOrBusy || st.hasActionBar) {
      if (emptyDoneStart === 0) emptyDoneStart = now - POLL_MS;
      if (now - emptyDoneStart >= 6000) {
        if (lastText) return lastText;
        if (isManualWait) return "";
        throw new Error(
          "Response finished but no text was captured. The Gemini page layout may have changed.",
        );
      }
    } else {
      stableStart = 0;
    }
  }

  if (lastText) return lastText;
  if (isManualWait) return "";
  throw new Error("Response timed out (> 30 minutes).");
}

async function processPromptOnTab(s, expectedToken, prompt) {
  const tabId = s.tabId;

  const tab = await chrome.tabs.get(tabId);
  if (!tab?.url || !tab.url.startsWith("https://gemini.google.com/")) {
    throw new Error("Target tab is no longer on gemini.google.com.");
  }
  chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
  if (tab.status === "loading") {
    await waitForTabComplete(tabId);
  }
  if (s.autoFocusTab) {
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
  }
  checkAborted(s, expectedToken);

  // 1. Auto-detect if a prompt is ALREADY running in this tab (e.g. user sent one before starting)
  const preState = await execInTab(tabId, pageInspectState, [null]);
  if (isPageBusyWithExistingPrompt(preState)) {
    setTabBadge(tabId, "...", "#6366f1");
    appendTabLog(
      s,
      "info",
      "Auto-detected active Gemini prompt — waiting for it to finish before sending.",
    );
    updateTabHud(
      tabId,
      "running",
      `Waiting for active prompt · ${s.current}/${s.total}`,
    );
    broadcast({
      type: "GENERATING_STATUS",
      tabId,
      elapsedSec: 0,
      generating: true,
      hasActionBar: false,
      manualWait: true,
    });

    await waitForTurnCompletion(s, expectedToken, {
      responsesBefore: null,
      prompt: "",
      isManualWait: true,
    });
    checkAborted(s, expectedToken);

    if (s.postOutputDelaySec > 0) {
      await waitPostOutputDelay(s, expectedToken, s.postOutputDelaySec);
      checkAborted(s, expectedToken);
    }
  }

  // 2. Verify/switch model before typing
  if (s.targetModel) {
    const modelRes = await execInTab(tabId, pageEnsureModel, [s.targetModel]);
    checkAborted(s, expectedToken);
    if (!modelRes?.ok) {
      throw new Error(modelRes?.error || "Model verification failed.");
    }
    if (modelRes.changed) {
      appendTabLog(
        s,
        "info",
        `Switched Gemini model: ${modelRes.from} → ${modelRes.to}`,
      );
      broadcast({
        type: "MODEL_SWITCHED",
        tabId,
        from: modelRes.from,
        to: modelRes.to,
      });
    }
  }

  // 3. Snapshot responsesBefore, type prompt & submit
  const snap = await execInTab(tabId, pageInspectState, [null]);
  if (!snap?.hasInput) {
    throw new Error(
      "Input field not found. Make sure you are logged into gemini.google.com.",
    );
  }
  const responsesBefore = snap.responseCount || 0;

  const submitRes = await execInTab(tabId, pageTypeAndSubmit, [prompt]);
  checkAborted(s, expectedToken);
  if (!submitRes?.ok) {
    throw new Error(submitRes?.error || "Could not type or submit prompt.");
  }

  // 4. SW-driven polling loop (never throttled by background tab timers!)
  setTabBadge(tabId, "...", "#6366f1");
  updateTabHud(tabId, "running", `Sending prompt (${s.current}/${s.total})...`);
  await sleep(1500);
  checkAborted(s, expectedToken);

  return waitForTurnCompletion(s, expectedToken, {
    responsesBefore,
    prompt,
    isManualWait: false,
  });
}

// ── Self-Contained Page Functions (Injected via executeScript) ──

function pageInspectState(responsesBefore) {
  const isVisible = (el) => {
    if (!el) return false;
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") {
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

  const findAllResponses = () => {
    const primary = deepQueryAll(document, "model-response");
    if (primary.length > 0) return [...new Set(primary)];
    const fallback = deepQueryAll(
      document,
      '[data-message-author-role="model"], .model-response-text, message-content.model',
    );
    const unique = [...new Set(fallback)];
    return unique.filter(
      (el) => !unique.some((other) => other !== el && other.contains(el)),
    );
  };

  const extractAnswerText = (responseEl) => {
    if (!responseEl) return "";
    const answerEls = deepQueryAll(
      responseEl,
      "message-content .markdown, .model-response-text .markdown, message-content, .markdown, .response-text, .formatted-response",
    ).filter(
      (el) => !el.closest("model-thoughts, .model-thoughts, .thoughts-container"),
    );
    for (const el of answerEls) {
      const t = (el.innerText || "").trim();
      if (t) return t;
    }
    try {
      const clone = responseEl.cloneNode(true);
      clone
        .querySelectorAll(
          "model-thoughts, .model-thoughts, .thoughts-container, message-actions, .response-footer",
        )
        .forEach((n) => n.remove());
      return (clone.innerText || clone.textContent || "").trim();
    } catch {
      return (responseEl.innerText || "").trim();
    }
  };

  const INPUT_SELS = [
    '.ql-editor[contenteditable="true"]',
    '[contenteditable="true"][role="textbox"]',
    '[contenteditable="true"]',
    "textarea:not([readonly]):not([aria-hidden])",
  ];
  let inputEl = null;
  for (const sel of INPUT_SELS) {
    const found = deepQueryAll(document, sel).find(isVisible);
    if (found) {
      inputEl = found;
      break;
    }
  }
  const inputText = inputEl
    ? (
        inputEl.textContent?.trim() ||
        inputEl.innerText?.trim() ||
        inputEl.value?.trim() ||
        ""
      )
    : "";

  const checkIsGenerating = (responseEl) => {
    const STOP_SELS = [
      'button[aria-label="Stop response"]',
      'button[aria-label="Stop" i]',
      'button[aria-label*="Stop generating" i]',
      'button[aria-label*="Stop task" i]',
      'input-area-v2 button[aria-label*="stop" i]',
      'input-area-v2 button[aria-label*="cancel" i]',
      '.input-area button[aria-label*="stop" i]',
      '.input-area button[aria-label*="cancel" i]',
      '[data-test-id="stop-button"]',
      ".stop-button",
    ];
    for (const sel of STOP_SELS) {
      if (deepQueryAll(document, sel).some(isVisible)) return true;
    }

    // Walk up from the visible prompt input to inspect all composer buttons dynamically
    const composerRoots = new Set();
    let cur = inputEl;
    for (let i = 0; i < 4 && cur; i++) {
      if (i >= 2) composerRoots.add(cur);
      cur = cur.parentElement;
    }
    const composerBtns = new Set(
      deepQueryAll(
        document,
        "input-area-v2 button, .input-area button, .send-button, .trailing-actions-wrapper button",
      ).filter(isVisible),
    );
    for (const root of composerRoots) {
      deepQueryAll(root, "button")
        .filter(isVisible)
        .forEach((b) => composerBtns.add(b));
    }

    for (const b of composerBtns) {
      const meta = [
        b.getAttribute("aria-label"),
        b.getAttribute("title"),
        b.getAttribute("data-test-id"),
        b.className,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();

      if (/\b(stop|cancel|abort|interrupt)\b/.test(meta)) {
        return true;
      }

      const iconSig = [...b.querySelectorAll("mat-icon, .mat-icon, .google-symbols")]
        .map((i) =>
          [
            i.textContent,
            i.getAttribute("fonticon"),
            i.getAttribute("data-mat-icon-name"),
          ]
            .filter(Boolean)
            .join(" ")
            .trim()
            .toLowerCase(),
        )
        .join(" ");
      if (
        /\b(stop|stop_circle|pause|square)\b/.test(iconSig) ||
        (b.matches(".send-button, [data-test-id='send-button'], button[class*='send' i]") &&
          b.querySelector("svg rect, svg path"))
      ) {
        if (!/\b(send|arrow_upward)\b/.test(iconSig)) return true;
      }

      // If input box is empty and a rightmost icon-only button is enabled (not mic/add/tools/model),
      // it is the active Stop square button.
      if (
        inputText === "" &&
        !b.disabled &&
        b.getAttribute("aria-disabled") !== "true" &&
        (b.textContent || "").trim() === "" &&
        b.querySelector("svg, .stop-icon, div") &&
        !/\b(mic|voice|record|dictate|speech|audio|upload|add|plus|file|image|photo|tools|model|mode|neon|fast|pro|thinking|optimize|expand|collapse|chevron|menu|scroll|jump|bottom|top|down|up|send|arrow)\b/i.test(
          meta,
        )
      ) {
        if (inputEl) {
          const r = b.getBoundingClientRect();
          const ir = inputEl.getBoundingClientRect();
          const sameBand = r.top >= ir.top - 25 && r.bottom <= ir.bottom + 70;
          if (sameBand && r.left >= ir.right - 60) {
            return true;
          }
        }
      }
    }

    if (responseEl) {
      const busy = deepQueryAll(
        responseEl,
        '[aria-busy="true"], mat-progress-bar, mat-spinner, .mat-mdc-progress-spinner',
      ).some((el) => isVisible(el) && !el.closest("model-thoughts, .model-thoughts"));
      if (busy) return true;
    }
    return false;
  };

  const findAllUserQueries = () => {
    const primary = deepQueryAll(document, "user-query");
    if (primary.length > 0) return [...new Set(primary)];
    const fallback = deepQueryAll(document, '[data-message-author-role="user"]');
    const unique = [...new Set(fallback)];
    return unique.filter(
      (el) => !unique.some((other) => other !== el && other.contains(el)),
    );
  };

  const userCount = findAllUserQueries().length;
  const allResponses = findAllResponses();
  const responseCount = allResponses.length;
  const hasNewTurn =
    responsesBefore !== null &&
    responsesBefore !== undefined &&
    responseCount > responsesBefore;
  const targetResp = hasNewTurn
    ? allResponses[responsesBefore]
    : responseCount > 0
      ? allResponses[responseCount - 1]
      : null;

  const generating = checkIsGenerating(targetResp);
  const composerIdle =
    !generating &&
    deepQueryAll(
      document,
      'input-area-v2 button, .input-area button, .trailing-actions-wrapper button, button[aria-label*="microphone" i], button[aria-label*="Send message" i], button[data-test-id="send-button"]',
    ).some((b) => {
      if (!isVisible(b)) return false;
      const m = [
        b.getAttribute("aria-label"),
        b.getAttribute("data-test-id"),
        b.className,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return (
        /\b(mic|microphone|voice|dictate)\b/.test(m) ||
        (/\b(send)\b/.test(m) &&
          (b.disabled || b.getAttribute("aria-disabled") === "true"))
      );
    });
  const latestText = targetResp ? extractAnswerText(targetResp) : "";
  const hasActionBar = targetResp
    ? deepQueryAll(
        targetResp,
        'message-actions, [data-test-id*="action" i], button[aria-label*="Copy" i], button[aria-label*="Good response" i], button[aria-label*="Bad response" i]',
      ).some(isVisible)
    : false;

  return {
    hasInput: !!inputEl,
    inputText,
    userCount,
    responseCount,
    hasNewTurn,
    generating,
    composerIdle,
    latestText,
    hasActionBar,
  };
}

async function pageEnsureModel(wantedModel) {
  if (!wantedModel) return { ok: true, changed: false };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const isVisible = (el) => {
    if (!el) return false;
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") {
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
  const cleanElText = (el) => {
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
  const extractItemLines = (el) => {
    const lines = (el.innerText || cleanElText(el))
      .split(/\r?\n/)
      .map((l) => stripIcons(l))
      .filter((l) => l.length > 0 && l.length < 80);
    if (lines.length) return [...new Set(lines)];
    const t = cleanElText(el);
    return t ? [t] : [];
  };
  const isItemChecked = (el) => {
    if (
      el.getAttribute("aria-checked") === "true" ||
      el.getAttribute("aria-selected") === "true" ||
      el.classList.contains("selected") ||
      el.classList.contains("active")
    ) {
      return true;
    }
    if (
      el.querySelector(
        'mat-icon[data-mat-icon-name="check"], [fonticon="check"], .check-icon',
      )
    ) {
      return true;
    }
    return /\b(check|done)\b/i.test(el.textContent || "");
  };
  const norm = (s) =>
    stripIcons(s)
      .toLowerCase()
      .replace(/^gemini\s+/i, "")
      .trim();
  const getSegments = (s) => {
    const parts = [s];
    const paren = s.match(/^(.+?)\s*\((.+?)\)\s*$/);
    if (paren) parts.push(paren[1], paren[2]);
    return [...new Set(parts.map((p) => p.trim()).filter(Boolean))];
  };
  const wordMatch = (candidate, target) => {
    const c = norm(candidate);
    const t = norm(target);
    if (!c || !t) return false;
    if (c === t) return true;
    const esc = t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^a-z0-9])${esc}(?:$|[^a-z0-9])`, "i").test(c);
  };
  const matches = (candidate, target) =>
    getSegments(target).some((seg) => wordMatch(candidate, seg));
  const buttonMatchesTarget = (btnLabel, target) => {
    if (matches(btnLabel, target)) return true;
    const b = norm(btnLabel);
    if (!b || b.length < 2) return false;
    return getSegments(target).some((seg) => {
      const s = norm(seg);
      return s === b || s.replace(/^\d+(?:\.\d+)?\s+/, "") === b;
    });
  };

  const MODEL_BTN_SELS = [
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
  ];
  const findModelBtn = () => {
    for (const sel of MODEL_BTN_SELS) {
      const all = deepQueryAll(document, sel).filter(isVisible);
      if (all.length) return all[0];
    }
    const composerBtns = deepQueryAll(
      document,
      'input-area-v2 button[aria-haspopup], rich-textarea ~ * button[aria-haspopup], .input-area button[aria-haspopup], .input-buttons-wrapper-bottom button[aria-haspopup], .trailing-actions-wrapper button[aria-haspopup]',
    ).filter((el) => {
      if (!isVisible(el)) return false;
      const t = cleanElText(el);
      return t.length >= 2 && t.length <= 30;
    });
    return composerBtns[0] || null;
  };

  const MENU_ITEM_SELS = [
    '[role="menuitem"]',
    '[role="menuitemradio"]',
    '[role="menuitemcheckbox"]',
    '[role="option"]',
    "button.mat-mdc-menu-item",
    ".bard-mode-list-button",
  ];
  const FALLBACK_MENU_SELS = [
    ".cdk-overlay-container button",
    ".cdk-overlay-pane button",
    ".cdk-overlay-pane [role]",
    '[role="menu"] button',
    '[role="listbox"] button',
    ":popover-open button",
  ];
  const getVisibleMenuItems = () => {
    const p = deepQueryAll(document, MENU_ITEM_SELS.join(",")).filter(
      (el) => isVisible(el) && cleanElText(el).length > 0,
    );
    if (p.length) return [...new Set(p)];
    return deepQueryAll(document, FALLBACK_MENU_SELS.join(",")).filter((el) => {
      if (!isVisible(el)) return false;
      const t = cleanElText(el);
      return t.length > 0 && t.length < 160;
    });
  };
  const closeMenu = (btn) => {
    const backdrop = document.querySelector(".cdk-overlay-backdrop");
    if (backdrop) {
      backdrop.click();
      return;
    }
    (document.activeElement || document).dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }),
    );
    if (getVisibleMenuItems().length && btn) btn.click();
  };

  const btn = findModelBtn();
  if (!btn) {
    return {
      ok: false,
      error: `Model selector button not found while verifying model "${wantedModel}".`,
    };
  }
  const currentLabel = cleanElText(btn);
  if (buttonMatchesTarget(currentLabel, wantedModel)) {
    return { ok: true, changed: false, current: currentLabel };
  }

  if (!getVisibleMenuItems().length) btn.click();
  let menuItems = [];
  const start = Date.now();
  while (Date.now() - start < 3000) {
    menuItems = getVisibleMenuItems();
    if (menuItems.length) break;
    await sleep(120);
  }
  if (!menuItems.length) {
    closeMenu(btn);
    return {
      ok: false,
      error: `Opened model menu but found no options for "${wantedModel}".`,
    };
  }

  const entries = menuItems.map((el) => {
    const lines = extractItemLines(el);
    return {
      el,
      lines,
      primary: lines[0] || cleanElText(el),
      full: lines.join(" "),
      checked: isItemChecked(el),
    };
  });

  const chosen =
    entries.find((x) =>
      x.lines.some((l) => getSegments(wantedModel).some((s) => norm(l) === norm(s))),
    ) ||
    entries.find((x) => matches(x.primary, wantedModel)) ||
    entries.find((x) => matches(x.full, wantedModel));

  if (!chosen) {
    closeMenu(btn);
    const avail = entries.map((x) => x.lines.join(" / ")).filter(Boolean).join(", ");
    return {
      ok: false,
      error: `Model "${wantedModel}" not found in menu (available: ${avail || "none"}).`,
    };
  }
  if (chosen.checked) {
    closeMenu(btn);
    return { ok: true, changed: false, current: currentLabel };
  }

  chosen.el.click();
  const verifyStart = Date.now();
  let updatedLabel = "";
  while (Date.now() - verifyStart < 3500) {
    await sleep(200);
    const freshBtn = findModelBtn() || btn;
    updatedLabel = cleanElText(freshBtn);
    if (
      buttonMatchesTarget(updatedLabel, wantedModel) ||
      chosen.lines.some((l) => buttonMatchesTarget(updatedLabel, l))
    ) {
      return { ok: true, changed: true, from: currentLabel || "unknown", to: updatedLabel };
    }
  }
  return {
    ok: false,
    error: `Clicked "${chosen.lines.join(" / ")}" to switch to "${wantedModel}", but Gemini still reports "${updatedLabel || currentLabel}".`,
  };
}

async function pageTypeAndSubmit(prompt) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const isVisible = (el) => {
    if (!el) return false;
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") {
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

  const INPUT_SELS = [
    '.ql-editor[contenteditable="true"]',
    '[contenteditable="true"][role="textbox"]',
    '[contenteditable="true"]',
    "textarea:not([readonly]):not([aria-hidden])",
  ];
  let inputEl = null;
  for (const sel of INPUT_SELS) {
    inputEl = deepQueryAll(document, sel).find(isVisible) || null;
    if (inputEl) break;
  }
  if (!inputEl) {
    return { ok: false, error: "Gemini input field not found." };
  }

  inputEl.focus();
  await sleep(120);
  try {
    document.execCommand("selectAll", false, null);
    document.execCommand("delete", false, null);
  } catch {}
  await sleep(60);

  let typed = false;
  try {
    document.execCommand("insertText", false, prompt);
    await sleep(120);
    const val = inputEl.textContent?.trim() || inputEl.innerText?.trim() || "";
    if (val.length >= Math.min(5, prompt.length)) typed = true;
  } catch {}

  if (!typed) {
    try {
      const dt = new DataTransfer();
      dt.setData("text/plain", prompt);
      inputEl.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        }),
      );
      await sleep(150);
      if ((inputEl.textContent?.trim() || "").length >= Math.min(5, prompt.length)) {
        typed = true;
      }
    } catch {}
  }

  if (!typed) {
    if (inputEl.isContentEditable) {
      const safe = prompt
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/\n/g, "<br>");
      inputEl.innerHTML = `<p>${safe}</p>`;
    } else {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )?.set;
      setter?.call(inputEl, prompt);
    }
    inputEl.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        data: prompt,
        inputType: "insertText",
      }),
    );
  }

  await sleep(250);
  const finalVal =
    inputEl.textContent?.trim() ||
    inputEl.innerText?.trim() ||
    inputEl.value?.trim() ||
    "";
  if (finalVal.length < Math.min(3, prompt.length)) {
    return { ok: false, error: "Could not type into Gemini input." };
  }

  const SEND_SELS = [
    'button[aria-label="Send message"]',
    'button[data-test-id="send-button"]',
    'button.send-button',
    'input-area-v2 button[aria-label*="Send" i]',
    '.input-area button[aria-label*="Send" i]',
    'button[jsname*="V67aGc"]',
  ];
  const sendBtn = deepQueryAll(document, SEND_SELS.join(",")).find(
    (b) =>
      isVisible(b) &&
      !b.disabled &&
      b.getAttribute("aria-disabled") !== "true",
  );

  if (sendBtn) {
    sendBtn.click();
  } else {
    for (const evt of ["keydown", "keyup"]) {
      inputEl.dispatchEvent(
        new KeyboardEvent(evt, {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
    }
  }
  return { ok: true };
}

function pageRetrySubmit() {
  const isVisible = (el) => {
    if (!el) return false;
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") {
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

  const SEND_SELS = [
    'button[aria-label="Send message"]',
    'button[data-test-id="send-button"]',
    'button.send-button',
    'input-area-v2 button[aria-label*="Send" i]',
    '.input-area button[aria-label*="Send" i]',
  ];
  const sendBtn = deepQueryAll(document, SEND_SELS.join(",")).find(
    (b) =>
      isVisible(b) &&
      !b.disabled &&
      b.getAttribute("aria-disabled") !== "true",
  );
  if (sendBtn) {
    sendBtn.click();
    return true;
  }
  const inputEl = deepQueryAll(
    document,
    '.ql-editor[contenteditable="true"], [contenteditable="true"][role="textbox"], [contenteditable="true"]',
  ).find(isVisible);
  if (inputEl) {
    inputEl.focus();
    for (const evt of ["keydown", "keyup"]) {
      inputEl.dispatchEvent(
        new KeyboardEvent(evt, {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
    }
    return true;
  }
  return false;
}

// ── On-Page Non-Intrusive Countdown HUD ───────────────────
function pageUpdateHud(mode, text) {
  let hud = document.getElementById("gmq-status-hud");
  if (!hud) {
    hud = document.createElement("div");
    hud.id = "gmq-status-hud";
    hud.style.cssText = [
      "position:fixed",
      "top:10px",
      "left:50%",
      "transform:translateX(-50%)",
      "z-index:2147483647",
      "pointer-events:none",
      "padding:6px 14px",
      "border-radius:999px",
      "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif",
      "font-size:12px",
      "font-weight:600",
      "box-shadow:0 4px 14px rgba(0,0,0,0.35)",
      "backdrop-filter:blur(6px)",
      "border:1px solid rgba(255,255,255,0.16)",
      "transition:background 0.2s,color 0.2s",
    ].join(";");
    document.body.appendChild(hud);
  }
  if (mode === "waiting") {
    hud.style.background = "rgba(2, 132, 199, 0.9)";
    hud.style.color = "#f0f9ff";
  } else if (mode === "paused") {
    hud.style.background = "rgba(217, 119, 6, 0.9)";
    hud.style.color = "#fffbeb";
  } else {
    hud.style.background = "rgba(30, 41, 59, 0.9)";
    hud.style.color = "#e2e8f0";
  }
  hud.textContent = text;
}

function pageClearHud() {
  document.getElementById("gmq-status-hud")?.remove();
}

// ── Helpers ────────────────────────────────────────────────
function broadcast(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {});
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
