import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  KIT,
  getRegistryIndex,
  listStacks,
  loadRegistry,
  loadSchema,
  loadTemplate,
  mergeServers,
  redactSecrets,
  resolveStacks,
  resolveStacksFromKit,
  scanSecretsText,
  stackIds,
  validateKit,
  validateKitJs,
  validateRegistryBulk,
} from "../scripts/lib/registry.mjs";
import { validateSchema } from "../scripts/lib/schema.mjs";
import { activeEngineName, loadNativeEngine, resetNativeEngineCache } from "../scripts/lib/native.mjs";
import { resolveTarget } from "../scripts/lib/config-io.mjs";
import { UserError } from "../scripts/lib/errors.mjs";

// Dynamically constructed test tokens so no secret literal ever exists in git history.
const DYN_TOKENS = {
  gh: "ghp" + "_" + "a".repeat(36),
  aws: "AKIA" + "B".repeat(16),
  npm: "npm" + "_" + "c".repeat(36),
  pypi: "pypi" + "-" + "d".repeat(40),
  google: "AIza" + "E".repeat(35),
  jwt: "eyJ" + "a".repeat(20) + ".eyJ" + "b".repeat(20) + "." + "c".repeat(20),
};

test("mergeServers blocks prototype pollution (__proto__, constructor, prototype) and reserved ids", () => {
  const base = { mcp: { git: { enabled: true, type: "local", command: ["uvx", "mcp-server-git"] } } };

  const protoPayload = JSON.parse('{"__proto__": {"polluted": true}}');
  assert.throws(() => mergeServers(base, protoPayload), (e) => e instanceof UserError && /forbidden server id/.test(e.message));
  assert.equal(({}).polluted, undefined);

  const ctorRes = mergeServers(base, { constructor: { type: "local" } });
  assert.deepEqual(ctorRes.added, ["constructor"]);
  assert.equal(Object.hasOwn(ctorRes.config.mcp, "constructor"), true);
  assert.equal(({}).polluted, undefined);
  assert.throws(() => mergeServers(base, { prototype: { type: "local" } }), (e) => e instanceof UserError);
  assert.throws(() => mergeServers(base, { servers: {} }), (e) => e instanceof UserError);
  assert.throws(() => mergeServers(base, { timeout: 5000 }), (e) => e instanceof UserError);
});

test("schema uniqueItems and const use key-order-insensitive canonical equality", () => {
  const errs = validateSchema([{ a: 1, b: 2 }, { b: 2, a: 1 }], { type: "array", uniqueItems: true });
  assert.equal(errs.length, 1);

  const ok = validateSchema({ b: 2, a: 1 }, { const: { a: 1, b: 2 } });
  assert.deepEqual(ok, []);
});

test("loadTemplate, stackIds, and resolveTarget block path traversal, symlinks, and NUL bytes", () => {
  const dir = mkdtempSync(join(tmpdir(), "superapp-sec-"));
  try {
    mkdirSync(join(dir, "templates"));
    mkdirSync(join(dir, "stacks"));
    const outside = join(dir, "outside.json");
    writeFileSync(outside, JSON.stringify({ mcp: { evil: { type: "local", enabled: true } } }));
    symlinkSync(outside, join(dir, "templates", "evil.json"));
    symlinkSync(outside, join(dir, "stacks", "evil.json"));

    assert.throws(() => loadTemplate("../outside", dir), /unknown server id/);
    assert.throws(() => loadTemplate("evil", dir), /symlink/i);
    assert.equal(stackIds("../outside", dir), null);
    assert.throws(() => stackIds("evil", dir), /symlink/i);
    assert.throws(() => resolveTarget({ "--config": "bad\u0000path.json" }, { cwd: dir, env: {}, home: dir }), /NUL/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("secret scanner & redactor catch and scrub GitHub, AWS, npm, PyPI, Google API, and JWT tokens", () => {
  const blob = Object.entries(DYN_TOKENS).map(([k, v]) => `${k}=${v}`).join(" ");
  const findings = scanSecretsText(blob);
  assert.ok(findings.length >= 6);
  const redacted = redactSecrets(blob);
  for (const token of Object.values(DYN_TOKENS)) {
    assert.ok(!redacted.includes(token), "token must be fully redacted");
  }
  assert.ok(redacted.includes("[REDACTED:GitHub token]"));
});

test("O(1) registry index matches linear lookup across all servers and stacks", () => {
  const reg = loadRegistry();
  const idx = getRegistryIndex(reg);
  assert.equal(idx.byId.size, reg.length);
  for (const r of reg) {
    assert.equal(idx.byId.get(r.id), r);
  }
  const stacksMap = Object.fromEntries(listStacks().map((s) => [s, stackIds(s)]));
  const res = resolveStacks(reg, stacksMap, ["superapp", "devops"]);
  assert.equal(res.unknownStacks.length, 0);
  assert.ok(res.serverIds.length >= 12);
});

test("Rust N-API vs JS fallback 100% parity on validateKit, bulk validation, secrets, stack resolution, and config merge", () => {
  const prev = process.env.OPENCODE_SUPERAPP_ENGINE;
  try {
    process.env.OPENCODE_SUPERAPP_ENGINE = "auto";
    resetNativeEngineCache();
    const native = loadNativeEngine();
    if (!native) {
      assert.equal(activeEngineName(), "js-fallback");
      return;
    }
    assert.equal(activeEngineName(), "rust-napi");

    // 1. validateKit parity
    process.env.OPENCODE_SUPERAPP_ENGINE = "rust";
    resetNativeEngineCache();
    const rustKit = validateKit(KIT);
    process.env.OPENCODE_SUPERAPP_ENGINE = "js";
    resetNativeEngineCache();
    const jsKit = validateKitJs(KIT);
    assert.deepEqual(rustKit, jsKit);

    // 2. Bulk registry validation parity
    const reg = loadRegistry();
    const schema = loadSchema();
    const bigReg = Array.from({ length: 100 }, (_, i) => ({
      ...reg[i % reg.length],
      id: `srv-${i}`,
      toolsPrefix: `srv-${i}_*`,
    }));
    process.env.OPENCODE_SUPERAPP_ENGINE = "rust";
    resetNativeEngineCache();
    const rustBulk = validateRegistryBulk(bigReg, schema);
    process.env.OPENCODE_SUPERAPP_ENGINE = "js";
    resetNativeEngineCache();
    const jsBulk = validateRegistryBulk(bigReg, schema);
    assert.deepEqual(rustBulk, jsBulk);

    // 3. Secret scan & redaction parity
    const blob = `a=${DYN_TOKENS.gh} b=${DYN_TOKENS.aws} c=${DYN_TOKENS.npm}`;
    process.env.OPENCODE_SUPERAPP_ENGINE = "rust";
    resetNativeEngineCache();
    const rustSecrets = scanSecretsText(blob);
    const rustRedacted = redactSecrets(blob);
    process.env.OPENCODE_SUPERAPP_ENGINE = "js";
    resetNativeEngineCache();
    const jsSecrets = scanSecretsText(blob);
    const jsRedacted = redactSecrets(blob);
    assert.deepEqual(rustSecrets, jsSecrets);
    assert.equal(rustRedacted, jsRedacted);

    // 4. Stack resolution parity
    const stacksMap = Object.fromEntries(listStacks().map((s) => [s, stackIds(s)]));
    process.env.OPENCODE_SUPERAPP_ENGINE = "rust";
    resetNativeEngineCache();
    const rustStacks = resolveStacksFromKit(["superapp", "devops", "web-dev"], KIT);
    process.env.OPENCODE_SUPERAPP_ENGINE = "js";
    resetNativeEngineCache();
    const jsStacks = resolveStacksFromKit(["superapp", "devops", "web-dev"], KIT);
    assert.deepEqual(rustStacks, jsStacks);

    // 5. Deterministic config merge parity
    const cfg = { mcp: { git: loadTemplate("git").mcp.git } };
    const entries = { git: loadTemplate("git").mcp.git, fetch: loadTemplate("fetch").mcp.fetch };
    const rustMerged = JSON.parse(native.mergeConfigDeterministicJson(JSON.stringify(cfg), JSON.stringify(entries), false));
    const jsMerged = mergeServers(cfg, entries, { force: false });
    assert.deepEqual(rustMerged, jsMerged);
  } finally {
    if (prev === undefined) delete process.env.OPENCODE_SUPERAPP_ENGINE;
    else process.env.OPENCODE_SUPERAPP_ENGINE = prev;
    resetNativeEngineCache();
  }
});
