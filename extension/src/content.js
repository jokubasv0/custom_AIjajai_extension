// Runs inside the Facebook group page. Reads the feed DOM as rendered, scrolls,
// and ships captured posts to the extension worker. It never clicks post
// content: a stray click can open a post overlay and stall the scan.
// To support another site later: add an adapter to ADAPTERS and widen the
// content_scripts matches in manifest.json.
(() => {
  if (window.__groupScoutLoaded) return;
  window.__groupScoutLoaded = true;

  const MAX_POSTS = 400;
  const MAX_MINUTES = 15;
  const IDLE_LIMIT = 25;

  const state = {
    scanId: null,
    running: false,
    cancelled: false,
    seen: new Map(),
    sent: new Map(),
    observer: null,
    harvestTimer: null,
    expanded: new Set(),
    blocked: new Set(),
    diag: null,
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

  // Drop the expander labels Facebook leaves in the rendered text.
  // innerText is empty for anything the browser is not painting, which happens
  // while Facebook has the feed behind an open post overlay. textContent still
  // holds the text there.
  function textOf(el) {
    const live = el.innerText || "";
    if (live.trim()) return live.trim();
    return (el.textContent || "").trim();
  }

  // Facebook usually clamps a long post with CSS instead of removing the rest,
  // so textContent often holds the whole post while innerText holds only the
  // visible slice. Take whichever has more.
  function fullTextOf(el) {
    const live = (el.innerText || "").trim();
    const raw = (el.textContent || "").trim();
    if (raw.length > live.length + 20) return stripLabels(raw);
    return stripLabels(live || raw);
  }

  function stripLabels(t) {
    return t
      .replace(/(?:\s*(?:see more|see translation|daugiau|žr\. daugiau|versti))+\s*$/i, "")
      .trim();
  }

  // A post has a Comment/Share row; a comment has Reply. Used to tell posts
  // apart from comments and from the wrapper article Facebook sometimes puts
  // around the whole feed.
  // Share is the one action a comment never has, so it is a safer post marker
  // than Comment: comment boxes also expose a "Comment as ..." label.
  const ACTION_LABEL = /^(share|send|dalintis|siųsti|bendrinti)\b/i;

  function hasActionBar(el) {
    for (const b of el.querySelectorAll('div[role="button"], span[role="button"], [aria-label]')) {
      const t = (b.getAttribute("aria-label") || "").trim() || labelOf(b);
      if (t && ACTION_LABEL.test(t)) return true;
    }
    return false;
  }

  function freshDiag() {
    return {
      at: Date.now(),
      articles: 0,
      posts: 0,
      comments: 0,
      containers: 0,
      short: 0,
      sponsored: 0,
      sample: [],
    };
  }

  function fbHarvest() {
    const out = [];
    const ids = new Set();
    const d = state.diag || (state.diag = freshDiag());
    Object.assign(d, { at: Date.now(), posts: 0, comments: 0, containers: 0, short: 0, sponsored: 0, sample: [] });
    d.scrollY = Math.round(window.scrollY);
    d.height = document.body.scrollHeight;

    const articles = [...document.querySelectorAll('div[role="article"]')];
    d.articles = articles.length;

    const read = (el) => {
      const nested = !!el.parentElement?.closest('div[role="article"]');
      const kids = el.querySelectorAll('div[role="article"]').length;
      const action = hasActionBar(el);
      const text = fullTextOf(el);
      return { el, nested, kids, action, text };
    };

    let rows = articles.map(read);

    // Some layouts drop role=article entirely. Read the feed's own children.
    if (!rows.length) {
      const feed = document.querySelector('div[role="feed"]');
      const kids = feed ? [...feed.children] : [];
      rows = kids
        .map((el) => ({ el, nested: false, kids: el.querySelectorAll('div[role="article"]').length, action: hasActionBar(el), text: stripLabels(textOf(el)) }))
        .filter((r) => r.text.length > 40);
      d.articles = rows.length;
      d.feedFallback = true;
    }

    // Safety net: if the action row cannot be identified, fall back to the
    // outermost articles that are not wrapping the whole feed.
    if (rows.length && !rows.some((r) => r.action)) {
      rows = rows.filter((r) => !r.nested && r.kids < 6);
    }

    for (const r of rows) {
      const { el, nested, kids, action, text } = r;
      const head = text.slice(0, 60).replace(/\s+/g, " ");
      if (d.sample.length < 12) {
        d.sample.push({
          nested,
          kids,
          action,
          len: (el.innerText || "").trim().length,
          dom: (el.textContent || "").length,
          head,
        });
      }
      if (text.length < 12) {
        d.short++;
        continue;
      }
      if (/^(sponsored|remiamas įrašas|pasiūlyta tau)/i.test(text)) {
        d.sponsored++;
        continue;
      }
      // A wrapper around several posts, or a comment inside a post.
      if (!action && (kids >= 2 || nested)) {
        if (kids >= 2) d.containers++;
        else d.comments++;
        continue;
      }

      const post = {
        postId: postIdFor(el, text),
        author: firstLine(text),
        timeText: "",
        text: text.slice(0, 6000),
        comments: [],
        images: [...el.querySelectorAll('img[src*="scontent"]')].slice(0, 4).map((i) => i.src),
        permalink: permalinkFor(el),
      };
      if (!post.postId || ids.has(post.postId)) continue;
      ids.add(post.postId);

      const timeEl = el.querySelector("abbr, a[role=\"link\"] span");
      post.timeText = (timeEl?.innerText || "").trim().slice(0, 30);
      const byLabel = [...el.querySelectorAll('[aria-label^="Comment by"], [aria-label^="Komentaras"]')];
      post.comments = (byLabel.length ? byLabel : [...el.querySelectorAll('div[role="article"]')])
        .map((c) => ({
          author: (c.querySelector('a[href*="/user/"], a[href*="/profile.php"]')?.innerText || "").trim(),
          text: fullTextOf(c).slice(0, 900),
        }))
        .filter((c) => c.text.length > 2)
        .slice(0, 8);
      d.foundComments = (d.foundComments || 0) + post.comments.length;

      d.posts++;
      out.push(post);
    }
    return out;
  }

  // Facebook hides the rest of a long post behind "See more"; the hidden text is
  // not in the DOM until that control is pressed. Press it only inside a post
  // body, never on links, photos or videos, and watch for the post overlay that
  // a mis-hit would open. If an overlay appears it is closed at once and that
  // post is never clicked again in this scan.
  // Facebook renders the control label twice for screen readers, so the raw
  // text can be "See moreSee more". Match the start and ignore the tail.
  // Facebook often renders the control as "… See more", with the ellipsis
  // inside the same clickable element.
  const EXPAND_LABEL =
    /^(see more|see translation|see original|show more|daugiau|žr\. daugiau|rodyk daugiau|rodyti daugiau|matyti daugiau|skaityti daugiau|versti|versti į lietuvių)\b/i;

  function overlayOpen() {
    return (
      !!document.querySelector('div[role="dialog"]') || /\/posts\/|\/permalink\//.test(location.pathname)
    );
  }

  function closeOverlay() {
    const dlg = document.querySelector('div[role="dialog"]');
    if (!overlayOpen()) return false;
    const close = dlg?.querySelector(
      '[aria-label="Close"], [aria-label="Uždaryti"], [aria-label="Close dialog"]',
    );
    if (close) {
      try {
        close.click();
      } catch {
        /* ignore */
      }
    }
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }),
    );
    return true;
  }

  function topArticles() {
    const all = [...document.querySelectorAll('div[role="article"]')];
    return all.filter((a) => !all.some((o) => o !== a && o.contains(a)));
  }

  function labelOf(el) {
    const raw = el.innerText || el.textContent || "";
    const text = raw.replace(/[\u200b-\u200d\ufeff]/g, "").replace(/\s+/g, " ").trim();
    if (text) return text;
    return (el.getAttribute("aria-label") || "").trim();
  }

  // Walk the text nodes instead of guessing at roles: the control may be a
  // bare div, a span, or a nested span with no role at all.
  const EXPAND_TEXT =
    /^(?:[.…»\s]*)(see more|see translation|see original|show more|daugiau|žr\. daugiau|rodyk daugiau|rodyti daugiau|matyti daugiau|skaityti daugiau|versti|versti į lietuvių)\b/i;

  function clickableFor(node) {
    let el = node.parentElement;
    for (let i = 0; i < 4 && el && el !== document.body; i++, el = el.parentElement) {
      if (el.getAttribute("role") === "button" || el.hasAttribute("tabindex") || el.onclick) return el;
    }
    return node.parentElement;
  }

  // A price that is already visible: no need to unfold.
  const PRICE_VISIBLE = /\d[\d\s.,]{1,6}\s*(?:€|eur|e\b)/i;
  // Rent listings talk about rooms; the copy-paste spam in this group does not.
  // Unfolding only posts that mention rooms keeps the scan scrolling fast.
  const ROOMS_HINT = /kamb|kambar|room/i;

  function worthExpanding(text) {
    return ROOMS_HINT.test(text) && !PRICE_VISIBLE.test(text);
  }

  function expanderTargets(article) {
    const out = [];
    const seen = new Set();
    const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = (n.nodeValue || "").trim();
      if (!t || t.length > 40 || !EXPAND_TEXT.test(t)) continue;
      const target = clickableFor(n);
      if (!target || seen.has(target)) continue;
      if (target.closest("a[href]")) continue;
      if (target.closest("video, [aria-label*='Photo'], [aria-label*='Nuotrauka']")) continue;
      if (target.querySelector("img, video, a[href]")) continue;
      seen.add(target);
      const box = target.getBoundingClientRect();
      const visible = !target.closest('[aria-hidden="true"]') && box.width > 0 && box.height > 0;
      out.push({ target, text: t.slice(0, 40), visible });
    }
    // A visible control first: Facebook keeps a second, hidden copy for screen
    // readers, and pressing the hidden one does nothing.
    return out.sort((a, b) => Number(b.visible) - Number(a.visible));
  }

  function expanderIn(article) {
    const hit = expanderTargets(article)[0];
    return hit ? hit.target : null;
  }

  // React ignores a bare .click() on some controls; send the full sequence and
  // make sure the element is actually on screen when it happens.
  function press(el) {
    try {
      el.scrollIntoView({ block: "center", behavior: "instant" });
    } catch {
      /* ignore */
    }
    const r = el.getBoundingClientRect();
    const opts = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2,
    };
    try {
      el.click();
      el.dispatchEvent(new PointerEvent("pointerdown", opts));
      el.dispatchEvent(new MouseEvent("mousedown", opts));
      el.dispatchEvent(new PointerEvent("pointerup", opts));
      el.dispatchEvent(new MouseEvent("mouseup", opts));
      el.dispatchEvent(new MouseEvent("click", opts));
    } catch {
      /* ignore */
    }
  }

  // Longest common prefix is enough here: the text in front of the fold never
  // changes, so whatever follows it is what the press added.
  function insertion(after, prefixLen) {
    return after.slice(prefixLen, prefixLen + 100).replace(/\s+/g, " ");
  }

  async function fbExpand() {
    const d = state.diag || (state.diag = freshDiag());
    d.expandLog = d.expandLog || [];
    d.stuck = [];
    let clicked = 0;

    for (const article of topArticles()) {
      if (clicked >= 2) break;
      if (state.blocked.has(article) || state.expanded.has(article)) continue;
      const targets = expanderTargets(article);
      if (!targets.length) continue;

      const live = stripLabels(textOf(article)).length;
      if (!worthExpanding(stripLabels(textOf(article)))) continue;
      const dom = stripLabels(article.textContent || "").length;
      // Not really truncated: the DOM already has the text, CSS is hiding it.
      if (dom > live + 40) {
        state.expanded.add(article);
        continue;
      }

      const before = live;
      let last = targets[0];
      let how = "";
      for (const t of targets.slice(0, 3)) {
        last = t;
        press(t.target);
        how = t.visible ? "click" : "click-hidden";
        await sleep(250);
        if (stripLabels(textOf(article)).length > before) break;
        // Some Facebook controls answer to the keyboard only.
        try {
          t.target.focus();
        } catch {
          /* ignore */
        }
        for (const type of ["keydown", "keyup"]) {
          t.target.dispatchEvent(
            new KeyboardEvent(type, {
              key: "Enter",
              code: "Enter",
              keyCode: 13,
              which: 13,
              bubbles: true,
            }),
          );
        }
        how += "+enter";
        await sleep(350);
        if (stripLabels(textOf(article)).length > before) break;
        how += "-no";
      }
      await sleep(250);
      clicked++;

      const afterText = stripLabels(textOf(article));
      const after = afterText.length;
      d.expandLog.push({
        label: last.text,
        before,
        after,
        gain: after - before,
        how,
        // The characters that appeared. Shows whether the post body grew or a
        // comment under it did.
        inserted: insertion(afterText, before),
      });
      if (d.expandLog.length > 10) d.expandLog.shift();

      if (overlayOpen()) {
        closeOverlay();
        await sleep(400);
        if (overlayOpen()) closeOverlay();
        if (overlayOpen()) state.blocked.add(article);
        else state.expanded.add(article);
      } else if (after > before || !expanderIn(article)) {
        state.expanded.add(article);
      } else {
        // Keep one line per post that resisted, with enough detail to see why.
        const box = last.target.getBoundingClientRect();
        d.stuck.push({
          len: before,
          how,
          visible: !!last.visible,
          rect: `${Math.round(box.width)}x${Math.round(box.height)}`,
          html: last.target.outerHTML.slice(0, 120),
        });
        if (d.stuck.length > 3) d.stuck.shift();
      }
    }

    d.truncated = topArticles().filter((a) => expanderIn(a)).length;
    if (!clicked) {
      const n = topArticles().length;
      if (n) console.debug(`[AIjajai] ${n} posts on screen, no "See more" control matched`);
    }
    return clicked;
  }

  function fbScroll() {
    // Small steps: a big jump can skip posts that Facebook only mounts when
    // they approach the viewport.
    const step = window.innerHeight * (0.85 + Math.random() * 0.1);
    window.scrollBy({ top: Math.round(step), behavior: "instant" });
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
      if (!p.postId) continue;
      const prev = state.seen.get(p.postId);
      if (!prev) {
        state.seen.set(p.postId, p);
        fresh++;
        continue;
      }
      // A post keeps growing after "See more" is pressed and while comments
      // load. Keep the richest version so flush() can re-send the growth;
      // otherwise the worker only ever sees the collapsed preview.
      const text = (p.text || "").length >= (prev.text || "").length ? p.text : prev.text;
      const comments =
        (p.comments || []).length >= (prev.comments || []).length ? p.comments : prev.comments;
      if (text === prev.text && comments === prev.comments) continue;
      state.seen.set(p.postId, {
        ...prev,
        ...p,
        text,
        comments,
        images: (p.images || []).length ? p.images : prev.images,
        permalink: p.permalink || prev.permalink,
        timeText: p.timeText || prev.timeText,
        author: prev.author || p.author,
      });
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
    const d = state.diag || (state.diag = freshDiag());
    d.sentSample = batch.slice(0, 3).map((p) => ({
      id: p.postId,
      len: (p.text || "").length,
      text: (p.text || "").replace(/\s+/g, " ").slice(0, 220),
    }));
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
        diag: { ...(state.diag || freshDiag()), sent: state.sent.size, expanded: state.expanded.size, blocked: state.blocked.size },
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
    state.expanded.clear();
    state.blocked.clear();
    state.diag = freshDiag();
    // Start from the top: a scan launched at the bottom of the feed sees only
    // the tail and looks like it captured nothing.
    window.scrollTo({ top: 0, behavior: "instant" });
    closeOverlay();

    const startedAt = Date.now();
    let lastCount = 0;
    let lastHeight = 0;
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

      closeOverlay();
      if (ad.expand) await ad.expand();
      ad.scroll();
      await sleep(900 + Math.random() * 700);

      absorb(ad.harvest());
      await flush();
      await reportProgress();

      const count = state.seen.size;
      const height = document.body.scrollHeight;
      // Facebook keeps loading below the fold; growing the page is progress even
      // when no new post has been read yet.
      if (count === lastCount && height === lastHeight) idle++;
      else {
        idle = 0;
        lastCount = count;
        lastHeight = height;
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

  // Explains, element by element, why a post's expander was accepted or
  // rejected. This is the report to send when "See more" does nothing.
  function expanderCandidates(article) {
    const out = [];
    const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const raw = (n.nodeValue || "").trim();
      if (!raw || !/more|daugiau|versti/i.test(raw)) continue;
      const t = raw.replace(/^[.…»\s]+/, "");
      const target = clickableFor(n);
      const reasons = [];
      if (raw.length > 40) reasons.push(`text too long (${raw.length})`);
      if (!EXPAND_TEXT.test(t)) reasons.push("label does not match");
      if (!target) reasons.push("no element");
      else {
        if (target.closest("a[href]")) reasons.push("inside a link");
        if (target.querySelector("img, video, a[href]")) reasons.push("contains image/link");
      }
      out.push({
        ok: reasons.length === 0,
        reasons,
        text: raw.slice(0, 40),
        tag: target?.tagName.toLowerCase(),
        role: target?.getAttribute("role"),
        tab: target?.hasAttribute("tabindex"),
        aria: (target?.getAttribute("aria-label") || "").slice(0, 30),
        html: (target?.outerHTML || "").slice(0, 140),
      });
    }
    return out.slice(0, 12);
  }

  // Reads the page as it is right now, without needing a scan running.
  function liveReport() {
    const articles = [...document.querySelectorAll('div[role="article"]')];
    return {
      url: location.href,
      visibility: document.visibilityState,
      dialogs: document.querySelectorAll('div[role="dialog"]').length,
      feed: !!document.querySelector('div[role="feed"]'),
      bodyText: (document.body.innerText || "").length,
      scrollY: Math.round(window.scrollY),
      articles: articles.length,
      rows: articles.slice(0, 15).map((el, i) => {
        const text = stripLabels(textOf(el));
        return {
          i,
          nested: !!el.parentElement?.closest('div[role="article"]'),
          kids: el.querySelectorAll('div[role="article"]').length,
          action: hasActionBar(el),
          expander: !!expanderIn(el),
          len: text.length,
          dom: (el.textContent || "").length,
          truncated: !!expanderIn(el),
          expanderText: (expanderTargets(el)[0] || {}).text || "",
          head: text.slice(0, 50).replace(/\s+/g, " "),
          buttons: expanderCandidates(el),
        };
      }),
    };
  }

  window.__aijajaiDiag = liveReport;
  window.__aijajaiProbe = () => liveReport().rows;

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "gs-diag") {
      sendResponse({
        url: location.href,
        running: state.running,
        seen: state.seen.size,
        sent: state.sent.size,
        expanded: state.expanded.size,
        blocked: state.blocked.size,
        diag: state.diag || freshDiag(),
        now: liveReport(),
      });
      return false;
    }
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
