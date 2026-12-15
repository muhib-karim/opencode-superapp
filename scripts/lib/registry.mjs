// registry.mjs — pure helpers shared by mcp-manager.mjs and validate.mjs (no I/O side effects
// beyond reading kit files). Accelerates heavy validation, secret scanning, stack resolution,
// and deterministic config merging via optional Rust N-API (`rust/superapp-fast`) with 100%
// parity zero-dependency JS fallback.
import { lstatSync, readFileSync, readdirSync, existsSync, realpathSync } from "node:fs";
import { resolve, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { validateSchema } from "./schema.mjs";
import { UserError } from "./errors.mjs";
import { loadNativeEngine } from "./native.mjs";

export const KIT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const CONFIG_SCHEMA_URL = "https://opencode.ai/config.json";

// Keys OpenCode itself owns directly under "mcp"; a server must not be called either.
export const RESERVED_IDS = ["servers", "timeout"];
export const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", ...RESERVED_IDS]);

// Token-shaped literals. Every pattern needs a realistic tail, so prose such as
// "ghp_ token with repo scope" in a description is not flagged.
export const SECRET_PATTERNS = [
  ["GitHub token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/],
  ["GitHub fine-grained token", /\bgithub_pat_[A-Za-z0-9_]{20,}/],
  ["Slack token", /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/],
  ["AWS access key id", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["Stripe live key", /\b(?:sk|rk)_live_[A-Za-z0-9]{10,}/],
  ["sk- API key", /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/],
  ["GitLab token", /\bglpat-[A-Za-z0-9_-]{20,}/],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["npm token", /\bnpm_[A-Za-z0-9]{30,}/],
  ["PyPI token", /\bpypi-[A-Za-z0-9_-]{32,}/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["JWT token", /\beyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\b/],
];

const CREDENTIAL_NAME = /TOKEN|KEY|SECRET|PASS|AUTH|CREDENTIAL/i;
const SHELL_PLACEHOLDER = /\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%/;
const ENV_PLACEHOLDER = /\{env:([^}]*)\}/g;
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
export const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function canon(v) {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (isPlainObject(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
export const sameJson = (a, b) => canon(a) === canon(b);

export function loadRegistry(kit = KIT) { return readJson(resolve(kit, "registry.json")); }
export function loadSchema(kit = KIT) { return readJson(resolve(kit, "schema", "registry.schema.json")); }
export function loadConfigSchema(kit = KIT) { return readJson(resolve(kit, "schema", "config.schema.json")); }

// WeakMap-cached O(1) registry index: server-by-id map + pre-lowercased search text.
const REGISTRY_INDEX_CACHE = new WeakMap();

export function getRegistryIndex(registry) {
  const hit = REGISTRY_INDEX_CACHE.get(registry);
  if (hit) return hit;
  const byId = new Map();
  const byStack = new Map();
  const searchRows = new Array(registry.length);
  for (let i = 0; i < registry.length; i++) {
    const r = registry[i];
    if (r && typeof r.id === "string") byId.set(r.id, r);
    const stacks = Array.isArray(r?.stacks) ? r.stacks : [];
    for (let s = 0; s < stacks.length; s++) {
      let set = byStack.get(stacks[s]);
      if (!set) { set = new Set(); byStack.set(stacks[s], set); }
      set.add(r.id);
    }
    searchRows[i] = {
      entry: r,
      haystack: [r?.id, r?.title, r?.description, r?.category, stacks.join(" ")].join(" ").toLowerCase(),
    };
  }
  const idx = { byId, byStack, searchRows };
  REGISTRY_INDEX_CACHE.set(registry, idx);
  return idx;
}

function assertContainedRegularFile(baseDir, filePath, label) {
  const canonicalBase = realpathSync(baseDir);
  const resolved = resolve(canonicalBase, filePath);
  if (!resolved.startsWith(canonicalBase + sep)) {
    throw new Error(`path traversal rejected for ${label}`);
  }
  const lst = lstatSync(resolved);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`refusing to read symlink or non-regular file for ${label}`);
  }
  return resolved;
}

export function listStacks(kit = KIT) {
  return readdirSync(resolve(kit, "stacks")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();
}

export function stackIds(name, kit = KIT) {
  if (!ID_PATTERN.test(String(name))) return null;
  const stacksDir = resolve(kit, "stacks");
  const p = resolve(stacksDir, `${name}.json`);
  if (!existsSync(p)) return null;
  const safe = assertContainedRegularFile(stacksDir, `${name}.json`, `stacks/${name}.json`);
  return Object.keys(readJson(safe).mcp || {});
}

export function loadTemplate(id, kit = KIT) {
  const templatesDir = resolve(kit, "templates");
  const p = resolve(templatesDir, `${id}.json`);
  if (!ID_PATTERN.test(String(id)) || !existsSync(p)) throw new Error(`unknown server id: ${id} (no templates/${id}.json)`);
  const safe = assertContainedRegularFile(templatesDir, `${id}.json`, `templates/${id}.json`);
  return readJson(safe);
}

export function searchRegistry(registry, query) {
  const q = String(query).toLowerCase();
  const { searchRows } = getRegistryIndex(registry);
  const out = [];
  for (let i = 0; i < searchRows.length; i++) {
    if (searchRows[i].haystack.includes(q)) out.push(searchRows[i].entry);
  }
  return out;
}

// O(M) required env vars (deduplicated, first-seen order) using O(1) registry index.
export function missingEnvFor(registry, ids) {
  const { byId } = getRegistryIndex(registry);
  const out = new Map();
  for (const id of ids) {
    const e = byId.get(id);
    for (const v of e?.envVars || []) if (v.required) out.set(v.name, v.desc);
  }
  return [...out.entries()];
}

export function scanSecretsText(text) {
  const str = String(text ?? "");
  const native = loadNativeEngine();
  if (native) return JSON.parse(native.scanSecretsJson(str));
  const findings = [];
  for (const [kind, re] of SECRET_PATTERNS) {
    const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
    let m;
    while ((m = g.exec(str)) !== null) {
      findings.push({ kind, start: m.index, end: m.index + m[0].length });
    }
  }
  findings.sort((a, b) => a.start - b.start || a.end - b.end);
  return findings;
}

export function redactSecrets(text) {
  const str = String(text ?? "");
  const native = loadNativeEngine();
  if (native) return native.redactSecretsText(str);
  let out = str;
  for (const [kind, re] of SECRET_PATTERNS) {
    const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
    out = out.replace(g, `[REDACTED:${kind}]`);
  }
  return out;
}

// Copy own enumerable properties safely via defineProperty so "__proto__" never mutates prototype chains.
function safeShallowClone(obj) {
  const out = {};
  for (const k of Object.keys(obj)) {
    Object.defineProperty(out, k, {
      value: obj[k],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

// Prototype-pollution-safe deterministic config merger.
export function mergeServers(config, entries, { force = false } = {}) {
  if (!isPlainObject(config)) throw new UserError("the config root must be a JSON object");
  if (!isPlainObject(entries)) throw new UserError("entries must be a JSON object");
  for (const id of Object.keys(entries)) {
    if (FORBIDDEN_KEYS.has(id)) {
      throw new UserError(`forbidden server id '${id}'`);
    }
  }
  const hasMcp = Object.hasOwn(config, "mcp");
  if (hasMcp && !isPlainObject(config.mcp)) throw new UserError('"mcp" must be a JSON object');
  const mcp = hasMcp ? safeShallowClone(config.mcp) : {};
  if (Object.hasOwn(mcp, "servers")) {
    throw new UserError('this config uses the newer "mcp.servers" layout, which this kit does not write yet; '
      + "add the servers under mcp.servers by hand (see templates/<id>.json) or with `opencode mcp add`");
  }
  const added = [], unchanged = [], kept = [], overwritten = [];
  for (const id of Object.keys(entries)) {
    const entry = entries[id];
    if (!Object.hasOwn(mcp, id)) {
      added.push(id);
      Object.defineProperty(mcp, id, { value: entry, enumerable: true, writable: true, configurable: true });
    } else if (sameJson(mcp[id], entry)) {
      unchanged.push(id);
    } else if (force) {
      overwritten.push(id);
      Object.defineProperty(mcp, id, { value: entry, enumerable: true, writable: true, configurable: true });
    } else {
      kept.push(id);
    }
  }
  const nextConfig = safeShallowClone(config);
  Object.defineProperty(nextConfig, "mcp", { value: mcp, enumerable: true, writable: true, configurable: true });
  return { config: nextConfig, added, unchanged, kept, overwritten };
}

export function resolveStacks(registry, stacksMap, requestedStacks) {
  const { byId } = getRegistryIndex(registry);
  const seen = new Set();
  const serverIds = [];
  const unknownStacks = [];
  for (const name of requestedStacks) {
    const members = Object.hasOwn(stacksMap, name) ? stacksMap[name] : null;
    if (!Array.isArray(members)) { unknownStacks.push(name); continue; }
    for (const id of members) {
      if (!seen.has(id)) { seen.add(id); serverIds.push(id); }
    }
  }
  const requiredEnv = missingEnvFor(registry, serverIds);
  const oauthIds = serverIds.filter((id) => {
    const e = byId.get(id);
    return e?.type === "remote" && e?.oauth !== false && "oauth" in e;
  });
  return { serverIds, requiredEnv, oauthIds, unknownStacks };
}

export function parseArgs(argv, spec = {}) {
  const opts = {}, positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("-") || arg === "-") { positionals.push(arg); continue; }
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (!Object.hasOwn(spec, name)) throw new UserError(`unknown option '${name}'`);
    if (Object.hasOwn(opts, name)) throw new UserError(`option '${name}' given more than once`);
    if (spec[name] === "flag") {
      if (eq !== -1) throw new UserError(`option '${name}' does not take a value`);
      Object.defineProperty(opts, name, { value: true, enumerable: true, writable: true, configurable: true });
    } else {
      const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined || value === "" || (eq === -1 && value.startsWith("-"))) throw new UserError(`option '${name}' needs a value`);
      Object.defineProperty(opts, name, { value, enumerable: true, writable: true, configurable: true });
    }
  }
  return { opts, positionals };
}

export function projectEntry(r) {
  const e = { enabled: true, type: r.type };
  if (r.type === "local") {
    e.command = r.command;
    if (isPlainObject(r.environment) && Object.keys(r.environment).length) e.environment = r.environment;
  } else {
    e.url = r.url;
    if (isPlainObject(r.headers) && Object.keys(r.headers).length) e.headers = r.headers;
    if (Object.hasOwn(r, "oauth")) e.oauth = r.oauth;
  }
  return e;
}

function entryRuleErrors(r) {
  const errors = [];
  const id = r.id;
  if (RESERVED_IDS.includes(id)) errors.push(`${id}: id is reserved by OpenCode under "mcp"`);
  if (r.toolsPrefix !== `${id}_*`) errors.push(`${id}: toolsPrefix must be "${id}_*" (OpenCode names tools <server>_<tool>), got ${JSON.stringify(r.toolsPrefix)}`);

  if (r.type === "local") {
    if (!Array.isArray(r.command)) errors.push(`${id}: local needs command[]`);
    for (const k of ["url", "headers", "oauth"]) if (Object.hasOwn(r, k)) errors.push(`${id}: local server must not set ${k}`);
    if (Array.isArray(r.command) && r.command[0] === "npx") {
      const leadingFlags = [];
      for (const a of r.command.slice(1)) { if (typeof a !== "string" || !a.startsWith("-")) break; leadingFlags.push(a); }
      if (!leadingFlags.some((a) => a === "-y" || a === "--yes")) {
        errors.push(`${id}: npx must be given -y (or --yes) before the package, or it can hang waiting for "Ok to proceed?" in a non-interactive OpenCode session`);
      }
    }
  }
  if (r.type === "remote") {
    if (!r.url) errors.push(`${id}: remote needs url`);
    for (const k of ["command", "environment"]) if (Object.hasOwn(r, k)) errors.push(`${id}: remote server must not set ${k}`);
    if (r.oauth === true) errors.push(`${id}: oauth must be false or an object (OpenCode has no "oauth": true)`);
  }

  const strings = [
    ...(Array.isArray(r.command) ? r.command.map((v, i) => [`command[${i}]`, v]) : []),
    ...Object.entries(isPlainObject(r.environment) ? r.environment : {}).map(([k, v]) => [`environment.${k}`, v, k]),
    ...(typeof r.url === "string" ? [["url", r.url]] : []),
    ...Object.entries(isPlainObject(r.headers) ? r.headers : {}).map(([k, v]) => [`headers.${k}`, v, k]),
  ].filter(([, v]) => typeof v === "string");

  const declared = new Set((Array.isArray(r.envVars) ? r.envVars : []).map((v) => v?.name));
  const used = new Set();
  for (const [where, value, key] of strings) {
    if (SHELL_PLACEHOLDER.test(value)) errors.push(`${id}: ${where} uses a shell-style placeholder; OpenCode only expands {env:VAR}`);
    const names = [...value.matchAll(ENV_PLACEHOLDER)].map((m) => m[1]);
    for (const name of names) {
      used.add(name);
      if (!declared.has(name)) errors.push(`${id}: ${where} references {env:${name}}, which is not declared in envVars`);
    }
    if (key !== undefined && !names.length && CREDENTIAL_NAME.test(key)) {
      errors.push(`${id}: ${where} holds a literal value; credentials must be {env:VAR} placeholders`);
    }
  }
  for (const name of declared) {
    if (typeof name === "string" && !used.has(name)) errors.push(`${id}: envVars declares ${name}, but nothing references {env:${name}}`);
  }
  if (declared.size !== (r.envVars || []).length) errors.push(`${id}: envVars has duplicate names`);
  return errors;
}

export function validateKitJs(kit = KIT) {
  const errors = [];
  const load = (label, ...parts) => {
    try { return readJson(resolve(kit, ...parts)); } catch (e) {
      errors.push(`${label}: ${e.code === "ENOENT" ? "file is missing" : `invalid JSON (${e.message})`}`);
      return undefined;
    }
  };
  const scanSecrets = (label, ...parts) => {
    let text;
    try { text = readFileSync(resolve(kit, ...parts), "utf8"); } catch { return; }
    for (const [what, re] of SECRET_PATTERNS) if (re.test(text)) errors.push(`${label}: appears to contain a literal secret (${what})`);
  };
  const jsonFiles = (dir) => {
    try { return readdirSync(resolve(kit, dir)).filter((f) => f.endsWith(".json")).sort(); } catch {
      errors.push(`${dir}/: directory is missing`);
      return [];
    }
  };

  const registrySchema = load("schema/registry.schema.json", "schema", "registry.schema.json");
  const configSchema = load("schema/config.schema.json", "schema", "config.schema.json");
  const registry = load("registry.json", "registry.json");
  if (registry === undefined) return { errors, stats: {} };
  if (registrySchema) errors.push(...validateSchema(registry, registrySchema, "registry"));
  if (!Array.isArray(registry)) return { errors, stats: {} };
  scanSecrets("registry.json", "registry.json");

  const entries = registry.filter((r) => isPlainObject(r) && typeof r.id === "string");
  const byId = new Map();
  for (const r of entries) {
    if (byId.has(r.id)) errors.push(`duplicate id ${r.id}`);
    byId.set(r.id, r);
  }

  const templateEntries = new Map();
  for (const r of byId.values()) {
    errors.push(...entryRuleErrors(r));
    const rel = `templates/${r.id}.json`;
    if (!existsSync(resolve(kit, "templates", `${r.id}.json`))) { errors.push(`${r.id}: missing ${rel}`); continue; }
    const tpl = load(rel, "templates", `${r.id}.json`);
    if (tpl === undefined) continue;
    scanSecrets(rel, "templates", `${r.id}.json`);
    if (configSchema) errors.push(...validateSchema(tpl, configSchema, rel));
    const mcp = isPlainObject(tpl) && isPlainObject(tpl.mcp) ? tpl.mcp : {};
    const e = mcp[r.id];
    if (!isPlainObject(e)) { errors.push(`${r.id}: template missing mcp.${r.id}`); continue; }
    for (const other of Object.keys(mcp)) if (other !== r.id) errors.push(`${rel}: must define only "${r.id}", found "${other}"`);
    templateEntries.set(r.id, e);
    if (e.type !== r.type) { errors.push(`${r.id}: template type ${e.type} != registry ${r.type}`); continue; }
    const want = projectEntry(r);
    for (const field of ["enabled", "command", "environment", "url", "headers", "oauth"]) {
      if (!sameJson(e[field], want[field])) errors.push(`${r.id}: template ${field} differs from registry.json`);
    }
  }

  const templates = jsonFiles("templates");
  for (const f of templates) if (!byId.has(f.slice(0, -5))) errors.push(`templates/${f} has no registry entry`);

  const stacks = {};
  const membership = new Map();
  for (const f of jsonFiles("stacks")) {
    const name = f.slice(0, -5);
    const rel = `stacks/${f}`;
    const stack = load(rel, "stacks", f);
    if (stack === undefined) continue;
    scanSecrets(rel, "stacks", f);
    if (configSchema) errors.push(...validateSchema(stack, configSchema, rel));
    const mcp = isPlainObject(stack) && isPlainObject(stack.mcp) ? stack.mcp : {};
    stacks[name] = Object.keys(mcp).length;
    for (const [id, entry] of Object.entries(mcp)) {
      if (!byId.has(id)) { errors.push(`stack ${name} references unknown id ${id}`); continue; }
      membership.set(id, [...(membership.get(id) || []), name]);
      if (templateEntries.has(id) && !sameJson(entry, templateEntries.get(id))) {
        errors.push(`stack ${name}: entry ${id} differs from templates/${id}.json`);
      }
    }
  }
  for (const r of byId.values()) {
    const listed = Array.isArray(r.stacks) ? [...r.stacks].sort() : [];
    const actual = [...(membership.get(r.id) || [])].sort();
    if (!sameJson(listed, actual)) {
      errors.push(`${r.id}: registry stacks [${listed.join(", ")}] != stack files [${actual.join(", ")}]`);
    }
  }

  if (existsSync(resolve(kit, "opencode.example.json"))) {
    const example = load("opencode.example.json", "opencode.example.json");
    scanSecrets("opencode.example.json", "opencode.example.json");
    const mcp = isPlainObject(example) && isPlainObject(example.mcp) ? example.mcp : {};
    for (const [id, entry] of Object.entries(mcp)) {
      if (templateEntries.has(id) && !sameJson(entry, templateEntries.get(id))) {
        errors.push(`opencode.example.json: entry ${id} differs from templates/${id}.json`);
      }
    }
  }

  const stats = {
    servers: registry.length,
    local: entries.filter((r) => r.type === "local").length,
    remote: entries.filter((r) => r.type === "remote").length,
    templates: templates.length,
    stacks,
  };
  return { errors, stats };
}

export function validateKit(kit = KIT) {
  const native = loadNativeEngine();
  if (native) {
    return JSON.parse(native.validateKitFastJson(resolve(kit)));
  }
  return validateKitJs(kit);
}

export function validateRegistryBulk(entries, schema) {
  const native = loadNativeEngine();
  if (native && Array.isArray(entries) && entries.length >= 64) {
    return JSON.parse(native.validateRegistryBulkJson(JSON.stringify(entries), JSON.stringify(schema)));
  }
  const errors = validateSchema(entries, schema, "registry");
  if (Array.isArray(entries)) {
    for (const item of entries) if (isPlainObject(item)) errors.push(...entryRuleErrors(item));
  }
  return errors;
}

export function resolveStacksFromKit(requestedStacks, kit = KIT) {
  const native = loadNativeEngine();
  if (native && typeof native.resolveStacksFromKitJson === "function") {
    return JSON.parse(native.resolveStacksFromKitJson(resolve(kit), JSON.stringify(requestedStacks)));
  }
  const registry = loadRegistry(kit);
  const stacksMap = Object.create(null);
  for (const name of requestedStacks) {
    if (!Object.hasOwn(stacksMap, name)) {
      const ids = stackIds(name, kit);
      if (ids) stacksMap[name] = ids;
    }
  }
  return resolveStacks(registry, stacksMap, requestedStacks);
}
