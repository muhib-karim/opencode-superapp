// native.mjs — optional Rust N-API v3 accelerator bridge (`rust/superapp-fast`)
// with 100% parity zero-dependency Node.js fallbacks.
// Controlled via OPENCODE_SUPERAPP_ENGINE=auto|rust|js.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CANDIDATES = [
  join(HERE, "..", "..", "rust", "superapp-fast", "superapp_fast.node"),
  join(HERE, "..", "..", "rust", "superapp-fast", "target", "release", "libsuperapp_fast.so"),
];

let cached = undefined;

export function getEngineMode() {
  const raw = (process.env.OPENCODE_SUPERAPP_ENGINE || "auto").toLowerCase();
  return raw === "rust" || raw === "js" || raw === "auto" ? raw : "auto";
}

export function resetNativeEngineCache() {
  cached = undefined;
}

export function loadNativeEngine() {
  const mode = getEngineMode();
  if (mode === "js") return null;
  if (cached !== undefined) return cached;

  const req = createRequire(import.meta.url);
  for (const candidate of CANDIDATES) {
    if (!existsSync(candidate)) continue;
    try {
      const mod = req(candidate);
      if (mod && typeof mod.validateKitFastJson === "function" && typeof mod.scanSecretsJson === "function") {
        cached = mod;
        return cached;
      }
    } catch {
      // Fall through cleanly to JS fallback
    }
  }
  cached = null;
  if (mode === "rust") {
    throw new Error("OPENCODE_SUPERAPP_ENGINE=rust requested, but rust/superapp-fast native addon is not built");
  }
  return null;
}

export function activeEngineName() {
  return loadNativeEngine() ? "rust-napi" : "js-fallback";
}
