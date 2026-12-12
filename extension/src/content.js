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

  // Text that Facebook itself sent for the feed, captured in the page world.
  let netReport = null;
  let netPosts = [];
  window.addEventListener("message", (e) => {
    if (e.data?.source === "aijajai-net") {
      netReport = e.data;
      netPosts = e.data.posts || [];
    }
  });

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
      // "View more comments" sits above the author line and used to become the
      // post's author.
      .replace(
        /^\s*(?:(?:view more comments|view more replies|rodomi daugiau komentarų|žr\. daugiau komentarų|daugiau komentarų)\s*)+/i,
        "",
      )
      .replace(
        /(?:\s*(?:see more|see translation|daugiau|žr\. daugiau|versti|view more comments|view more replies))+\s*$/i,
        "",
      )
      .trim();
  }

  // Facebook's group feed mixes two kinds of article:
  //  - a post, whose action row is icon buttons with no text at all;
  //  - a comment, whose action row is the word "Reply" (and "Share").
  // The icons mark a post, the words mark a comment.
  const ICON_LABEL = /^(like|comment|share|send|patinka|komentuoti|dalintis|siųsti|bendrinti)\b/i;
  const WORD_LABEL = /^(reply|atsakyti|like|comment|share|send|patinka|komentuoti|dalintis|siųsti|bendrinti)\b/i;

  function actionKinds(el) {
    let icons = 0;
    let words = 0;
    for (const b of el.querySelectorAll('[role="button"], [role="link"]')) {
      const t = (b.textContent || "").trim().replace(/\s+/g, " ");
      const a = (b.getAttribute("aria-label") || "").trim();
      if (t && t.length <= 24 && WORD_LABEL.test(t)) words++;
      else if (!t && a && ICON_LABEL.test(a)) icons++;
    }
    return { icons, words };
  }

  function isPostArticle(el) {
    return actionKinds(el).icons >= 2;
  }

  function hasActionBar(el) {
    return isPostArticle(el);
  }

  // The post a comment belongs to: the nearest box above it that owns icon
  // buttons. Works whether Facebook nests comments inside the post or puts them
  // beside it as sibling articles.
  function postHostOf(el) {
    let cur = el;
    for (let i = 0; i < 8 && cur && cur !== document.body; i++, cur = cur.parentElement) {
      if (isPostArticle(cur)) return cur;
    }
    return null;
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

  // The group id sits in the URL: facebook.com/groups/<this>/...
  function groupIdFromUrl() {
    const m = location.pathname.match(/\/groups\/([^/?#]+)/);
    return m ? m[1] : "";
  }

  // Story ids arrive as base64 "S:_I<author>:VK:<post id>". The tail is the
  // post id, which is all a permalink needs.
  function postIdFromStory(id) {
    let raw = String(id || "");
    // Facebook ships these ids base64 encoded: UzpfST… decodes to
    // "S:_I<author>:VK:<post id>".
    if (!raw.includes(":")) {
      try {
        const b64 = raw.replace(/-/g, "+").replace(/_/g, "/");
        raw = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
      } catch {
        return "";
      }
    }
    const tail = raw.split(":").pop();
    return /^\d{6,}$/.test(tail) ? tail : "";
  }

  function fbHarvest() {
    if (netPosts.length >= 5) return netHarvest();
    return domHarvest();
  }

  // Reads only Facebook's own responses: complete text, real post ids, and no
  // comments mixed in.
  function netHarvest() {
    const d = state.diag || (state.diag = freshDiag());
    Object.assign(d, { at: Date.now(), source: "network" });

    const flat = (t) => (t || "").replace(/\s+/g, " ").trim();
    const gid = groupIdFromUrl();
    const mounted = [...document.querySelectorAll('div[role="article"]')].map((el) => ({
      text: flat(textOf(el)),
      head: firstLine(stripLabels(textOf(el))),
    }));

    const out = [];
    const ids = new Set();
    for (const n of netPosts) {
      if (!n?.text || n.comment) continue;
      const body = n.text.trim();
      if (body.length < 30) continue;
      const pid = postIdFromStory(n.id);
      const postId = pid || `n${hash(flat(body).slice(0, 200))}`;
      if (ids.has(postId)) continue;
      ids.add(postId);
      const probe = flat(body).slice(0, 45);
      const seenInFeed = mounted.find((m) => m.text.includes(probe));
      out.push({
        postId,
        author: seenInFeed ? seenInFeed.head : "",
        timeText: "",
        text: body.slice(0, 6000),
        comments: [],
        images: [],
        permalink: pid && gid ? `https://www.facebook.com/groups/${gid}/posts/${pid}/` : "",
      });
    }

    d.articles = document.querySelectorAll('div[role="article"]').length;
    d.posts = out.length;
    d.netOnly = true;
    d.netAdded = out.length;
    return out;
  }

  function domHarvest() {
    const out = [];
    const ids = new Set();
    const d = state.diag || (state.diag = freshDiag());
    Object.assign(d, { at: Date.now(), source: "page", posts: 0, comments: 0, containers: 0, short: 0, sponsored: 0, sample: [] });
    d.scrollY = Math.round(window.scrollY);
    d.height = document.body.scrollHeight;

    const articles = [...document.querySelectorAll('div[role="article"]')];
    d.articles = articles.length;

    const rows = articles.map((el) => {
      const nested = !!el.parentElement?.closest('div[role="article"]');
      const kind = actionKinds(el);
      return {
        el,
        nested,
        kind,
        kids: el.querySelectorAll('div[role="article"]').length,
        text: fullTextOf(el),
        post: kind.icons >= 2,
        comment: kind.icons === 0 && kind.words > 0,
      };
    });

    // Some layouts drop role=article entirely. Read the feed's own children.
    if (!rows.length) {
      const feed = document.querySelector('div[role="feed"]');
      for (const el of feed ? [...feed.children] : []) {
        const kind = actionKinds(el);
        rows.push({
          el,
          nested: false,
          kind,
          kids: el.querySelectorAll('div[role="article"]').length,
          text: stripLabels(textOf(el)),
          post: kind.icons >= 2,
          comment: kind.icons === 0 && kind.words > 0,
        });
      }
      d.articles = rows.length;
      d.feedFallback = true;
    }

    // Every post the page is showing: the article itself, or the box a comment
    // sits in when Facebook split the two apart.
    const hosts = [];
    const hostSet = new Set();
    const addHost = (el) => {
      if (!el || hostSet.has(el)) return;
      hostSet.add(el);
      hosts.push(el);
    };
    for (const r of rows) {
      if (r.post) addHost(r.el);
      else if (r.comment) {
        const host = postHostOf(r.el);
        if (host) addHost(host);
      }
    }

    const commentTexts = new Map();
    for (const r of rows) {
      if (!r.comment) continue;
      const host = r.post ? r.el : postHostOf(r.el);
      if (!host) continue;
      if (!commentTexts.has(host)) commentTexts.set(host, []);
      const t = r.text.slice(0, 900);
      if (t.length > 2) commentTexts.get(host).push(t);
      d.comments++;
    }

    for (const r of rows) {
      const head = r.text.slice(0, 60).replace(/\s+/g, " ");
      if (d.sample.length < 12) {
        d.sample.push({
          nested: r.nested,
          kids: r.kids,
          post: r.post,
          comment: r.comment,
          icons: r.kind.icons,
          words: r.kind.words,
          len: (r.el.innerText || "").trim().length,
          dom: (r.el.textContent || "").length,
          head,
        });
      }
    }

    for (const el of hosts) {
      const text = fullTextOf(el);
      if (text.length < 12) {
        d.short++;
        continue;
      }
      if (/^(sponsored|remiamas įrašas|pasiūlyta tau)/i.test(text)) {
        d.sponsored++;
        continue;
      }

      const post = {
        postId: postIdFor(el, text),
        author: firstLine(text),
        timeText: "",
        text: text.slice(0, 6000),
        comments: (commentTexts.get(el) || []).slice(0, 8),
        images: [...el.querySelectorAll('img[src*="scontent"]')].slice(0, 4).map((i) => i.src),
        permalink: permalinkFor(el),
      };
      if (!post.postId || ids.has(post.postId)) continue;
      ids.add(post.postId);

      const timeEl = el.querySelector('abbr, a[role="link"] span');
      post.timeText = (timeEl?.innerText || "").trim().slice(0, 30);
      d.foundComments = (d.foundComments || 0) + post.comments.length;

      d.posts++;
      out.push(post);
    }

    // Facebook sends the complete text of every post in its GraphQL responses,
    // folded or not. Prefer it over whatever the feed happens to be showing:
    // upgrade the posts we read from the page, and add the ones it never showed.
    const flat = (t) => (t || "").replace(/\s+/g, " ").trim();
    let upgraded = 0;
    let added = 0;
    for (const n of netPosts) {
      if (!n?.text || n.comment) continue;
      const body = flat(n.text);
      if (body.length < 30) continue;
      const probe = body.slice(0, 45);
      const hit = out.find((p) => flat(p.text).includes(probe));
      if (hit) {
        if (n.text.length > hit.text.length) {
          hit.text = n.text.slice(0, 6000);
          upgraded++;
        }
        continue;
      }
      out.push({
        postId: n.id ? `n${n.id}` : `n${hash(body.slice(0, 200))}`,
        author: firstLine(body),
        timeText: "",
        text: n.text.slice(0, 6000),
        comments: [],
        images: [],
        permalink: "",
      });
      added++;
    }
    d.netUpgraded = upgraded;
    d.netAdded = added;
    d.posts = out.length;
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

  // Comments are articles of their own inside the post. The first one marks
  // where the post ends and the comment section starts. Everything after it has
  // a "See more" of its own, and pressing that is what made every click open a
  // comment instead of the post.
  function firstNestedArticle(article) {
    for (const a of article.querySelectorAll('div[role="article"]')) {
      if (a !== article) return a;
    }
    return null;
  }

  function expanderTargets(article) {
    const out = [];
    const seen = new Set();
    const pressed = state.pressed || (state.pressed = new WeakSet());
    const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = (n.nodeValue || "").trim();
      if (!t || t.length > 40 || !EXPAND_TEXT.test(t)) continue;
      const target = clickableFor(n);
      if (!target || seen.has(target)) continue;
      if (pressed.has(target)) continue;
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
  function insertion(before, after) {
    let i = 0;
    while (i < before.length && i < after.length && before[i] === after[i]) i++;
    return after.slice(i, i + 100).replace(/\s+/g, " ");
  }

  async function fbExpand() {
    const d = state.diag || (state.diag = freshDiag());
    if (netPosts.length > 5) {
      d.expandingSkipped = "full text comes from the network";
      return 0;
    }
    d.expandLog = d.expandLog || [];
    d.stuck = [];
    let clicked = 0;

    for (const article of topArticles()) {
      if (clicked >= 6) break;
      if (state.blocked.has(article) || state.expanded.has(article)) continue;
      const targets = expanderTargets(article);
      if (!targets.length) continue;

      const live = stripLabels(textOf(article)).length;
      const dom = stripLabels(article.textContent || "").length;
      // Not really truncated: the DOM already has the text, CSS is hiding it.
      if (dom > live + 40) {
        state.expanded.add(article);
        continue;
      }

      const beforeText = stripLabels(textOf(article));
      const before = beforeText.length;
      const pressed = state.pressed || (state.pressed = new WeakSet());
      for (const t of targets) pressed.add(t.target);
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
        inserted: insertion(beforeText, afterText),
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
        diag: {
          ...(state.diag || freshDiag()),
          sent: state.sent.size,
          expanded: state.expanded.size,
          blocked: state.blocked.size,
          live: liveReport(),
        },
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
      await sleep(1200 + Math.random() * 1400);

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
      // What the feed really contains, child by child. This is the map to look
      // at when posts are not being recognised.
      feedChildren: (() => {
        const feed = document.querySelector('div[role="feed"]');
        if (!feed) return [];
        return [...feed.children].slice(0, 14).map((el, i) => {
          const t = (el.innerText || el.textContent || "").trim();
          return {
            i,
            tag: el.tagName.toLowerCase(),
            role: el.getAttribute("role"),
            kids: el.children.length,
            articles: el.querySelectorAll('div[role="article"]').length,
            kinds: actionKinds(el),
            len: t.length,
            head: t.slice(0, 70).replace(/\s+/g, " "),
          };
        });
      })(),
      bodyText: (document.body.innerText || "").length,
      scrollY: Math.round(window.scrollY),
      articles: articles.length,
      net: netReport,
      rows: articles.slice(0, 15).map((el, i) => {
        const text = stripLabels(textOf(el));
        return {
          i,
          nested: !!el.parentElement?.closest('div[role="article"]'),
          kids: el.querySelectorAll('div[role="article"]').length,
          action: hasActionBar(el),
          post: isPostArticle(el),
          kinds: actionKinds(el),
          expander: !!expanderIn(el),
          len: text.length,
          dom: (el.textContent || "").length,
          truncated: !!expanderIn(el),
          expanderText: (expanderTargets(el)[0] || {}).text || "",
          head: text.slice(0, 50).replace(/\s+/g, " "),
          buttons: expanderCandidates(el),
          parents: (() => {
            const out = [];
            let cur = el.parentElement;
            for (let i = 0; i < 4 && cur; i++, cur = cur.parentElement) {
              out.push(`${cur.tagName.toLowerCase()}${cur.getAttribute("role") ? "[" + cur.getAttribute("role") + "]" : ""}`);
            }
            return out;
          })(),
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
