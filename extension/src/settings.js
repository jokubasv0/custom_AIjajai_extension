import { DEFAULT_SETTINGS, testConnection } from "./opencode.js";

const $ = (id) => document.getElementById(id);

(async () => {
  const { settings } = await chrome.storage.local.get("settings");
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  $("serverUrl").value = s.serverUrl;
  $("password").value = s.password || "";
  $("provider").value = s.provider;
  $("model").value = s.model;
  $("batch").value = s.batch;

  $("save").addEventListener("click", save);
  $("test").addEventListener("click", test);
})();

function read() {
  return {
    serverUrl: $("serverUrl").value.trim() || DEFAULT_SETTINGS.serverUrl,
    password: $("password").value.trim(),
    provider: $("provider").value.trim() || DEFAULT_SETTINGS.provider,
    model: $("model").value.trim() || DEFAULT_SETTINGS.model,
    batch: Math.max(5, Math.min(60, Number($("batch").value) || DEFAULT_SETTINGS.batch)),
  };
}

async function save() {
  const settings = read();
  await chrome.storage.local.set({ settings });
  setStatus("Saved.", "ok");
}

async function test() {
  setStatus("Connecting...");
  const settings = read();
  try {
    await ensureOriginPermission(settings.serverUrl);
    const info = await testConnection(settings);
    setStatus(`Working · opencode ${info.version || ""}`, "ok");
  } catch (e) {
    setStatus(String(e?.message || e), "error");
  }
}

// Remote servers (tunnels, other machines) need a runtime host permission
// because only localhost and Facebook are declared in the manifest.
async function ensureOriginPermission(serverUrl) {
  let origin;
  try {
    origin = new URL(serverUrl).origin;
  } catch {
    throw new Error("Server URL is not a valid URL.");
  }
  const pattern = `${origin}/*`;
  const has = await chrome.permissions.contains({ origins: [pattern] });
  if (has) return;
  const granted = await chrome.permissions.request({ origins: [pattern] });
  if (!granted) throw new Error(`Permission denied for ${origin}`);
}

function setStatus(text, kind = "") {
  const el = $("status");
  el.textContent = text;
  el.className = kind;
}
