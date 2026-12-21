import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** macOS and Windows file systems are case-insensitive by default. */
export const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';

function fold(s: string): string {
  return CASE_INSENSITIVE_FS ? s.toLowerCase() : s;
}

/** Windows paths compared with forward slashes. */
function norm(s: string): string {
  return fold(process.platform === 'win32' ? s.replace(/\\/g, '/') : s);
}

/** True if `p` is `root` or inside it. */
export function isInside(p: string, root: string): boolean {
  const a = norm(p);
  const r = norm(root);
  return a === r || a.startsWith(r.endsWith('/') ? r : r + '/');
}

/**
 * Returns `p` spelled the way the file system spells it, so paths recorded
 * by an agent ("Drummer-Bootcamp/...") match git's ("drummer-bootcamp/...").
 */
export function canonicalPath(p: string, root?: string): string {
  try {
    if (existsSync(p)) return realpathSync.native(p);
    const dir = dirname(p);
    if (existsSync(dir)) return join(realpathSync.native(dir), basename(p));
  } catch {
    /* fall through */
  }
  if (root && isInside(p, root)) return root + p.slice(root.length);
  return p;
}

/** Case-aware `includes` for transcript scanning. */
export function textMentions(text: string, needle: string): boolean {
  return fold(text).includes(fold(needle));
}

export function foldPath(p: string): string {
  return fold(p);
}
