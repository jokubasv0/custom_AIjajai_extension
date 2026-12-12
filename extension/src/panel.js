import { listScans, getItems, getAllItems } from "./db.js";

const $ = (id) => document.getElementById(id);
const queryEl = $("query");
const scanBtn = $("scan");
const stopBtn = $("stop");
const statusEl = $("status");
const progressEl = $("progress");
const progressBarEl = $("progressBar");
const chipsEl = $("chips");
const scansEl = $("scans");
const scansWrapEl = $("scansWrap");
const resultsEl = $("results");
const countEl = $("count");
const showAllEl = $("showAll");

let selectedScanId = null;
let draftTimer = null;
let lastSignature = "";
let rendering = false;

// ---------- setup ----------

(async () => {
  const { draftQuery } = await chrome.storage.local.get("draftQuery");
  if (draftQuery) queryEl.value = draftQuery;
  $("settings").addEventListener("click", () => chrome.runtime.openOptionsPage());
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
  chrome.tabs.onActivated.addListener(() => {
    lastSignature = "";
    render();
  });
  setInterval(render, 1000);
  render();
})();

// ---------- actions ----------

async function startScan() {
  const query = queryEl.value.trim();
  if (!query) {
    setStatus("Describe what you are looking for first.", "error");
    return;
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url?.includes("facebook.com/groups/")) {
    setStatus("Open the Facebook group you want to scan, then press Start scanning.", "error");
    return;
  }

  setStatus("Starting…");
  scanBtn.disabled = true;
  const res = await chrome.runtime.sendMessage({
    type: "gs-start-scan",
    tabId: tab.id,
    url: tab.url,
    query,
  });
  scanBtn.disabled = false;

  if (!res?.ok) {
    setStatus(res?.error || "Could not start the scan.", "error");
    return;
  }
  selectedScanId = res.scan.id;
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

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

// ---------- render ----------

async function render() {
  if (rendering) return;
  rendering = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const scans = await listScans();
    const onGroup = !!tab?.url?.includes("facebook.com/groups/");

    const running = scans.find((s) => s.status === "running" && s.tabId === tab?.id);
    const latestForTab = scans.find((s) => s.tabId === tab?.id);
    const active = running || latestForTab || null;

    if (!selectedScanId && latestForTab) selectedScanId = latestForTab.id;
    if (selectedScanId && !scans.some((s) => s.id === selectedScanId)) selectedScanId = null;

    const selected = selectedScanId ? scans.find((s) => s.id === selectedScanId) : null;

    scanBtn.disabled = !!running;
    stopBtn.disabled = !running;
    scanBtn.textContent = running ? "Scanning…" : "Start scanning";

    const items = selectedScanId ? await getItems(selectedScanId) : await getAllItems();
    const matches = items.filter((i) => i.status === "done" && i.verdict?.fits).length;
    const shown = selected || active;

    const checked = shown?.classified || 0;
    const seen = shown?.seen || 0;
    const backlog = Math.max(0, seen - checked);

    if (running) {
      setStatus(
        `Reading the group… ${plural(seen, "post", "posts")}, ${checked} checked · ${matches} matching.`,
      );
    } else if (shown) {
      const read = shown.seen || 0;
      if (shown.status === "error") {
        statusEl.title = shown.error || "";
        setStatus(`The scan stopped with a problem: ${shown.error || "unknown error"}`, "error");
      } else if (matches) {
        statusEl.title = "";
        setStatus(
          `Finished · ${plural(matches, "match", "matches")} from ${read} posts read.${
            backlog ? ` ${backlog} still being checked.` : ""
          }`,
          "ok",
        );
      } else if (backlog) {
        statusEl.title = "";
        setStatus(`Stopped reading the page. Still checking ${backlog} of ${seen} posts…`);
      } else {
        statusEl.title = "";
        setStatus(
          `Finished · ${read} posts read, nothing matched. Try fewer conditions, or tick “show all posts”.`,
        );
      }
    } else if (onGroup) {
      setStatus("Ready. Press Start scanning.");
    } else {
      setStatus("Open a Facebook group, then press Start scanning.");
    }

    if ((running || backlog > 0) && seen > 0) {
      progressEl.hidden = false;
      progressBarEl.style.width = `${Math.min(100, Math.round((checked / Math.max(seen, 1)) * 100))}%`;
    } else {
      progressEl.hidden = true;
    }

    renderChips(shown);
    renderScanTabs(scans, selectedScanId);
    renderResults(items, selectedScanId, shown);
  } finally {
    rendering = false;
  }
}

function renderChips(scan) {
  const c = scan?.criteria;
  const chips = [];
  if (c) {
    if (c.rooms != null) chips.push(plural(c.rooms, "room", "rooms"));
    if (c.priceMax != null) chips.push(`up to ${c.priceMax} EUR`);
    if (c.priceMin != null) chips.push(`from ${c.priceMin} EUR`);
    (c.districts || []).forEach((d) => chips.push(d));
    if (c.noAgency) chips.push("no agency");
    (c.mustExclude || []).forEach((m) => chips.push(`no ${m}`));
  }
  chipsEl.innerHTML = chips.map((t) => `<span class="chip">${esc(t)}</span>`).join("");
}

function renderScanTabs(scans, selectedId) {
  const recent = scans.slice(0, 8);
  scansWrapEl.hidden = recent.length < 2;
  if (scansWrapEl.hidden) return;
  const parts = [
    `<button class="scan-tab ${!selectedId ? "active" : ""}" data-id="">Everything</button>`,
    ...recent.map((s) => {
      const when = new Date(s.createdAt || s.updatedAt || Date.now());
      const label = `${s.groupName || "Group"} · ${when.toLocaleDateString([], { day: "numeric", month: "short" })}`;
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

function renderResults(items, scanId, shown) {
  const showAll = showAllEl.checked;
  const filtered = items
    .filter((i) => i.status === "done" || (showAll && i.status === "error"))
    .filter((i) => showAll || i.verdict?.fits)
    .sort((a, b) => (a.verdict?.price ?? Infinity) - (b.verdict?.price ?? Infinity));

  // Say how much of the scan has actually been judged, so a match count read
  // while the queue is still working cannot be mistaken for the final answer.
  const judged = shown?.classified || 0;
  const total = shown?.seen || 0;
  const progress = total > judged ? ` · ${judged} of ${total} checked` : "";
  countEl.textContent = (showAll
    ? `${plural(filtered.length, "post", "posts")} read`
    : filtered.length
      ? `${plural(filtered.length, "match", "matches")}`
      : "No matches yet") + progress;

  const signature = `${scanId}:${showAll}:${filtered.length}:${progress}:${filtered
    .slice(0, 40)
    .map((i) => i.key + i.status + (i.verdict?.price ?? "") + (i.verdict?.summary || "").length)
    .join(",")}`;
  if (signature === lastSignature) return;
  lastSignature = signature;

  if (!filtered.length) {
    resultsEl.innerHTML = `<div class="empty">Matches appear here as the scan reads the group.</div>`;
    return;
  }

  resultsEl.innerHTML = filtered
    .slice(0, 150)
    .map((item) => {
      const v = item.verdict || {};
      const price =
        v.price != null
          ? `${v.price}<small>${v.per ? ` / ${v.per}` : ""}</small>`
          : `<small>price not stated</small>`;
      const meta = factsOf(v).join(" · ");
      return `
      <article class="card" data-url="${esc(item.permalink || "")}">
        <div class="card-top">
          <div class="price">${price}</div>
          <div class="meta">${esc(meta)}</div>
        </div>
        ${!v.fits && v.reason ? `<div class="reason">${esc(v.reason)}</div>` : ""}
        ${v.summary ? `<div class="snippet">${esc(v.summary)}</div>` : ""}
        <div class="card-foot">
          <span>${esc(item.author || "From the group feed")}</span>
          <span>
            ${v.confidence != null && !showAll ? `${Math.round(v.confidence * 100)}% sure` : ""}
            ${item.permalink ? `<a class="open" href="${esc(item.permalink)}" target="_blank">Open post</a>` : ""}
          </span>
        </div>
      </article>`;
    })
    .join("");
}

// Whatever the post is about, the model reports the facts it stated as
// {key: value}. Render them without assuming rooms or square metres.
function factsOf(v) {
  const out = [];
  const details = v.details && typeof v.details === "object" ? v.details : null;
  if (details && Object.keys(details).length) {
    for (const [key, value] of Object.entries(details).slice(0, 4)) {
      if (value == null || value === "") continue;
      const label = key.replace(/_/g, " ");
      if (key === "rooms") out.push(plural(Number(value), "room", "rooms"));
      else if ((key === "area" || key === "size") && typeof value === "number") out.push(`${value} m²`);
      else if (typeof value === "boolean") out.push(value ? label : `no ${label}`);
      else out.push(`${value} ${label}`);
    }
  } else {
    if (v.rooms != null) out.push(plural(v.rooms, "room", "rooms"));
    if (v.area) out.push(`${v.area} m²`);
  }
  const place = v.place || v.district;
  if (place) out.push(place);
  return out;
}

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
