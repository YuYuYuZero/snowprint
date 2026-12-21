/**
 * Helpers shared by the adapters that aren't Claude Code: a builder that
 * turns a stream of prompts, replies and tool calls into a RawSession, and
 * readers for the patch formats agents write.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { homeDataDir } from '../config.ts';
import type { RawCommand, RawOp, RawOpChange, RawSession, RawStep, SearchLink } from './types.ts';
import { clipResult } from './claude-code.ts';

export const STEP_RESULT_MAX = 4000;
export const COMMAND_OUTPUT_MAX = 6000;

export function oneLine(s: unknown, max = 140): string {
  const t = String(s ?? '').trim().split('\n')[0] ?? '';
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

export function absPath(p: string, cwd: string): string {
  return isAbsolute(p) ? resolve(p) : resolve(cwd || '.', p);
}

export function relLabel(p: string, cwd: string): string {
  if (!cwd || !isAbsolute(p)) return p;
  const r = relative(cwd, p);
  return r.startsWith('..') ? p : r;
}

export class SessionBuilder {
  readonly s: RawSession;
  private seq = 0;
  private turn = 0;
  private stamps: string[] = [];

  constructor(base: Pick<RawSession, 'id' | 'agent' | 'agentLabel' | 'transcriptPath' | 'cwd' | 'title' | 'resumeCommand'>) {
    this.s = { ...base, startedAt: '', endedAt: '', turns: [], ops: [], commands: [], steps: [], warnings: [] };
  }

  private stamp(ts: string | null | undefined): string {
    const t = ts && !Number.isNaN(Date.parse(ts)) ? new Date(ts).toISOString() : (this.stamps.at(-1) ?? new Date(0).toISOString());
    this.stamps.push(t);
    return t;
  }

  get turnIndex(): number {
    return this.turn;
  }

  startTurn(prompt: string, ts: string | null | undefined): void {
    const p = prompt.trim();
    if (!p) return;
    this.turn++;
    this.s.turns.push({ index: this.turn, prompt: p, timestamp: this.stamp(ts), reply: null });
  }

  /** The agent's own words: a narration step, and the turn's reply so far. */
  say(text: string, ts: string | null | undefined): void {
    const t = text.trim();
    if (!t || this.turn === 0) return;
    const at = this.stamp(ts);
    this.s.steps.push({ seq: this.seq++, timestamp: at, turnIndex: this.turn, tool: '__text', label: oneLine(t, 120), toolUseId: `text-${this.seq}`, isError: false, sidechain: false, result: clipResult(t, STEP_RESULT_MAX) });
    const turn = this.s.turns[this.s.turns.length - 1];
    if (turn) turn.reply = t;
  }

  step(tool: string, label: string, id: string, ts: string | null | undefined): RawStep | null {
    if (this.turn === 0) return null;
    const st: RawStep = { seq: this.seq++, timestamp: this.stamp(ts), turnIndex: this.turn, tool, label, toolUseId: id, isError: false, sidechain: false, result: '' };
    this.s.steps.push(st);
    return st;
  }

  command(command: string, id: string, ts: string | null | undefined): RawCommand | null {
    if (this.turn === 0) return null;
    const c: RawCommand = { seq: this.seq++, timestamp: this.stamp(ts), turnIndex: this.turn, command, description: null, isError: null, interrupted: false, output: '', sidechain: false, toolUseId: id };
    this.s.commands.push(c);
    return c;
  }

  op(tool: string, path: string, change: RawOpChange, id: string, ts: string | null | undefined, command: string | null = null): RawOp | null {
    if (this.turn === 0) return null;
    const o: RawOp = { seq: this.seq++, timestamp: this.stamp(ts), turnIndex: this.turn, tool, absPath: absPath(path, this.s.cwd), change, userModified: false, sidechain: false, command, toolUseId: id };
    this.s.ops.push(o);
    return o;
  }

  warn(w: string): void {
    if (!this.s.warnings.includes(w)) this.s.warnings.push(w);
  }

  done(): RawSession {
    const sorted = [...this.stamps].sort();
    this.s.startedAt = sorted[0] ?? new Date(0).toISOString();
    this.s.endedAt = sorted.at(-1) ?? this.s.startedAt;
    if (!this.s.title) this.s.title = this.s.turns[0] ? oneLine(this.s.turns[0].prompt, 60) : null;
    return this.s;
  }
}

/* ------------------------------------------------------------------ patches */

export interface PatchFile {
  path: string;
  change: RawOpChange;
}

/**
 * The `*** Begin Patch` format (Codex apply_patch and compatible agents).
 * Updates become string replacements: each chunk's context and removed
 * lines are the old text, its context and added lines the new text.
 */
export function parseAgentPatch(text: string): PatchFile[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: PatchFile[] = [];
  let i = 0;
  const header = (l: string) => /^\*\*\* (Add File|Update File|Delete File|End Patch|Begin Patch):?/.test(l);
  while (i < lines.length) {
    const l = lines[i]!;
    let m: RegExpMatchArray | null;
    if ((m = l.match(/^\*\*\* Add File: (.+)$/))) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !header(lines[i]!)) {
        const x = lines[i]!;
        if (x.startsWith('+')) body.push(x.slice(1));
        i++;
      }
      out.push({ path: m[1]!.trim(), change: { kind: 'content', before: null, after: body.join('\n') + (body.length ? '\n' : '') } });
      continue;
    }
    if ((m = l.match(/^\*\*\* Delete File: (.+)$/))) {
      out.push({ path: m[1]!.trim(), change: { kind: 'hunks', hunks: [], created: false, deleted: true } });
      i++;
      continue;
    }
    if ((m = l.match(/^\*\*\* Update File: (.+)$/))) {
      let path = m[1]!.trim();
      i++;
      if (lines[i]?.startsWith('*** Move to: ')) {
        path = lines[i]!.slice('*** Move to: '.length).trim();
        i++;
      }
      const edits: { oldString: string; newString: string; replaceAll: boolean }[] = [];
      let oldL: string[] = [];
      let newL: string[] = [];
      const flush = () => {
        if (oldL.length || newL.length) edits.push({ oldString: oldL.join('\n'), newString: newL.join('\n'), replaceAll: false });
        oldL = [];
        newL = [];
      };
      while (i < lines.length && !header(lines[i]!)) {
        const x = lines[i]!;
        if (x.startsWith('@@')) flush();
        else if (x === '*** End of File') {
          /* marker only */
        } else if (x.startsWith('-')) oldL.push(x.slice(1));
        else if (x.startsWith('+')) newL.push(x.slice(1));
        else if (x.startsWith(' ')) {
          oldL.push(x.slice(1));
          newL.push(x.slice(1));
        } else if (x === '') {
          oldL.push('');
          newL.push('');
        }
        i++;
      }
      flush();
      // Trailing blank context from the split adds nothing; drop it so the old text matches.
      for (const e of edits) {
        while (e.oldString.endsWith('\n') && e.newString.endsWith('\n')) {
          e.oldString = e.oldString.slice(0, -1);
          e.newString = e.newString.slice(0, -1);
        }
      }
      if (edits.length) out.push({ path, change: { kind: 'replace', before: null, edits } });
      continue;
    }
    i++;
  }
  return out;
}

/** A patch handed to a shell command (`apply_patch <<'EOF' … EOF`). */
export function patchInCommand(cmd: string): string | null {
  const i = cmd.indexOf('*** Begin Patch');
  if (i < 0) return null;
  const j = cmd.indexOf('*** End Patch', i);
  return cmd.slice(i, j < 0 ? undefined : j + '*** End Patch'.length);
}

export function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

export function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function parseJsonSafe(s: unknown): Record<string, unknown> {
  if (isObj(s)) return s;
  if (typeof s !== 'string') return {};
  try {
    const v = JSON.parse(s) as unknown;
    return isObj(v) ? v : {};
  } catch {
    return {};
  }
}

/** Shell command text from the shapes agents use: a string, or argv (with `bash -lc <script>` unwrapped). */
export function commandText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    const a = c.map(String);
    if (a.length >= 3 && /(^|\/)(ba|z|da)?sh$|powershell|pwsh|cmd(\.exe)?$/i.test(a[0]!) && /^-[a-z]*c$|^\/c$|^-Command$/i.test(a[1]!)) return a.slice(2).join(' ');
    return a.join(' ');
  }
  return '';
}

const IMAGE_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

/**
 * An image pasted into a message (base64 in the transcript), saved once under
 * ~/.<product>/images/<hash>.<ext> so pages can show it. Null if it can't be.
 */
export function saveImage(mediaType: unknown, base64: unknown): string | null {
  const ext = typeof mediaType === 'string' ? IMAGE_EXT[mediaType.toLowerCase()] : undefined;
  if (!ext || typeof base64 !== 'string' || base64.length < 64) return null;
  try {
    const buf = Buffer.from(base64, 'base64');
    const dir = join(homeDataDir(), 'images');
    const path = join(dir, `${createHash('sha256').update(buf).digest('hex').slice(0, 20)}.${ext}`);
    if (!existsSync(path)) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path, buf);
    }
    return path;
  } catch {
    return null;
  }
}

/**
 * Result pages of a web search: from the tool's structured result when there is
 * one, else the "Links: [...]" list in its text, else title/URL lines.
 */
export function searchLinks(structured: unknown, text: string): SearchLink[] {
  const out: SearchLink[] = [];
  const push = (title: unknown, url: unknown): void => {
    if (typeof url !== 'string' || !/^https?:\/\//.test(url) || out.length >= 12 || out.some((x) => x.url === url)) return;
    const t = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : '';
    out.push({ title: (t || url).slice(0, 160), url });
  };
  if (isObj(structured) && Array.isArray(structured.results)) {
    for (const r of structured.results) {
      if (isObj(r) && Array.isArray(r.content)) for (const c of r.content) if (isObj(c)) push(c.title, c.url);
      else if (isObj(r)) push(r.title, r.url);
    }
  }
  if (!out.length) {
    const m = /Links:\s*(\[[\s\S]*?\])\s*(?:\n|$)/.exec(text);
    if (m) {
      try {
        for (const c of JSON.parse(m[1]!) as unknown[]) if (isObj(c)) push(c.title, c.url);
      } catch {
        /* not JSON after all */
      }
    }
  }
  if (!out.length) {
    const lines = text.split('\n');
    lines.forEach((ln, i) => {
      const u = /https?:\/\/[^\s"'<>)\]，。]+/.exec(ln)?.[0];
      if (!u) return;
      const prev = (lines[i - 1] ?? '').trim();
      push(prev && !/https?:\/\//.test(prev) ? prev : ln.replace(u, '').trim(), u);
    });
  }
  return out;
}
