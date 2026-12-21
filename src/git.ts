import { execFileSync } from 'node:child_process';
import { basename, resolve } from 'node:path';
import { canonicalPath } from './paths.ts';

/** Hash of git's empty tree; works as a base when there is no commit. */
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export function git(cwd: string, args: string[], opts: { input?: string; allowFail?: boolean } = {}): string {
  try {
    return execFileSync('git', args, {
      cwd,
      input: opts.input,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (e) {
    if (opts.allowFail) return '';
    const err = e as { stderr?: string; message: string };
    throw new Error(`git ${args.join(' ')} 失败：${(err.stderr || err.message).trim()}`);
  }
}

export function repoRoot(cwd: string): string | null {
  const out = git(cwd, ['rev-parse', '--show-toplevel'], { allowFail: true }).trim();
  // Spelled the way the file system spells it: on Windows git prints C:/Users/…,
  // agents record C:\Users\… (sometimes with 8.3 short names like RUNNER~1).
  return out ? canonicalPath(resolve(out)) : null;
}

export function currentBranch(root: string): string | null {
  return git(root, ['symbolic-ref', '--short', '-q', 'HEAD'], { allowFail: true }).trim() || null;
}

export function headSha(root: string): string | null {
  return git(root, ['rev-parse', '-q', '--verify', 'HEAD'], { allowFail: true }).trim() || null;
}

export function resolveRef(root: string, ref: string): string | null {
  return git(root, ['rev-parse', '-q', '--verify', `${ref}^{commit}`], { allowFail: true }).trim() || null;
}

/** Last commit on HEAD made strictly before `iso`, or null. */
export function commitBefore(root: string, iso: string): string | null {
  if (!headSha(root)) return null;
  const t = Math.floor(new Date(iso).getTime() / 1000) - 1;
  return git(root, ['rev-list', '-1', `--before=${t}`, 'HEAD'], { allowFail: true }).trim() || null;
}

export function commitSubject(root: string, sha: string): string {
  return git(root, ['log', '-1', '--format=%s', sha], { allowFail: true }).trim();
}

/** Repo-relative paths that differ between `base` and the working tree, including untracked files. */
export function changedPaths(root: string, base: string): string[] {
  const tracked = git(root, ['diff', '--name-only', '--no-renames', '-z', base], { allowFail: true }).split('\0');
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0');
  return [...new Set([...tracked, ...untracked].filter(Boolean))];
}

/** Returns the subset of repo-relative paths that git ignores. */
export function ignoredPaths(root: string, paths: string[]): Set<string> {
  if (paths.length === 0) return new Set();
  const out = git(root, ['check-ignore', '--no-index', '--stdin', '-z'], { input: paths.join('\0') + '\0', allowFail: true });
  return new Set(out.split('\0').filter(Boolean));
}

/** File content at `base`, or null if the file does not exist there. Returns a Buffer to detect binaries. */
export function showAt(root: string, base: string, rel: string): Buffer | null {
  if (base === EMPTY_TREE) return null;
  try {
    return execFileSync('git', ['show', `${base}:${rel}`], { cwd: root, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

export function repoName(root: string): string {
  const remote = git(root, ['config', '--get', 'remote.origin.url'], { allowFail: true }).trim();
  const m = remote.match(/([^/:]+?)(\.git)?$/);
  return m?.[1] ?? basename(root);
}
