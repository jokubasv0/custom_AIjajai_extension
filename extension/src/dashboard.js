import { listScans, getItems, getAllItems } from "./db.js";

const $ = (id) => document.getElementById(id);
const scanSelect = $("scanSelect");
const searchEl = $("search");
const minPriceEl = $("minPrice");
const maxPriceEl = $("maxPrice");
const onlyFitsEl = $("onlyFits");
const gridEl = $("grid");
const countEl = $("count");

let scans = [];
let items = [];
let loadedScanId = "__all__";

async function boot() {
  scans = await listScans();
  fillScanSelect();
  scanSelect.addEventListener("change", load);
  searchEl.addEventListener("input", debounce(render, 150));
  minPriceEl.addEventListener("input", debounce(render, 150));
  maxPriceEl.addEventListener("input", debounce(render, 150));
  onlyFitsEl.addEventListener("change", render);
  $("exportJson").addEventListener("click", exportJson);
  $("exportCsv").addEventListener("click", exportCsv);

  await load();
  setInterval(poll, 3000);
}

function fillScanSelect() {
  const previous = scanSelect.value || "__all__";
  scanSelect.innerHTML =
    `<option value="__all__">All scans (${scans.length})</option>` +
    scans
      .map((s) => {
        const when = new Date(s.createdAt).toLocaleString(undefined, {
          month: "short",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
        });
        return `<option value="${s.id}">${esc(when)} · ${esc((s.groupName || "").slice(0, 40))}</option>`;
      })
      .join("");
  scanSelect.value = [...scanSelect.options].some((o) => o.value === previous) ? previous : "__all__";
}

async function load() {
  loadedScanId = scanSelect.value;
  scans = await listScans();
  items = loadedScanId === "__all__" ? await getAllItems() : await getItems(loadedScanId);
  render();
}

async function poll() {
  const running = scans.some((s) => s.status === "running");
  if (!running) return;
  const fresh = await listScans();
  const changed = fresh.length !== scans.length || fresh.some((s) => s.status === "done");
  scans = fresh;
  if (changed) fillScanSelect();
  items = loadedScanId === "__all__" ? await getAllItems() : await getItems(loadedScanId);
  render();
}

function filtered() {
  const term = searchEl.value.trim().toLowerCase();
  const min = parseFloat(minPriceEl.value);
  const max = parseFloat(maxPriceEl.value);

  return items
    .filter((i) => i.status === "done")
    .filter((i) => (onlyFitsEl.checked ? i.verdict?.fits : true))
    .filter((i) => {
      const p = i.verdict?.price;
      if (Number.isFinite(min) && !(p >= min)) return false;
      if (Number.isFinite(max) && !(p <= max)) return false;
      if (!term) return true;
      return (
        (i.text || "").toLowerCase().includes(term) ||
        (i.verdict?.reason || "").toLowerCase().includes(term) ||
        (i.author || "").toLowerCase().includes(term)
      );
    })
    .sort((a, b) => (a.verdict?.price ?? Infinity) - (b.verdict?.price ?? Infinity));
}

function render() {
  const rows = filtered();
  countEl.textContent = `${rows.length} listings`;

  if (!rows.length) {
    gridEl.innerHTML = `<div class="empty">No results yet. Start a scan from the side panel.</div>`;
    return;
  }

  gridEl.innerHTML = rows
    .map((item) => {
      const v = item.verdict || {};
      const scan = scans.find((s) => s.id === item.scanId);
      const price = v.price != null ? `${v.price}<small> EUR/mo</small>` : `<small>price not stated</small>`;
      const facts = [
        v.rooms != null ? `${v.rooms} rooms` : null,
        v.district ? v.district : null,
        v.area ? `${v.area} m²` : null,
        v.contact ? `tel. ${v.contact}` : null,
      ]
        .filter(Boolean)
        .map((f) => `<span class="fact">${esc(f)}</span>`)
        .join("");

      return `
      <article class="card">
        <div class="card-head">
          <div class="price">${price}</div>
          ${v.agency ? `<span class="badge warn">agency</span>` : `<span class="badge">${Math.round((v.confidence || 0) * 100)}%</span>`}
        </div>
        <div class="facts">${facts}</div>
        <div class="reason">${esc(v.reason || "")}</div>
        <div class="body-text">${esc((item.text || "").slice(0, 700))}</div>
        <div class="card-foot">
          <span>${esc(item.author || "")} ${item.timeText ? "· " + esc(item.timeText) : ""}</span>
          <span>
            ${esc((scan?.groupName || "").slice(0, 26))}
            ${item.permalink ? ` · <a href="${esc(item.permalink)}" target="_blank" rel="noreferrer">open</a>` : ""}
          </span>
        </div>
      </article>`;
    })
    .join("");
}

function exportJson() {
  const rows = filtered().map((i) => ({
    id: i.postId,
    scanId: i.scanId,
    author: i.author,
    time: i.timeText,
    text: i.text,
    comments: i.comments,
    permalink: i.permalink,
    verdict: i.verdict,
  }));
  download("group-scout.json", "application/json", JSON.stringify(rows, null, 2));
}

function exportCsv() {
  const head = ["price", "rooms", "district", "area", "agency", "author", "permalink", "reason", "text"];
  const lines = [head.join(",")];
  for (const i of filtered()) {
    const v = i.verdict || {};
    lines.push(
      [v.price, v.rooms, v.district, v.area, v.agency, i.author, i.permalink, v.reason, (i.text || "").slice(0, 400)]
        .map(csvCell)
        .join(",")
    );
  }
  download("group-scout.csv", "text/csv", lines.join("\n"));
}

function csvCell(value) {
  const s = String(value ?? "").replace(/\s+/g, " ");
  return `"${s.replace(/"/g, '""')}"`;
}

function download(name, type, content) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

boot();
