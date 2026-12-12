// IndexedDB layer. Shared by the worker, side panel and dashboard.
// Two stores:
//   scans  - one row per scan run (query, group, counters, criteria)
//   items  - one row per captured post, key = `${scanId}:${postId}`
const DB_NAME = "groupscout";
const DB_VERSION = 1;

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("scans")) {
        db.createObjectStore("scans", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("items")) {
        const items = db.createObjectStore("items", { keyPath: "key" });
        items.createIndex("scanId", "scanId");
        items.createIndex("status", "status");
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function tx(store, mode, fn) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let result;
    try {
      result = fn(s);
    } catch (e) {
      reject(e);
      return;
    }
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

function reqAsPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function saveScan(scan) {
  await tx("scans", "readwrite", (s) => s.put(scan));
  return scan;
}

export async function getScan(id) {
  const db = await openDB();
  return reqAsPromise(db.transaction("scans").objectStore("scans").get(id));
}

export async function listScans() {
  const db = await openDB();
  const all = await reqAsPromise(db.transaction("scans").objectStore("scans").getAll());
  return all.sort((a, b) => b.createdAt - a.createdAt);
}

export async function deleteScan(id) {
  await tx("scans", "readwrite", (s) => s.delete(id));
  const keys = await itemsKeys(id);
  if (keys.length) await tx("items", "readwrite", (s) => keys.forEach((k) => s.delete(k)));
}

async function itemsKeys(scanId) {
  const db = await openDB();
  return reqAsPromise(
    db.transaction("items").objectStore("items").index("scanId").getAllKeys(scanId)
  );
}

// Returns how many items were actually new. Existing rows are merged: longer
// text/comments win, and the verdict is only invalidated if the text changed.
export async function saveItems(items) {
  if (!items.length) return 0;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const t = db.transaction("items", "readwrite");
    const s = t.objectStore("items");
    let added = 0;
    for (const item of items) {
      const r = s.add(item);
      r.onsuccess = () => added++;
      r.onerror = (e) => {
        if (e.target.error?.name !== "ConstraintError") return;
        e.preventDefault();
        const g = s.get(item.key);
        g.onsuccess = () => {
          const prev = g.result;
          if (!prev) return s.put(item);
          const text = (item.text || "").length >= (prev.text || "").length ? item.text : prev.text;
          const comments =
            (item.comments || []).length >= (prev.comments || []).length ? item.comments : prev.comments;
          const merged = {
            ...prev,
            text,
            comments,
            images: (item.images || []).length ? item.images : prev.images,
            permalink: item.permalink || prev.permalink,
            timeText: item.timeText || prev.timeText,
            author: prev.author || item.author,
          };
          if (text !== prev.text) {
            merged.status = "pending";
            merged.verdict = null;
            merged.attempts = 0;
          }
          s.put(merged);
        };
      };
    }
    t.oncomplete = () => resolve(added);
    t.onerror = () => reject(t.error);
  });
}

export async function getItems(scanId) {
  const db = await openDB();
  const rows = await reqAsPromise(
    db.transaction("items").objectStore("items").index("scanId").getAll(scanId)
  );
  return rows.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
}

export async function getAllItems() {
  const db = await openDB();
  return reqAsPromise(db.transaction("items").objectStore("items").getAll());
}

export async function countItems(scanId) {
  const db = await openDB();
  return reqAsPromise(
    db.transaction("items").objectStore("items").index("scanId").count(scanId)
  );
}

// Pending rows for one scan, oldest first. Without a scanId this looks at every
// scan in the database, which is how the queue used to starve: leftover rows
// from an abandoned run were always older than the run in progress.
export async function getPending(limit = 20, scanId = null) {
  const db = await openDB();
  let rows;
  if (scanId) {
    rows = await reqAsPromise(
      db.transaction("items").objectStore("items").index("scanId").getAll(scanId)
    );
    rows = rows.filter((i) => i.status === "pending");
  } else {
    rows = await reqAsPromise(
      db.transaction("items").objectStore("items").index("status").getAll("pending")
    );
  }
  rows.sort((a, b) => (a.savedAt || 0) - (b.savedAt || 0));
  return rows.slice(0, limit);
}

export async function countPending(scanId = null) {
  if (scanId) return (await getPending(Infinity, scanId)).length;
  const db = await openDB();
  return reqAsPromise(
    db.transaction("items").objectStore("items").index("status").count("pending")
  );
}

// The model sometimes writes "false" as a string, and !!"false" is true.
function bool(v) {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") return /^(true|yes|y|1|taip)$/i.test(v.trim());
  return false;
}

export async function applyVerdicts(scanId, verdicts) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const t = db.transaction("items", "readwrite");
    const s = t.objectStore("items");
    for (const v of verdicts) {
      const key = `${scanId}:${v.id}`;
      const get = s.get(key);
      get.onsuccess = () => {
        const item = get.result;
        if (!item) return;
        item.status = "done";
        const details = v.details && typeof v.details === "object" ? v.details : {};
        item.verdict = {
          fits: bool(v.fits),
          confidence: num(v.confidence),
          price: num(v.price),
          per: v.per ?? null,
          place: v.place ?? null,
          details,
          summary: v.summary ?? "",
          reason: v.reason ?? "",
          // Older scans stored these three; keep them filled so their cards
          // still render.
          rooms: num(v.rooms ?? details.rooms),
          district: v.district ?? v.place ?? null,
          area: num(v.area ?? details.area),
        };
        s.put(item);
      };
    }
    t.oncomplete = () => resolve(true);
    t.onerror = () => reject(t.error);
  });
}

export async function markItemsStatus(keys, status, error = null) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const t = db.transaction("items", "readwrite");
    const s = t.objectStore("items");
    for (const key of keys) {
      const get = s.get(key);
      get.onsuccess = () => {
        const item = get.result;
        if (!item) return;
        item.attempts = (item.attempts || 0) + 1;
        item.status = item.attempts >= 2 ? "error" : status;
        item.error = error;
        s.put(item);
      };
    }
    t.oncomplete = () => resolve(true);
    t.onerror = () => reject(t.error);
  });
}

function num(v) {
  const n = typeof v === "number" ? v : parseFloat(v);
  return Number.isFinite(n) ? n : null;
}
