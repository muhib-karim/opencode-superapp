#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  KIT,
  SECRET_PATTERNS,
  getRegistryIndex,
  listStacks,
  loadConfigSchema,
  loadRegistry,
  loadSchema,
  missingEnvFor,
  projectEntry,
  redactSecrets,
  resolveStacksFromKit,
  sameJson,
  scanSecretsText,
  stackIds,
  validateKit,
  validateKitJs,
  validateRegistryBulk,
} from "../scripts/lib/registry.mjs";
import { loadNativeEngine, resetNativeEngineCache } from "../scripts/lib/native.mjs";

// Exact legacy uncached draft-07 schema check (before WeakMap compiled RegExp cache)
function legacyValidateSchema(value, schema, path = "$") {
  const errors = [];
  const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
  function check(v, s, p) {
    if (s.type !== undefined) {
      const ts = [].concat(s.type);
      const act = typeOf(v);
      if (!ts.some((t) => act === t || (t === "number" && act === "integer"))) {
        errors.push(`${p}: bad type`);
        return;
      }
    }
    if (s.enum && !s.enum.some((e) => JSON.stringify(e) === JSON.stringify(v))) errors.push(`${p}: enum`);
    if (Object.hasOwn(s, "const") && JSON.stringify(s.const) !== JSON.stringify(v)) errors.push(`${p}: const`);
    if (typeof v === "string") {
      if (s.minLength !== undefined && v.length < s.minLength) errors.push(`${p}: minLength`);
      if (s.pattern !== undefined && !new RegExp(s.pattern).test(v)) errors.push(`${p}: pattern`);
    }
    if (Array.isArray(v)) {
      if (s.minItems !== undefined && v.length < s.minItems) errors.push(`${p}: minItems`);
      if (s.uniqueItems) {
        const seen = new Set();
        v.forEach((it, i) => {
          const k = JSON.stringify(it);
          if (seen.has(k)) errors.push(`${p}[${i}]`);
          seen.add(k);
        });
      }
      if (s.items) v.forEach((it, i) => check(it, s.items, `${p}[${i}]`));
    }
    if (isObj(v)) {
      for (const k of s.required || []) if (!Object.hasOwn(v, k)) errors.push(`${p}: req ${k}`);
      const keys = Object.keys(v);
      if (s.minProperties !== undefined && keys.length < s.minProperties) errors.push(`${p}: minProps`);
      const props = s.properties || {};
      for (const k of keys) {
        if (s.propertyNames) check(k, s.propertyNames, `${p}{${k}}`);
        if (Object.hasOwn(props, k)) check(v[k], props[k], `${p}.${k}`);
        else if (s.additionalProperties === false) errors.push(`${p}: extra ${k}`);
        else if (isObj(s.additionalProperties)) check(v[k], s.additionalProperties, `${p}.${k}`);
      }
    }
  }
  check(value, schema, path);
  return errors;
}

function legacyValidateKit(kit) {
  const regSchema = loadSchema(kit);
  const cfgSchema = loadConfigSchema(kit);
  const reg = loadRegistry(kit);
  const errors = legacyValidateSchema(reg, regSchema, "registry");
  const regText = readFileSync(resolve(kit, "registry.json"), "utf8");
  for (const [, re] of SECRET_PATTERNS) if (re.test(regText)) errors.push("secret");
  const byId = new Map(reg.map((r) => [r.id, r]));
  for (const r of byId.values()) {
    const p = resolve(kit, "templates", `${r.id}.json`);
    if (!existsSync(p)) continue;
    const raw = readFileSync(p, "utf8");
    for (const [, re] of SECRET_PATTERNS) if (re.test(raw)) errors.push("secret");
    const tpl = JSON.parse(raw);
    errors.push(...legacyValidateSchema(tpl, cfgSchema, r.id));
    sameJson(tpl.mcp[r.id], projectEntry(r));
  }
  for (const f of readdirSync(resolve(kit, "stacks")).filter((x) => x.endsWith(".json"))) {
    const raw = readFileSync(resolve(kit, "stacks", f), "utf8");
    for (const [, re] of SECRET_PATTERNS) if (re.test(raw)) errors.push("secret");
    errors.push(...legacyValidateSchema(JSON.parse(raw), cfgSchema, f));
  }
  return errors;
}

function legacyMissingEnvFor(registry, ids) {
  const out = new Map();
  for (const id of ids) {
    const e = registry.find((r) => r.id === id);
    for (const v of e?.envVars || []) if (v.required) out.set(v.name, v.desc);
  }
  return [...out.entries()];
}

function bench(iters, fn) {
  for (let i = 0; i < Math.min(3, iters); i++) fn();
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) fn();
  const totalMs = performance.now() - t0;
  return { totalMs, avgMs: totalMs / iters };
}

async function main() {
  process.env.OPENCODE_SUPERAPP_ENGINE = "auto";
  resetNativeEngineCache();
  const native = loadNativeEngine();
  if (!native) {
    console.error("Rust native engine not built. Run `npm run build:rust` first.");
    process.exit(1);
  }

  const registry = loadRegistry();
  const schema = loadSchema();
  const allStackNames = listStacks();

  // 1. Full kit validation (52 servers, 52 templates, 7 stacks, schema + secrets)
  const kitLegacy = bench(15, () => legacyValidateKit(KIT));
  process.env.OPENCODE_SUPERAPP_ENGINE = "js";
  resetNativeEngineCache();
  const kitOptJs = bench(15, () => validateKitJs(KIT));
  process.env.OPENCODE_SUPERAPP_ENGINE = "rust";
  resetNativeEngineCache();
  const kitRust = bench(30, () => validateKit(KIT));

  // 2. Bulk registry schema + rule validation (2,000 entries)
  const BULK_N = 2000;
  const bulkEntries = Array.from({ length: BULK_N }, (_, i) => ({
    ...registry[i % registry.length],
    id: `srv-${i}`,
    toolsPrefix: `srv-${i}_*`,
  }));
  const bulkEntriesJson = JSON.stringify(bulkEntries);
  const schemaJson = JSON.stringify(schema);
  const bulkLegacy = bench(8, () => legacyValidateSchema(bulkEntries, schema, "registry"));
  process.env.OPENCODE_SUPERAPP_ENGINE = "js";
  resetNativeEngineCache();
  const bulkOptJs = bench(10, () => validateRegistryBulk(bulkEntries, schema));
  const bulkRust = bench(20, () => JSON.parse(native.validateRegistryBulkJson(bulkEntriesJson, schemaJson)));

  // 3. Multi-pattern secret-leak scan + single-pass redaction on 2 MB payload (12 patterns)
  const fakeTokA = "ghp" + "_" + "a".repeat(36);
  const fakeTokB = "AKIA" + "B".repeat(16);
  const fakeTokC = "npm" + "_" + "c".repeat(36);
  const line = `{"id":"srv","url":"https://example.com","env":{"A":"{env:FOO}","DESC":"normal text without secrets"}}\n`;
  const bigPayload = (line.repeat(180) + `leak=${fakeTokA} ${fakeTokB} ${fakeTokC}\n`).repeat(110);
  process.env.OPENCODE_SUPERAPP_ENGINE = "js";
  resetNativeEngineCache();
  const secJs = bench(10, () => {
    scanSecretsText(bigPayload);
    return redactSecrets(bigPayload);
  });
  process.env.OPENCODE_SUPERAPP_ENGINE = "rust";
  resetNativeEngineCache();
  const secRust = bench(20, () => {
    scanSecretsText(bigPayload);
    return redactSecrets(bigPayload);
  });

  // 4. Disk-to-plan stack resolution across all 7 stacks (read + deduplicate + env + OAuth)
  process.env.OPENCODE_SUPERAPP_ENGINE = "js";
  resetNativeEngineCache();
  const stackJs = bench(50, () => resolveStacksFromKit(allStackNames, KIT));
  process.env.OPENCODE_SUPERAPP_ENGINE = "rust";
  resetNativeEngineCache();
  const stackRust = bench(100, () => resolveStacksFromKit(allStackNames, KIT));

  // 5. O(1) indexed server lookup vs legacy O(N*M) linear scan (500 calls x 52 servers)
  const allIds = registry.map((r) => r.id);
  getRegistryIndex(registry);
  const idxLegacy = bench(200, () => legacyMissingEnvFor(registry, allIds));
  const idxOpt = bench(200, () => missingEnvFor(registry, allIds));

  const rows = [
    {
      workload: "validateKit (52 servers, 52 templates, 7 stacks, secrets)",
      legacyMs: kitLegacy.avgMs,
      optJsMs: kitOptJs.avgMs,
      rustMs: kitRust.avgMs,
      speedupVsLegacy: kitLegacy.avgMs / kitRust.avgMs,
      speedupVsOptJs: kitOptJs.avgMs / kitRust.avgMs,
    },
    {
      workload: `Bulk registry schema + rules (${BULK_N} entries)`,
      legacyMs: bulkLegacy.avgMs,
      optJsMs: bulkOptJs.avgMs,
      rustMs: bulkRust.avgMs,
      speedupVsLegacy: bulkLegacy.avgMs / bulkRust.avgMs,
      speedupVsOptJs: bulkOptJs.avgMs / bulkRust.avgMs,
    },
    {
      workload: `Secret-leak scan + redaction (${(bigPayload.length / (1024 * 1024)).toFixed(1)} MB, 12 patterns)`,
      legacyMs: secJs.avgMs,
      optJsMs: secJs.avgMs,
      rustMs: secRust.avgMs,
      speedupVsLegacy: secJs.avgMs / secRust.avgMs,
      speedupVsOptJs: secJs.avgMs / secRust.avgMs,
    },
    {
      workload: "Disk-to-plan stack resolution (all 7 stacks + env/OAuth)",
      legacyMs: stackJs.avgMs,
      optJsMs: stackJs.avgMs,
      rustMs: stackRust.avgMs,
      speedupVsLegacy: stackJs.avgMs / stackRust.avgMs,
      speedupVsOptJs: stackJs.avgMs / stackRust.avgMs,
    },
    {
      workload: "O(1) WeakMap index vs O(N*M) linear missingEnvFor (52 ids)",
      legacyMs: idxLegacy.avgMs,
      optJsMs: idxOpt.avgMs,
      rustMs: idxOpt.avgMs,
      speedupVsLegacy: idxLegacy.avgMs / idxOpt.avgMs,
      speedupVsOptJs: 1.0,
    },
  ];

  console.log(JSON.stringify({ payloadBytes: bigPayload.length, bulkEntries: BULK_N, rows }, null, 2));
  console.log("\n| Workload | Legacy JS (ms) | Opt JS (ms) | Rust N-API (ms) | Speedup vs Legacy | Speedup vs Opt JS |");
  console.log("|---|---:|---:|---:|---:|---:|");
  for (const r of rows) {
    console.log(
      `| ${r.workload} | ${r.legacyMs.toFixed(3)} | ${r.optJsMs.toFixed(3)} | ${r.rustMs.toFixed(3)} | ${r.speedupVsLegacy.toFixed(2)}x | ${r.speedupVsOptJs.toFixed(2)}x |`,
    );
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
