import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

/**
 * Tiny filesystem seam so the orchestrator can run against an in-memory fake in
 * unit tests. `readFile`/`lstat`/`readlink` return null on ENOENT instead of
 * throwing so the caller treats "absent" as a value, not an exception.
 */
export interface FsFacade {
  readFile(path: string): Promise<string | null>;
  writeFile(path: string, content: string): Promise<void>;
  mkdirp(path: string): Promise<void>;
  lstat(path: string): Promise<{ isSymbolicLink: boolean; isDirectory: boolean } | null>;
  /** Symlink target of `path`, or null when it is absent or not a symlink. */
  readlink(path: string): Promise<string | null>;
  /** Create a symlink at `linkPath` pointing to `target` (dir-type). */
  symlink(target: string, linkPath: string): Promise<void>;
  /** Atomically rename/move `oldPath` to `newPath` (optional for test fakes). */
  rename?(oldPath: string, newPath: string): Promise<void>;
  /** Remove a file, symlink, or directory tree. No-op when absent. */
  rm(path: string): Promise<void>;
  /** True when `path` exists and is a directory (used for agent auto-detect). */
  dirExists(path: string): Promise<boolean>;
}

function isEnoent(e: unknown): boolean {
  return (e as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/**
 * Resolve the concrete file path to write atomically. For regular or missing
 * files this is `p`; for a leaf symlink (such as a dotfiles link updated with
 * `--force`), follow the symlink so the atomic rename updates the target file
 * instead of replacing the symlink itself.
 */
async function resolveWriteTarget(p: string): Promise<string> {
  let st;
  try {
    st = await fs.lstat(p);
  } catch (e) {
    if (isEnoent(e)) return p;
    throw e;
  }
  if (!st.isSymbolicLink()) return p;
  try {
    return await fs.realpath(p);
  } catch (e) {
    if (!isEnoent(e)) throw e;
    // Dangling symlink (or chain ending in a missing file): follow readlink
    // hops until reaching the non-existent target path.
    let current = p;
    for (let hops = 0; hops < 40; hops++) {
      let curStat;
      try {
        curStat = await fs.lstat(current);
      } catch (statErr) {
        if (isEnoent(statErr)) return current;
        throw statErr;
      }
      if (!curStat.isSymbolicLink()) return current;
      const linkTarget = await fs.readlink(current);
      current = path.resolve(path.dirname(current), linkTarget);
    }
    return current;
  }
}

export const nodeFs: FsFacade = {
  async readFile(p) {
    try {
      return await fs.readFile(p, 'utf8');
    } catch (e) {
      if (isEnoent(e)) return null;
      throw e;
    }
  },
  async writeFile(p, content) {
    const targetPath = await resolveWriteTarget(p);
    const tmp = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(tmp, content, 'utf8');
      await fs.rename(tmp, targetPath);
    } catch (e) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  },
  async mkdirp(p) {
    await fs.mkdir(p, { recursive: true });
  },
  async lstat(p) {
    try {
      const s = await fs.lstat(p);
      return { isSymbolicLink: s.isSymbolicLink(), isDirectory: s.isDirectory() };
    } catch (e) {
      if (isEnoent(e)) return null;
      throw e;
    }
  },
  async readlink(p) {
    try {
      return await fs.readlink(p);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'EINVAL') return null;
      throw e;
    }
  },
  async symlink(target, linkPath) {
    await fs.symlink(target, linkPath, 'dir');
  },
  async rename(oldPath, newPath) {
    await fs.rename(oldPath, newPath);
  },
  async rm(p) {
    await fs.rm(p, { recursive: true, force: true });
  },
  async dirExists(p) {
    try {
      const s = await fs.stat(p);
      return s.isDirectory();
    } catch {
      return false;
    }
  },
};
