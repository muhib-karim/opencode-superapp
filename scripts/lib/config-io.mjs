// config-io.mjs — find, read and safely replace the user's OpenCode config file.
//
// Guarantees:
//   - the target is only ever replaced by a complete new file (temp file in the same
//     directory, fsync, rename, best-effort parent directory fsync), so a crash cannot
//     leave a half-written config;
//   - before an existing file is changed, its exact bytes are atomically copied via O_EXCL
//     to "<file>.bak" (then ".bak.1", ".bak.2", ...) and fsynced. Earlier backups are
//     never overwritten, even under concurrent runs;
//   - symlinks are followed, not replaced; read-only files, non-files and files that are
//     not UTF-8 are refused; the file's mode is kept;
//   - if the file changes while the command runs, nothing is written.
import {
  accessSync, chmodSync, closeSync, constants, existsSync, fchmodSync, fchownSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { UserError } from "./errors.mjs";

export function resolveTarget(opts, { cwd, env, home }) {
  if (opts["--global"] && opts["--config"]) throw new UserError("use either --global or --config, not both");
  if (opts["--config"]) {
    if (String(opts["--config"]).includes("\u0000")) throw new UserError("invalid --config path (contains NUL byte)");
    return resolve(cwd, opts["--config"]);
  }
  let dir = cwd;
  if (opts["--global"]) {
    const xdg = env.XDG_CONFIG_HOME;
    dir = join(xdg && isAbsolute(xdg) ? xdg : join(home, ".config"), "opencode");
  }
  const json = join(dir, "opencode.json");
  const jsonc = join(dir, "opencode.jsonc");
  return !existsSync(json) && existsSync(jsonc) ? jsonc : json;
}

export function readTarget(path) {
  if (String(path).includes("\u0000")) throw new UserError("invalid config path (contains NUL byte)");
  let st;
  try { st = lstatSync(path); } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return { path, exists: false };
    throw new UserError(`cannot read ${path} (${e.code})`);
  }
  let real = path;
  if (st.isSymbolicLink()) {
    try { real = realpathSync(path); st = statSync(real); } catch {
      throw new UserError(`${path} is a symlink to a file that does not exist; not replacing the link`);
    }
  }
  if (!st.isFile()) throw new UserError(`${path} is not a regular file`);
  try { accessSync(real, constants.W_OK); } catch { throw new UserError(`${path} is read-only; not modifying it`); }
  const bytes = readFileSync(real);
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes) || text.includes("\u0000")) {
    throw new UserError(`${path} is not valid UTF-8 (UTF-16 files are not supported); re-save it as UTF-8`);
  }
  return { path: real, exists: true, bytes, text, mode: st.mode & 0o777, uid: st.uid, gid: st.gid };
}

// Atomically claim and write the first free "<path>.bak", "<path>.bak.1", ... via O_EXCL + fsync.
// Eliminates the TOCTOU race between existsSync() and open("wx").
function writeBackupExclusive(path, bytes, mode) {
  for (let n = 0; n < 10_000; n++) {
    const candidate = n === 0 ? `${path}.bak` : `${path}.bak.${n}`;
    let bfd;
    try {
      bfd = openSync(candidate, "wx", mode);
      writeFileSync(bfd, bytes);
      if (process.platform !== "win32") fchmodSync(bfd, mode);
      fsyncSync(bfd);
      closeSync(bfd);
      bfd = undefined;
      if (process.platform !== "win32") chmodSync(candidate, mode);
      return candidate;
    } catch (e) {
      if (bfd !== undefined) try { closeSync(bfd); } catch { /* ignore */ }
      if (e.code === "EEXIST") continue;
      try { unlinkSync(candidate); } catch { /* never created */ }
      throw e;
    }
  }
  throw new UserError(`too many backups next to ${path}; delete some *.bak files`);
}

function fsyncDirectoryBestEffort(dir) {
  if (process.platform === "win32") return;
  let dfd;
  try {
    dfd = openSync(dir, "r");
    fsyncSync(dfd);
  } catch {
    // Some filesystems (e.g. tmpfs/FUSE) do not support fsync on directory descriptors.
  } finally {
    if (dfd !== undefined) try { closeSync(dfd); } catch { /* ignore */ }
  }
}

function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt++) {
    try { return renameSync(from, to); } catch (e) {
      const transient = process.platform === "win32" && ["EPERM", "EBUSY", "EACCES"].includes(e.code);
      if (!transient || attempt >= 5) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

export function writeAtomic(target, text) {
  const { path, exists } = target;
  const dir = dirname(path);
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let backup = null;
  let fd;
  try {
    mkdirSync(dir, { recursive: true });
    if (exists && target.bytes.length) {
      backup = writeBackupExclusive(path, target.bytes, target.mode);
    }
    fd = openSync(tmp, "wx", exists ? target.mode : 0o666);
    writeFileSync(fd, text);
    if (exists && process.platform !== "win32") {
      fchmodSync(fd, target.mode);
      try { fchownSync(fd, target.uid, target.gid); } catch { /* not the owner (e.g. sudo): keep going */ }
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    const changed = exists ? !readFileSync(path).equals(target.bytes) : existsSync(path);
    if (changed) throw new UserError(`${path} was changed by another process while this command ran; nothing was written`);
    renameWithRetry(tmp, path);
    fsyncDirectoryBestEffort(dir);
    return { backup };
  } catch (e) {
    if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ }
    try { unlinkSync(tmp); } catch { /* never created */ }
    if (backup) try { unlinkSync(backup); } catch { /* never created */ }
    if (e instanceof UserError) throw e;
    throw new UserError(`cannot write ${path} (${e.code || e.name}); nothing was changed`);
  }
}
