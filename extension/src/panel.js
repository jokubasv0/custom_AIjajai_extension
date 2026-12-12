import { listScans, getItems, getAllItems } from "./db.js";

const $ = (id) => document.getElementById(id);
const queryEl = $("query");
const scanBtn = $("scan");
const stopBtn = $("stop");
const statusEl = $("status");
const chipsEl = $("chips");
const scansEl = $("scans");
const resultsEl = $("results");
const countEl = $("count");
const showAllEl = $("showAll");
const diagTextEl = $("diagText");

let selectedScanId = null;
let draftTimer = null;
let lastSignature = "";
let rendering = false;

// ---------- setup ----------

(async () => {
  const { draftQuery } = await chrome.storage.local.get("draftQuery");
  if (draftQuery) queryEl.value = draftQuery;
  $("settings").addEventListener("click", () => chrome.runtime.openOptionsPage());
  $("dashboard").addEventListener("click", openDashboard);
  scanBtn.addEventListener("click", startScan);
  stopBtn.addEventListener("click", stopScan);
  showAllEl.addEventListener("change", () => {
    lastSignature = "";
    render();
  });
  queryEl.addEventListener("input", () => {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => {
      chrome.storage.local.set({ draftQuery: queryEl.value });
    }, 400);
  });
  $("diagGrab").addEventListener("click", grabPage);
  $("diagCopy").addEventListener("click", copyDiag);
  $("diagItems").addEventListener("click", copyItems);
  chrome.tabs.onActivated.addListener(() => {
    lastSignature = "";
    render();
  });
  setInterval(render, 1000);
  render();
})();

function openDashboard() {
  chrome.tabs.create({ url: chrome.runtime.getURL("src/dashboard.html") });
}

// ---------- actions ----------

async function startScan() {
  const query = queryEl.value.trim();
  if (!query) {
    setStatus("Describe what you are looking for first.", "error");
    return;
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url?.includes("facebook.com/groups/")) {
    setStatus("Open a Facebook group page, then press Scan.", "error");
    return;
  }

  setStatus("Starting...");
  scanBtn.disabled = true;
  const res = await chrome.runtime.sendMessage({
    type: "gs-start-scan",
    tabId: tab.id,
    url: tab.url,
    query,
  });
  scanBtn.disabled = false;

  if (!res?.ok) {
    setStatus(res?.error || "Could not start the scan", "error");
    return;
  }
  selectedScanId = res.scan.id;
  setStatus("Scanning...");
  lastSignature = "";
  render();
}

async function stopScan() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const scans = await listScans();
  const running = scans.find((s) => s.status === "running" && s.tabId === tab?.id);
  if (!running) return;
  await chrome.runtime.sendMessage({ type: "gs-stop-scan", scanId: running.id, tabId: running.tabId });
  lastSignature = "";
  render();
}

function setStatus(text, kind = "") {
  statusEl.textContent = text;
  statusEl.className = "status " + kind;
}

// ---------- render ----------

async function render() {
  if (rendering) return;
  rendering = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const scans = await listScans();

    const running = scans.find((s) => s.status === "running" && s.tabId === tab?.id);
    const latestForTab = scans.find((s) => s.tabId === tab?.id);

    if (!selectedScanId && latestForTab) selectedScanId = latestForTab.id;
    if (selectedScanId && !scans.some((s) => s.id === selectedScanId)) selectedScanId = null;

    const active = running || latestForTab || null;
    const selected = selectedScanId ? scans.find((s) => s.id === selectedScanId) : null;

    scanBtn.disabled = !!running;
    stopBtn.disabled = !running;

    const counts = (s) => `${s.seen || 0} posts · ${s.classified || 0} checked`;

    if (running) {
      setStatus(`Scanning... ${counts(running)}`);
    } else if (active) {
      const map = { done: "Finished", stopped: "Stopped", error: "Error" };
      const base = `${map[active.status] || active.status} · ${counts(active)}`;
      if (active.error) {
        statusEl.title = active.error;
        setStatus(`${base} · ${active.error}`, "error");
      } else {
        statusEl.title = "";
        setStatus(base, active.status === "error" ? "error" : "");
      }
    } else if (tab?.url?.includes("facebook.com/groups/")) {
      setStatus("Ready. Press Scan this group.");
    } else {
      setStatus("Open a Facebook group.");
    }

    renderChips(selected || active);
    renderDiag(selected || active);
    renderScanTabs(scans, selectedScanId);

    const items = selectedScanId ? await getItems(selectedScanId) : await getAllItems();
    renderResults(items, selectedScanId);
  } finally {
    rendering = false;
  }
}

function renderDiag(scan) {
  if (!scan) {
    diagTextEl.textContent = "No scan selected. Press Read page to inspect the tab.";
    return;
  }
  const d = scan.diag || {};
  const ing = d.ingest || {};
  const lines = [
    `status    ${scan.status}  (seen ${scan.seen || 0}, checked ${scan.classified || 0})`,
    `page      articles ${d.articles || 0}  posts ${d.posts || 0}  comments ${d.comments || 0}  wrappers ${d.containers || 0}  short ${d.short || 0}  sponsored ${d.sponsored || 0}`,
    `sent      ${d.sent || 0}  expanded ${d.expanded || 0}  blocked ${d.blocked || 0}  opened-a-comment ${d.badPress || 0}  folded ${d.truncated ?? "-"}`,
    `comments  read ${d.foundComments ?? 0}`,
    `scroll    ${d.scrollY ?? "-"} of ${d.height ?? "-"} px`,
    `ingest    received ${ing.received ?? "-"}  duplicates ${ing.duplicates ?? "-"}  kept ${ing.kept ?? "-"}  new rows ${ing.saved ?? "-"}`,
  ];
  if (d.sentSample?.length) {
    lines.push("last posts sent to the model:");
    for (const p of d.sentSample) lines.push(`  [${p.len}] ${p.text}`);
  }
  if (d.expandLog?.length) {
    lines.push("expand clicks (before -> after):");
    for (const e of d.expandLog) {
      lines.push(`  "${e.label}" ${e.before} -> ${e.after} (+${e.gain})${e.how ? `  via ${e.how}` : ""}`);
      if (e.inserted) lines.push(`    added: ${e.inserted}`);
      if (e.openedComment) lines.push("    ^ that is a comment, not the post");
    }
  }
  if (d.stuck?.length) {
    lines.push("still stuck (could not press):");
    for (const e of d.stuck) {
      lines.push(`  len ${e.len}  ${e.rect}  visible ${e.visible ? 1 : 0}  ${e.how}`);
      lines.push(`    ${e.html}`);
    }
  }
  if (d.articles && !d.posts) {
    lines.push(
      d.short === d.articles
        ? "hint: every article had no text. Close any open post (Escape) and restart the scan."
        : "hint: no article passed the post test. Press Read page and paste the report.",
    );
  }
  if (d.sample?.length) {
    lines.push("first articles:");
    for (const r of d.sample) {
      lines.push(
        `  nested=${r.nested ? 1 : 0} kids=${r.kids} action=${r.action ? 1 : 0} live=${r.len} dom=${r.dom ?? "-"}  ${r.head}`,
      );
    }
  }
  diagTextEl.textContent = lines.join("\n");
}

async function grabPage() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => (window.__aijajaiDiag ? window.__aijajaiDiag() : null),
    });
    diagTextEl.textContent = res?.result
      ? JSON.stringify(res.result, null, 1)
      : "No AIjajai content script on this tab. Reload the Facebook tab.";
  } catch (e) {
    diagTextEl.textContent = String(e?.message || e);
  }
}

// Every post the scan captured, with the model's verdict, in one compact
// block. This is the report that answers "did we even read the post?".
async function copyItems() {
  if (!selectedScanId) {
    diagTextEl.textContent = "Select a scan tab first, then press Copy all posts.";
    return;
  }
  const items = await getItems(selectedScanId);
  const rows = items.map((i) => ({
    len: (i.text || "").length,
    status: i.status,
    fits: i.verdict ? i.verdict.fits : null,
    price: i.verdict?.price ?? null,
    rooms: i.verdict?.rooms ?? null,
    reason: i.verdict?.reason ?? "",
    text: (i.text || "").replace(/\s+/g, " ").slice(0, 170),
  }));
  diagTextEl.textContent = `${rows.length} captured\n` + JSON.stringify(rows, null, 1);
  try {
    await navigator.clipboard.writeText(diagTextEl.textContent);
    diagTextEl.textContent += "\n(copied)";
  } catch {
    /* clipboard blocked */
  }
}

async function copyDiag() {
  try {
    await navigator.clipboard.writeText(diagTextEl.textContent || "");
    diagTextEl.textContent += "\n\n(copied)";
  } catch {
    /* clipboard blocked */
  }
}

function renderChips(scan) {
  const c = scan?.criteria;
  if (!c) {
    chipsEl.innerHTML = "";
    return;
  }
  const chips = [];
  if (c.rooms != null) chips.push(`${c.rooms} rooms`);
  if (c.priceMax != null) chips.push(`up to ${c.priceMax} EUR`);
  if (c.priceMin != null) chips.push(`from ${c.priceMin} EUR`);
  (c.districts || []).forEach((d) => chips.push(d));
  if (c.noAgency) chips.push("no agency");
  (c.mustExclude || []).forEach((m) => chips.push(`exclude: ${m}`));
  chipsEl.innerHTML = chips.map((t) => `<span class="chip">${esc(t)}</span>`).join("");
}

function renderScanTabs(scans, selectedId) {
  const recent = scans.slice(0, 8);
  const parts = [
    `<button class="scan-tab ${!selectedId ? "active" : ""}" data-id="">All</button>`,
    ...recent.map((s) => {
      const label = (s.groupName || "Group").slice(0, 24) + (s.status === "running" ? " •" : "");
      return `<button class="scan-tab ${s.id === selectedId ? "active" : ""}" data-id="${s.id}">${esc(label)}</button>`;
    }),
  ];
  scansEl.innerHTML = parts.join("");
  scansEl.querySelectorAll(".scan-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedScanId = btn.dataset.id || null;
      lastSignature = "";
      render();
    });
  });
}

function renderResults(items, scanId) {
  const showAll = showAllEl.checked;
  const filtered = items
    .filter((i) => i.status === "done" || (showAll && i.status === "error"))
    .filter((i) => showAll || i.verdict?.fits)
    .sort((a, b) => {
      const pa = a.verdict?.price ?? Infinity;
      const pb = b.verdict?.price ?? Infinity;
      return pa - pb;
    });

  const signature = `${scanId}:${showAll}:${filtered.length}:${filtered
    .slice(0, 40)
    .map((i) => i.key + i.status + (i.verdict?.price ?? ""))
    .join(",")}`;
  if (signature === lastSignature) {
    countEl.textContent = `${filtered.length} results`;
    return;
  }
  lastSignature = signature;

  countEl.textContent = `${filtered.length} results`;

  if (!filtered.length) {
    resultsEl.innerHTML = `<div class="empty">Nothing yet. Results appear while the scan runs.</div>`;
    return;
  }

  resultsEl.innerHTML = filtered
    .slice(0, 150)
    .map((item) => {
      const v = item.verdict || {};
      const price =
        v.price != null ? `${v.price}<small> EUR/mo</small>` : `<small>price not stated</small>`;
      const meta = [v.rooms != null ? `${v.rooms} rooms` : null, v.district, v.area ? `${v.area} m²` : null]
        .filter(Boolean)
        .join(" · ");
      return `
      <article class="card" data-url="${esc(item.permalink || "")}">
        <div class="card-top">
          <div class="price">${price}</div>
          <div class="meta">${esc(meta)}</div>
        </div>
        <div class="reason">${esc(v.reason || item.error || "")}</div>
        <div class="snippet">${esc((item.text || "").replace(/\s+/g, " ").slice(0, 260))}</div>
        <div class="card-foot">
          <span>${esc(item.author || "")}</span>
          <span>${esc(item.timeText || "")}${v.confidence != null ? ` · ${Math.round(v.confidence * 100)}%` : ""}</span>
        </div>
      </article>`;
    })
    .join("");

  resultsEl.querySelectorAll(".card").forEach((card) => {
    card.addEventListener("click", () => {
      const url = card.dataset.url;
      if (url) chrome.tabs.create({ url });
    });
  });
}

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
