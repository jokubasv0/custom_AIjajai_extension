// Live smoke test against the local opencode server.
// Usage: OPW='server-password' bun test/smoke.ts
import posts from "./sample-posts.json";
import { DEFAULT_SETTINGS, ask, parseJsonReply } from "../extension/src/opencode.js";
import { buildExtractPrompt, buildClassifyPrompt } from "../extension/src/prompts.js";

const settings = {
  ...DEFAULT_SETTINGS,
  password: process.env.OPW || "",
  model: process.env.MODEL || "deepseek-v4.1-flash",
};

const QUERY = "2 kambarių butas iki 600€, Žirmūnai arba Šnipiškės, ne agentūra";

const t0 = Date.now();
const { text: criteriaText } = await ask(settings, buildExtractPrompt(QUERY), "gs-criteria");
const criteria = parseJsonReply(criteriaText);
console.log("criteria:", JSON.stringify(criteria));

const t1 = Date.now();
const { text } = await ask(
  settings,
  buildClassifyPrompt({ query: QUERY, criteria, posts }),
  "gs-smoke"
);
const elapsed = ((Date.now() - t1) / 1000).toFixed(1);
const parsed = parseJsonReply(text);

const rows = parsed?.results || [];
console.log(`\n${rows.length}/${posts.length} results in ${elapsed}s\n`);

const byId = new Map(rows.map((r) => [String(r.id), r]));
for (const p of posts) {
  const r = byId.get(p.postId);
  if (!r) {
    console.log(`${p.postId}  MISSING`);
    continue;
  }
  console.log(
    `${p.postId}  ${r.fits ? "MATCH" : "  -  "}  ${String(r.price ?? "-").padStart(5)}€  ` +
      `${String(r.rooms ?? "-")}k  ${(r.district ?? "-").padEnd(12)} ${r.agency ? "AGENCY" : "      "}  ${r.reason}`
  );
}

const missing = posts.filter((p) => !byId.has(p.postId));
console.log(`\ntotal ${((Date.now() - t0) / 1000).toFixed(1)}s, missing: ${missing.length}`);
process.exit(missing.length ? 1 : 0);
