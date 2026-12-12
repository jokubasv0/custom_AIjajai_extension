// Runs in the page's own JavaScript world, before any of Facebook's scripts.
// Facebook's GraphQL responses carry the post text; whether the feed shows it
// folded is a display decision. Reading it here avoids clicking "See more"
// altogether. Nothing is sent anywhere: the report only reaches the content
// script through a window message, and is used for diagnostics.
(() => {
  if (window.__aijajaiNetHook) return;
  window.__aijajaiNetHook = true;

  const texts = new Map();
  let requests = 0;

  // Where in the response the text was found tells us whether it is a post or a
  // comment: comments live under feedback / comment_rendering_instance.
  function collect(node, depth, path) {
    if (!node || typeof node !== "object" || depth > 30) return;
    const m = node.message;
    if (m && typeof m === "object" && typeof m.text === "string" && m.text.length > 30) {
      if (!texts.has(m.text)) {
        texts.set(m.text, {
          text: m.text,
          path: path.slice(-150),
          comment: /comment|feedback|repl/i.test(path),
          id: node.id || node.post_id || null,
        });
      }
    }
    for (const key in node) {
      try {
        collect(node[key], depth + 1, `${path}/${key}`);
      } catch {
        /* ignore */
      }
    }
  }

  let lastSent = 0;
  function report(force = false) {
    const now = Date.now();
    if (!force && now - lastSent < 1500) return;
    lastSent = now;
    const all = [...texts.values()];
    const posts = all.slice(-120).map((p) => ({
      text: p.text.slice(0, 6000),
      comment: p.comment,
      id: p.id,
      path: p.path,
    }));
    window.postMessage(
      {
        source: "aijajai-net",
        requests,
        count: all.length,
        posts,
        comments: posts.filter((p) => p.comment).length,
        samples: all.slice(-4).map((p) => p.text.replace(/\s+/g, " ").slice(0, 200)),
      },
      "*",
    );
  }

  function handleLine(line) {
    const t = line.trim();
    if (!t.startsWith("{")) return;
    let parsed;
    try {
      parsed = JSON.parse(t);
    } catch {
      return;
    }
    collect(parsed, 0, "");
  }

  function handle(body) {
    if (typeof body !== "string" || body.length < 50) return;
    requests++;
    // Facebook also answers with one JSON object per line.
    for (const line of body.split("\n")) handleLine(line);
    report();
  }

  const origFetch = window.fetch;
  window.fetch = async function (...args) {
    const res = await origFetch.apply(this, args);
    try {
      const url = typeof args[0] === "string" ? args[0] : args[0]?.url || "";
      if (url.includes("/api/graphql")) {
        res
          .clone()
          .text()
          .then(handle)
          .catch(() => {});
      }
    } catch {
      /* ignore */
    }
    return res;
  };

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__aijajaiUrl = typeof url === "string" ? url : "";
    return origOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    try {
      if ((this.__aijajaiUrl || "").includes("/api/graphql")) {
        this.addEventListener("load", () => handle(this.responseText));
      }
    } catch {
      /* ignore */
    }
    return origSend.apply(this, args);
  };

  report(true);
  setInterval(() => report(true), 4000);
})();
