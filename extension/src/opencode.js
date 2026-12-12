// Minimal client for the local `opencode serve` instance (v2 API).
// Auth: HTTP Basic, username is always "opencode".

export const DEFAULT_SETTINGS = {
  serverUrl: "http://127.0.0.1:4096",
  password: "partytrick42",
  provider: "opencode-go",
  model: "deepseek-v4.1-flash",
  batch: 20,
};

function headers(settings) {
  return {
    "content-type": "application/json",
    authorization: "Basic " + btoa(`opencode:${settings.password}`),
  };
}

async function request(settings, path, { method = "GET", body, timeout = 180000 } = {}) {
  const url = settings.serverUrl.replace(/\/$/, "") + path;
  const res = await fetch(url, {
    method,
    headers: headers(settings),
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const msg = data?.message || data?._tag || text.slice(0, 200) || res.statusText;
    throw new Error(`opencode ${res.status}: ${msg}`);
  }
  return data;
}

export async function testConnection(settings) {
  const info = await request(settings, "/api/info", { timeout: 5000 });
  return info;
}

export async function createSession(settings, title) {
  const res = await request(settings, "/api/session", {
    method: "POST",
    body: {
      title,
      model: { providerID: settings.provider, id: settings.model },
      location: { directory: "/tmp/opencode" },
    },
    timeout: 20000,
  });
  const id = res?.data?.id;
  if (!id) throw new Error("opencode: session id missing");
  return id;
}

export async function sendPrompt(settings, sessionID, text) {
  return request(settings, `/api/session/${sessionID}/prompt`, {
    method: "POST",
    body: { text },
    timeout: 30000,
  });
}

export async function waitForSession(settings, sessionID) {
  try {
    await request(settings, `/api/experimental/session/${sessionID}/wait`, {
      method: "POST",
      body: {},
      timeout: 180000,
    });
    return;
  } catch {
    // Fall through to polling; the experimental endpoint may move.
  }
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    const messages = await getMessages(settings, sessionID);
    if (messages.some((m) => m.type === "idle")) return;
  }
  throw new Error("opencode: timeout waiting for reply");
}

export async function getMessages(settings, sessionID) {
  const res = await request(settings, `/api/session/${sessionID}/message?limit=20`, {
    timeout: 15000,
  });
  return res?.data || [];
}

export async function readReply(settings, sessionID) {
  const messages = await getMessages(settings, sessionID);
  const assistant = messages.find((m) => m.type === "assistant");
  if (!assistant) throw new Error("opencode: no assistant message");
  const text = (assistant.content || [])
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("");
  return { text, usage: assistant.tokens || null };
}

export async function deleteSession(settings, sessionID) {
  try {
    await request(settings, `/api/session/${sessionID}`, {
      method: "DELETE",
      timeout: 10000,
    });
  } catch {
    // Session cleanup is cosmetic; never fail a scan over it.
  }
}

// One full exchange: session -> prompt -> wait -> assistant text.
export async function ask(settings, text, title = "aijajai") {
  const sessionID = await createSession(settings, title);
  try {
    await sendPrompt(settings, sessionID, text);
    await waitForSession(settings, sessionID);
    return await readReply(settings, sessionID);
  } finally {
    deleteSession(settings, sessionID);
  }
}

export function parseJsonReply(text) {
  if (!text) throw new Error("empty model reply");
  let t = text.trim();
  t = t.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("model reply has no JSON object");
  return JSON.parse(t.slice(start, end + 1));
}
