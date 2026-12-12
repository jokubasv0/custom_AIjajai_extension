// Runs inside the Facebook group page. Reads the feed DOM, expands truncated
// posts, scrolls, and ships captured posts to the extension worker.
// To support another site later: add an adapter to ADAPTERS and widen the
// content_scripts matches in manifest.json.
(() => {
  if (window.__groupScoutLoaded) return;
  window.__groupScoutLoaded = true;

  const MAX_POSTS = 400;
  const MAX_MINUTES = 15;
  const IDLE_LIMIT = 8;

  const state = {
    scanId: null,
    running: false,
    cancelled: false,
    seen: new Map(),
    sent: new Map(),
    observer: null,
    harvestTimer: null,
  };

  // ---------- helpers ----------

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function hash(str) {
    let h = 0;
    for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
    return Math.abs(h).toString(36);
  }

  function firstLine(text) {
    const line = (text || "").split("\n").map((s) => s.trim()).find(Boolean) || "";
    return line.replace(/\s*[·•]\s*$/, "").slice(0, 80);
  }

  function permalinkFor(article) {
    const links = [...article.querySelectorAll("a[href]")];
    const hit = links.find((a) => /\/posts\/|pfbid|\/permalink\//.test(a.href));
    if (!hit) return null;
    const clean = hit.href.split("?")[0].replace(/&__cft__.*$/, "");
    return clean;
  }

  function postIdFor(article, text) {
    const link = permalinkFor(article);
    if (link) {
      const m =
        link.match(/\/posts\/(\d+)/) ||
        link.match(/\/permalink\/(\d+)/) ||
        link.match(/pfbid([A-Za-z0-9]+)/);
      if (m) return m[1];
    }
    return "h" + hash((firstLine(text) || "") + "|" + text.slice(0, 180));
  }

  // ---------- facebook adapter ----------

  function fbIsGroup() {
    return /^https:\/\/www\.facebook\.com\/groups\//.test(location.href);
  }

  function fbGroupName() {
    const h1 = document.querySelector("h1");
    const name = (h1?.innerText || document.title || "").replace(/\s*\|\s*Facebook\s*$/, "").trim();
    return name.slice(0, 120);
  }

  function fbHarvest() {
    const out = [];
    const articles = document.querySelectorAll('div[role="article"]');

    for (const el of articles) {
      // Skip comment articles nested inside a post (they are read as part of the post text).
      if (el.parentElement && el.parentElement.closest('div[role="article"]')) continue;

      const text = (el.innerText || "").trim();
      if (text.length < 12) continue;
      // Matches Facebook's own "sponsored" markers in either UI language.
      if (/^(sponsored|remiamas įrašas|pasiūlyta tau)/i.test(text)) continue;

      const comments = [...el.querySelectorAll('div[role="article"]')]
        .map((c) => ({
          author: (c.querySelector('a[href*="/user/"], a[href*="/profile.php"]')?.innerText || "").trim(),
          text: (c.innerText || "").trim().slice(0, 900),
        }))
        .filter((c) => c.text.length > 2)
        .slice(0, 8);

      const timeEl = el.querySelector("abbr, a[role=\"link\"] span");
      const images = [...el.querySelectorAll('img[src*="scontent"]')]
        .slice(0, 4)
        .map((i) => i.src);

      out.push({
        postId: postIdFor(el, text),
        author: firstLine(text),
        timeText: (timeEl?.innerText || "").trim().slice(0, 30),
        text: text.slice(0, 6000),
        comments,
        images,
        permalink: permalinkFor(el),
      });
    }
    return out;
  }

  function fbExpand() {
    // These match Facebook's own button labels, not UI text we render. Both
    // English and Lithuanian labels are included so the scan works regardless
    // of the account's display language.
    const simple = /^(see more|see translation|daugiau|rodyk daugiau|rodyti daugiau|versti)$/i;
    const comments =
      /^(view .{0,12}more comment|view more comments|žiūrėti daugiau komentar|peržiūrėti daugiau komentar|dar .{0,6}komentar)/i;
    let clicked = 0;
    for (const b of document.querySelectorAll('div[role="button"], span[role="button"]')) {
      if (clicked >= 12) break;
      const t = (b.innerText || "").trim();
      if (!t || t.length > 32) continue;
      if (!simple.test(t) && !comments.test(t)) continue;
      try {
        b.click();
        clicked++;
      } catch {
        /* ignore */
      }
    }
    return clicked;
  }

  function fbScroll() {
    window.scrollBy({ top: Math.round(window.innerHeight * 0.85), behavior: "instant" });
  }

  const ADAPTERS = [
    {
      id: "facebook-groups",
      match: () => fbIsGroup(),
      groupName: fbGroupName,
      harvest: fbHarvest,
      expand: fbExpand,
      scroll: fbScroll,
    },
  ];

  function adapter() {
    return ADAPTERS.find((a) => a.match()) || null;
  }

  // ---------- scan loop ----------

  function absorb(posts) {
    let fresh = 0;
    for (const p of posts) {
      if (!p.postId || state.seen.has(p.postId)) continue;
      state.seen.set(p.postId, p);
      fresh++;
    }
    return fresh;
  }

  async function flush() {
    const batch = [];
    for (const [id, post] of state.seen) {
      const signature = `${(post.text || "").length}/${(post.comments || []).length}`;
      if (state.sent.get(id) === signature) continue;
      state.sent.set(id, signature);
      batch.push(post);
    }
    if (!batch.length) return;
    try {
      await chrome.runtime.sendMessage({ type: "gs-ingest", scanId: state.scanId, posts: batch });
    } catch {
      // Worker may be restarting; posts stay in memory and are retried next flush.
      for (const p of batch) state.sent.delete(p.postId);
    }
  }

  async function reportProgress() {
    try {
      await chrome.runtime.sendMessage({
        type: "gs-progress",
        scanId: state.scanId,
        seen: state.seen.size,
      });
    } catch {
      /* ignore */
    }
  }

  async function runScan({ scanId, query }) {
    const ad = adapter();
    if (!ad) throw new Error("No adapter for this page");

    state.scanId = scanId;
    state.running = true;
    state.cancelled = false;
    state.seen.clear();
    state.sent.clear();

    const startedAt = Date.now();
    let lastCount = 0;
    let idle = 0;

    state.observer = new MutationObserver(() => {
      // FB mutates the DOM constantly; harvesting on every tick is wasteful.
      if (state.harvestTimer) return;
      state.harvestTimer = setTimeout(() => {
        state.harvestTimer = null;
        absorb(ad.harvest());
      }, 600);
    });
    state.observer.observe(document.body, { childList: true, subtree: true });

    absorb(ad.harvest());
    await flush();
    await reportProgress();

    while (state.running && !state.cancelled) {
      if (!ad.match()) {
        await finish("navigated-away");
        return;
      }

      ad.expand();
      ad.scroll();
      await sleep(1200 + Math.random() * 1400);

      absorb(ad.harvest());
      await flush();
      await reportProgress();

      const count = state.seen.size;
      if (count === lastCount) idle++;
      else {
        idle = 0;
        lastCount = count;
      }

      if (count >= MAX_POSTS) return finish("limit-posts");
      if (idle >= IDLE_LIMIT) return finish("end-of-feed");
      if (Date.now() - startedAt > MAX_MINUTES * 60 * 1000) return finish("limit-time");
    }

    await finish("stopped");
  }

  async function finish(reason) {
    state.running = false;
    if (state.harvestTimer) {
      clearTimeout(state.harvestTimer);
      state.harvestTimer = null;
    }
    if (state.observer) {
      state.observer.disconnect();
      state.observer = null;
    }
    await flush();
    try {
      await chrome.runtime.sendMessage({
        type: "gs-scan-done",
        scanId: state.scanId,
        reason,
        seen: state.seen.size,
      });
    } catch {
      /* ignore */
    }
  }

  function stopScan() {
    state.cancelled = true;
    state.running = false;
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "gs-ping") {
      sendResponse({ ok: true, url: location.href, group: fbGroupName(), supported: !!adapter() });
      return false;
    }
    if (msg?.type === "gs-start") {
      if (state.running) stopScan();
      runScan(msg).catch(async (err) => {
        try {
          await chrome.runtime.sendMessage({
            type: "gs-scan-error",
            scanId: msg.scanId,
            error: String(err?.message || err),
          });
        } catch {
          /* ignore */
        }
      });
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.type === "gs-stop") {
      stopScan();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });
})();
