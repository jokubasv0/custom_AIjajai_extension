// Service worker: owns scan lifecycle, storage writes and model calls.
import {
  saveScan,
  getScan,
  saveItems,
  countItems,
  countPending,
  getPending,
  listScans,
  getItems,
  applyVerdicts,
  markItemsStatus,
} from "./db.js";
import { DEFAULT_SETTINGS, ask, parseJsonReply, testConnection } from "./opencode.js";
import { buildExtractPrompt, buildClassifyPrompt } from "./prompts.js";

const ALARM = "gs-drain";
const DRAIN_EVERY_MS = 5000;

let drainTimer = null;

// Classify on a short clock instead of waiting for a batch to fill up. The
// alarm below is the fallback when the service worker gets suspended.
// The group is full of identical copy-paste posts from different accounts.
// Keep the first one so the result list is not swamped by the same text.
const textSeen = new Map();

function normText(t) {
  return (
    (t || "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .replace(/\s*(?:see more|see translation|daugiau|žr\. daugiau)\s*$/i, "")
      .trim()
      .slice(0, 300) || ""
  );
}

// Sends the live page report to a local collector, when one is running. Purely
// a debugging aid: it never blocks the scan and failures are ignored.
const REPORT_URL = "http://127.0.0.1:8787/report";

let lastReport = "";

function report(scan, extra = {}) {
  try {
    const body = JSON.stringify({
      at: Date.now(),
      version: chrome.runtime.getManifest().version,
      kind: "snapshot",
      scan: {
        id: scan?.id,
        status: scan?.status,
        seen: scan?.seen,
        classified: scan?.classified,
        error: scan?.error,
        stopReason: scan?.stopReason,
        query: scan?.query,
        criteria: scan?.criteria,
        createdAt: scan?.createdAt,
        endedAt: scan?.endedAt,
        groupName: scan?.groupName,
      },
      ...extra,
    });
    // The panel polls once a second; most polls change nothing.
    if (body === lastReport) return;
    lastReport = body;
    fetch(REPORT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    }).catch(() => {});
  } catch {
    /* ignore */
  }
}

// One line per meaningful moment. Snapshots say what the state is, events say
// what just happened, which is what makes a stuck run readable after the fact.
function reportEvent(event, data = {}) {
  try {
    fetch(REPORT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        at: Date.now(),
        version: chrome.runtime.getManifest().version,
        kind: "event",
        event,
        ...data,
      }),
    }).catch(() => {});
  } catch {
    /* ignore */
  }
}

async function snapshot(scanId, diag = null) {
  const scan = await getScan(scanId);
  if (!scan) return;
  const items = await getItems(scan.id);
  const errored = items.filter((i) => i.status === "error");
  report(scan, {
    diag: diag || scan.diag || null,
    pending: await countPending(scan.id),
    errors: [...new Set(errored.map((i) => i.error || "unknown"))],
    errorCount: errored.length,
    verdicts: items
      .filter((i) => i.status === "done" && i.verdict)
      .map((i) => ({
        id: i.postId,
        fits: i.verdict.fits,
        price: i.verdict.price,
        rooms: i.verdict.rooms,
        reason: i.verdict.reason,
        head: (i.text || "").replace(/\s+/g, " ").slice(0, 90),
      })),
  });
}

async function knownTexts(scanId) {
  if (!textSeen.has(scanId)) {
    const items = await getItems(scanId);
    textSeen.set(scanId, new Set(items.map((i) => normText(i.text))));
  }
  return textSeen.get(scanId);
}

function scheduleDrain(ms = DRAIN_EVERY_MS) {
  if (drainTimer) return;
  drainTimer = setTimeout(() => {
    drainTimer = null;
    drain().catch(() => {});
  }, ms);
}

async function getSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  const merged = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  // An empty saved password would override the default and break every call.
  if (!merged.password) merged.password = DEFAULT_SETTINGS.password;
  return merged;
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  chrome.alarms.create(ALARM, { periodInMinutes: 0.5 }).catch(() => {});
});

chrome.runtime.onStartup?.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== ALARM) return;
  drain().catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const type = msg?.type;

  if (type === "gs-start-scan") {
    startScan(msg).then(sendResponse).catch((e) =>
      sendResponse({ ok: false, error: String(e?.message || e) })
    );
    return true;
  }

  if (type === "gs-stop-scan") {
    stopScan(msg).then(sendResponse).catch((e) =>
      sendResponse({ ok: false, error: String(e?.message || e) })
    );
    return true;
  }

  if (type === "gs-ingest") {
    ingest(msg, sender).then(sendResponse).catch((e) =>
      sendResponse({ ok: false, error: String(e?.message || e) })
    );
    return true;
  }

  if (type === "gs-progress") {
    onProgress(msg).then(sendResponse).catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (type === "gs-scan-done") {
    onScanDone(msg).then(sendResponse).catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (type === "gs-scan-error") {
    onScanError(msg).then(sendResponse).catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (type === "gs-test-server") {
    testConnection(msg.settings || {})
      .then((info) => sendResponse({ ok: true, info }))
      .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
    return true;
  }

  if (type === "gs-drain-now") {
    drain().then(() => sendResponse({ ok: true }));
    return true;
  }

  return false;
});

// ---------- scan lifecycle ----------

async function startScan({ tabId, url, query }) {
  if (!query || !query.trim()) throw new Error("Query is empty");
  if (!url || !/facebook\.com\/groups\//.test(url)) throw new Error("Open a Facebook group page");

  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const scan = {
    id: "scan_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    tabId,
    groupUrl: url.split("?")[0],
    groupName: (tab?.title || url).replace(/\s*\|\s*Facebook\s*$/, "").trim(),
    query: query.trim(),
    criteria: null,
    status: "running",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    seen: 0,
    classified: 0,
    matched: 0,
    error: null,
    stopReason: null,
  };
  await saveScan(scan);
  reportEvent("scan-start", {
    scan: { id: scan.id, query: scan.query, groupUrl: scan.groupUrl, groupName: scan.groupName },
  });

  await ensureContentScript(tabId);

  const res = await chrome.tabs.sendMessage(tabId, {
    type: "gs-start",
    scanId: scan.id,
    query: scan.query,
  });
  if (!res?.ok) throw new Error("Content script did not respond");

  // Criteria extraction is best-effort; scanning does not wait for it.
  extractCriteria(scan).catch(() => {});
  chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });

  return { ok: true, scan };
}

async function ensureContentScript(tabId) {
  try {
    const pong = await chrome.tabs.sendMessage(tabId, { type: "gs-ping" });
    if (pong?.ok) return;
  } catch {
    /* not injected yet */
  }
  await chrome.scripting.executeScript({ target: { tabId }, files: ["src/content.js"] });
  await chrome.tabs.sendMessage(tabId, { type: "gs-ping" });
}

async function stopScan({ scanId, tabId }) {
  const scan = await getScan(scanId);
  if (!scan) throw new Error("Scan not found");
  await chrome.tabs.sendMessage(tabId, { type: "gs-stop" }).catch(() => {});
  await saveScan({ ...scan, status: "stopped", stopReason: "stopped", endedAt: Date.now() });
  reportEvent("scan-stop", { scan: { id: scan.id }, pending: await countPending(scan.id) });
  // Stopping only stops reading the page; the posts already read still deserve
  // a verdict. Kick the queue immediately instead of waiting for the alarm.
  await drain();
  if (await countPending(scanId)) scheduleDrain(1000);
  return { ok: true };
}

async function ingest(msg, sender) {
  const scan = await getScan(msg.scanId);
  if (!scan) return { ok: false, error: "unknown scan" };
  if (scan.status !== "running") return { ok: true };

  const known = await knownTexts(msg.scanId);
  const kept = [];
  for (const p of msg.posts || []) {
    const norm = normText(p.text);
    if (!norm || known.has(norm)) continue;
    known.add(norm);
    kept.push(p);
  }

  const items = kept.map((p) => ({
    key: `${msg.scanId}:${p.postId}`,
    scanId: msg.scanId,
    postId: p.postId,
    author: p.author || null,
    timeText: p.timeText || null,
    text: p.text || "",
    comments: p.comments || [],
    images: p.images || [],
    permalink: p.permalink || null,
    savedAt: Date.now(),
    status: "pending",
    attempts: 0,
    verdict: null,
  }));

  const added = await saveItems(items);
  const seen = await countItems(msg.scanId);
  await saveScan({
    ...scan,
    seen,
    updatedAt: Date.now(),
    diag: {
      ...(scan.diag || {}),
      ingest: {
        batches: (scan.diag?.ingest?.batches || 0) + 1,
        received: (scan.diag?.ingest?.received || 0) + (msg.posts || []).length,
        duplicates: (scan.diag?.ingest?.duplicates || 0) + ((msg.posts || []).length - kept.length),
        kept: (scan.diag?.ingest?.kept || 0) + kept.length,
        saved: seen,
        seen,
      },
    },
  });

  scheduleDrain();
  return { ok: true, seen };
}

async function onProgress(msg) {
  const scan = await getScan(msg.scanId);
  if (!scan) return { ok: false };
  await saveScan({
    ...scan,
    seen: Math.max(scan.seen || 0, msg.seen || 0),
    diag: { ...(scan.diag || {}), ...(msg.diag || {}) },
    updatedAt: Date.now(),
  });
  const items = await getItems(scan.id);
  const pending = await countPending(scan.id);
  report(scan, {
    pending,
    diag: msg.diag || null,
    verdicts: items
      .filter((i) => i.status === "done" && i.verdict)
      .map((i) => ({
        id: i.postId,
        fits: i.verdict.fits,
        price: i.verdict.price,
        rooms: i.verdict.rooms,
        reason: i.verdict.reason,
        head: (i.text || "").replace(/\s+/g, " ").slice(0, 90),
      })),
  });
  return { ok: true };
}

async function onScanDone(msg) {
  const scan = await getScan(msg.scanId);
  if (!scan) return { ok: false };
  await saveScan({
    ...scan,
    status: scan.status === "stopped" ? "stopped" : "done",
    stopReason: msg.reason || "done",
    seen: Math.max(scan.seen || 0, msg.seen || 0),
    endedAt: Date.now(),
    updatedAt: Date.now(),
  });
  await drain();
  return { ok: true };
}

async function onScanError(msg) {
  const scan = await getScan(msg.scanId);
  if (!scan) return { ok: false };
  const error = msg.error || "unknown error";
  await saveScan({
    ...scan,
    status: "error",
    error,
    endedAt: Date.now(),
    updatedAt: Date.now(),
  });
  reportEvent("scan-error", { scan: { id: scan.id }, message: error });
  return { ok: true };
}

// ---------- classification ----------

let draining = false;

// The model server takes a few requests at once, so three batches in flight
// finish in roughly the time of one.
const CONCURRENCY = 3;

// One batch, with the halves retry kept for long or truncated replies.
async function runSlice(scanId, slice, settings) {
  try {
    await classifyBatch(scanId, slice, settings);
    return null;
  } catch (e) {
    const err = String(e?.message || e);
    if (slice.length > 6) {
      const mid = Math.ceil(slice.length / 2);
      const first = await runSlice(scanId, slice.slice(0, mid), settings);
      const second = await runSlice(scanId, slice.slice(mid), settings);
      return first || second;
    }
    await markItemsStatus(slice.map((i) => i.key), "pending", err);
    return err;
  }
}

async function drain() {
  if (draining) return;
  draining = true;
  try {
    const settings = await getSettings();
    const batchSize = Number(settings.batch || 20);

    // Serve the run the user is watching, not whichever scan happens to be
    // oldest. A previous run that was stopped leaves its rows pending, and they
    // used to take every slot forever.
    const scans = await listScans();
    const active =
      scans.find((s) => s.status === "running") ||
      [...scans].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
    const target = active?.id || null;

    for (let round = 0; round < 6; round++) {
      const batch = target ? await getPending(batchSize * CONCURRENCY, target) : [];
      if (!batch.length) break;

      const scanId = batch[0].scanId;
      const slices = [];
      for (let i = 0; i < batch.length; i += batchSize) {
        const slice = batch.slice(i, i + batchSize).filter((i2) => i2.scanId === scanId);
        if (slice.length) slices.push(slice);
      }

      const outcomes = await Promise.all(slices.map((slice) => runSlice(scanId, slice, settings)));
      const failed = outcomes.filter(Boolean);
      if (failed.length) {
        const scan = await getScan(scanId);
        if (scan) await saveScan({ ...scan, error: failed[0], updatedAt: Date.now() });
        reportEvent("batch-error", {
          scan: { id: scanId },
          message: failed[0],
          size: batch.length,
        });
        if (failed.length === slices.length) break;
      }
      if (target) await snapshot(target).catch(() => {});
    }
    if (await countPending(target)) scheduleDrain();
  } finally {
    draining = false;
  }
}

async function classifyBatch(scanId, items, settings) {
  const scan = await getScan(scanId);
  if (!scan) return;

  const prompt = buildClassifyPrompt({
    query: scan.query,
    criteria: scan.criteria,
    posts: items,
    groupName: scan.groupName,
  });

  const { text } = await ask(settings, prompt, `gs-${scanId}`);
  const parsed = parseJsonReply(text);
  const raw = Array.isArray(parsed?.results) ? parsed.results : [];

  if (!raw.length) throw new Error("model returned no results");

  // Results come back as {n, f, p, r, d, s, w}. Match on n first, then on the
  // old id, then on the position, so a mangled reply cannot drop a post.
  const byId = new Map(items.map((i) => [String(i.postId), i]));
  const used = new Set();
  const aligned = [];
  raw.forEach((r, idx) => {
    const n = Number(r?.n);
    let item = Number.isFinite(n) && n > 0 ? items[n - 1] : null;
    if (!item) item = byId.get(String(r?.id));
    if (!item || used.has(item.key)) item = items[idx];
    if (!item || used.has(item.key)) return;
    used.add(item.key);
    aligned.push({
      id: item.postId,
      fits: r.f,
      price: r.p ?? r.price,
      per: r.per ?? r.period ?? null,
      place: r.d ?? r.district ?? null,
      details: r.x && typeof r.x === "object" ? r.x : {},
      summary: r.s ?? r.summary ?? "",
      reason: r.w ?? r.reason ?? "",
      confidence: r.confidence ?? null,
    });
  });
  if (!aligned.length) throw new Error("model results matched no post");

  await applyVerdicts(scanId, aligned);

  const missing = items.filter((i) => !used.has(i.key));
  if (missing.length) {
    await markItemsStatus(missing.map((i) => i.key), "pending", "model omitted this post");
  }

  const fresh = await getScan(scanId);
  if (fresh) {
    const drain = fresh.diag?.drain || {};
    await saveScan({
      ...fresh,
      classified: (fresh.classified || 0) + aligned.length,
      error: null,
      updatedAt: Date.now(),
      // A heartbeat, so a stalled queue is visible instead of guessed at.
      diag: {
        ...(fresh.diag || {}),
        drain: { batches: (drain.batches || 0) + 1, lastAt: Date.now(), size: aligned.length },
      },
    });
  }
}

async function extractCriteria(scan) {
  const settings = await getSettings();
  const { text } = await ask(
    settings,
    buildExtractPrompt({ query: scan.query, groupName: scan.groupName }),
    "gs-criteria",
  );
  const criteria = parseJsonReply(text);
  const fresh = await getScan(scan.id);
  if (fresh) await saveScan({ ...fresh, criteria, updatedAt: Date.now() });
}
