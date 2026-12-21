/**
 * A session digest: what the observer keeps about one agent session. Built
 * by rules from the transcript (and, inside a git repo, the reconciled story
 * so lines are attributed to turns), small enough to keep many in memory and
 * on disk.
 */
import { searchLinks } from '../adapters/common.ts';
import { createHash } from 'node:crypto';
import { relative } from 'node:path';
import { parseAny } from '../adapters/sources.ts';
import type { RawSession } from '../adapters/types.ts';
import type { Config } from '../config.ts';
import { classifyCommand } from '../evidence.ts';
import { explainKey, unitCode } from '../llm/explain.ts';
import { isInside } from '../paths.ts';
import { buildStory, titleFrom } from '../story.ts';
import type { EvidenceKind, Story, UnitKind } from '../types.ts';

export interface DigestStep {
  n: number;
  tool: string;
  label: string;
  result: string;
  isError: boolean;
  sidechain: boolean;
  timestamp: string;
  /** Web searches: result pages the agent was shown. */
  links?: { title: string; url: string }[];
}

/** Outputs worth showing when written outside the project; tool, config and scratch folders never count. */
const OUTPUT_FILE = /\.(md|mdx|txt|rst|pdf|docx?|rtf|pages|pptx?|key|xlsx?|csv|tsv|numbers|html?|png|jpe?g|gif|webp|svg)$/i;
const TOOL_DIR = /\/(\.claude|\.snowprint|\.rec|\.config|\.cache|node_modules|\.git)\/|^\/(tmp|private|var)\//;

export interface DigestTurn {
  index: number;
  prompt: string;
  title: string;
  timestamp: string;
  endTimestamp: string;
  reply: string | null;
  steps: DigestStep[];
  /** Repo-relative (or cwd-relative) paths changed in this turn, kept or not. */
  files: { path: string; created: boolean }[];
  /** Documents, decks, sheets, pages and images written outside the project (absolute paths). */
  elsewhere?: { path: string; created: boolean }[];
  /** Images pasted into the message (saved files). */
  images?: string[];
  attempts: { file: string; linesAdded: number; preview: string[] }[];
  stats: {
    toolCalls: number;
    lookups: number;
    edits: number;
    checks: number;
    failedChecks: number;
    deadEnds: number;
    linesKept: number;
    verified: boolean;
  };
  /** Changes when anything the observer model would see changes. */
  hash: string;
}

export interface DigestUnit {
  /** Artifact key `<path>#<name>`; stable across sessions while the name stays. */
  key: string;
  file: string;
  name: string;
  kind: UnitKind;
  section: string | null;
  isNew: boolean;
  linesAdded: number;
  /** Changed lines per turn index. */
  turnLines: Record<number, number>;
  code: string;
  explainKey: string;
}

export interface DigestCheck {
  n: number;
  turnIndex: number;
  kind: EvidenceKind;
  command: string;
  ok: boolean | null;
  afterLastEdit: boolean;
  files: string[];
  timestamp: string;
  outputTail: string;
}

export interface SessionDigest {
  v: 4;
  id: string;
  agent: string;
  agentLabel: string;
  title: string | null;
  cwd: string;
  projectRoot: string;
  isGit: boolean;
  startedAt: string;
  endedAt: string;
  transcriptPath: string;
  mtimeMs: number;
  size: number;
  resumeCommand: string | null;
  turns: DigestTurn[];
  units: DigestUnit[];
  /** Between artifact keys (or `f:<path>` for files). */
  links: { from: string; to: string; label: string }[];
  checks: DigestCheck[];
  files: { path: string; status: string }[];
}

const LOOKUP_TOOLS = /^(Read|Grep|Glob|LS|WebFetch|WebSearch|NotebookRead|ToolSearch|mcp__)/;
const READ_COMMAND = /^\s*(cat|less|head|tail|grep|rg|ag|find|ls|tree|wc|git\s+(log|show|diff|status|blame|grep)|curl|wget|jq|sed\s+-n|awk|file|stat|which|type|echo\s+\$)/;
const STEP_RESULT_CHARS = 700;
const MAX_STEPS = 160;

function clip(s: string | null | undefined, n: number): string {
  if (!s) return '';
  return s.length > n ? s.slice(0, n) + '…' : s;
}

export function buildDigest(opts: {
  transcriptPath: string;
  projectRoot: string;
  isGit: boolean;
  config: Config;
  mtimeMs: number;
  size: number;
}): SessionDigest {
  const raw: RawSession = parseAny(opts.transcriptPath, opts.config);
  let story: Story | null = null;
  if (opts.isGit) {
    try {
      story = buildStory({ repoPath: opts.projectRoot, config: opts.config, transcripts: [opts.transcriptPath] });
    } catch {
      story = null;
    }
  }
  const root = story?.repo.root ?? opts.projectRoot;
  const rel = (abs: string) => (isInside(abs, root) ? relative(root, abs) : null);
  const turnOfId = (turnId: string | null) => (turnId ? Number(turnId.split('t').pop()) : null);

  const checks: DigestCheck[] = [];
  if (story) {
    story.evidence.forEach((e, i) => {
      if (e.kind === 'git' || e.kind === 'other') return;
      checks.push({ n: i + 1, turnIndex: turnOfId(e.turnId) ?? 0, kind: e.kind, command: clip(e.command, 300), ok: e.ok, afterLastEdit: e.afterLastEdit, files: e.files, timestamp: e.timestamp, outputTail: clip(e.outputTail, 600) });
    });
  } else {
    let n = 0;
    for (const c of raw.commands) {
      const kind = classifyCommand(c.command);
      n++;
      if (kind === 'git' || kind === 'other') continue;
      checks.push({ n, turnIndex: c.turnIndex, kind, command: clip(c.command, 300), ok: c.isError === null ? null : !c.isError, afterLastEdit: true, files: [], timestamp: c.timestamp, outputTail: clip(c.output.slice(-600), 600) });
    }
  }

  const turns: DigestTurn[] = raw.turns.map((t, ti) => {
    const stepsRaw = raw.steps.filter((s) => s.turnIndex === t.index);
    const steps: DigestStep[] = stepsRaw.slice(0, MAX_STEPS).map((s, k) => {
      const links = s.links ?? (s.tool === 'WebSearch' && !s.isError ? searchLinks(null, s.result) : []);
      return { n: k + 1, tool: s.tool, label: clip(s.label, 160), result: clip(s.result, STEP_RESULT_CHARS), isError: s.isError, sidechain: s.sidechain, timestamp: s.timestamp, ...(links.length ? { links } : {}) };
    });
    const ops = raw.ops.filter((o) => o.turnIndex === t.index);
    const files: DigestTurn['files'] = [];
    const elsewhere: NonNullable<DigestTurn['elsewhere']> = [];
    for (const o of ops) {
      const r = rel(o.absPath);
      const created = (o.change.kind === 'content' && o.change.before === null) || (o.change.kind === 'hunks' && o.change.created);
      if (!r) {
        if (OUTPUT_FILE.test(o.absPath) && !TOOL_DIR.test(o.absPath)) {
          const ex = elsewhere.find((f) => f.path === o.absPath);
          if (ex) ex.created ||= created;
          else elsewhere.push({ path: o.absPath, created });
        }
        continue;
      }
      const ex = files.find((f) => f.path === r);
      if (ex) ex.created ||= created;
      else files.push({ path: r, created });
    }
    const tChecks = checks.filter((c) => c.turnIndex === t.index);
    const turnId = story?.turns.find((x) => x.index === t.index && x.sessionId === raw.id)?.id;
    const attempts = story ? story.attempts.filter((a) => a.turnId === turnId).map((a) => ({ file: a.file, linesAdded: a.linesAdded, preview: a.preview.slice(0, 4) })) : [];
    const commandsIn = raw.commands.filter((c) => c.turnIndex === t.index);
    const lookups = stepsRaw.filter((s) => LOOKUP_TOOLS.test(s.tool)).length + commandsIn.filter((c) => READ_COMMAND.test(c.command)).length;
    const toolCalls = stepsRaw.filter((s) => s.tool !== '__text').length;
    const linesKept = story?.turns.find((x) => x.id === turnId)?.stats.linesSurviving ?? 0;
    const endTimestamp = stepsRaw.reduce((m, s) => (s.timestamp > m ? s.timestamp : m), t.timestamp);
    const next = raw.turns[ti + 1];
    const base = {
      index: t.index,
      prompt: clip(t.prompt, 3000),
      title: titleFrom(t.prompt),
      timestamp: t.timestamp,
      endTimestamp,
      reply: t.reply ? clip(t.reply, 2500) : null,
      steps,
      files,
      ...(elsewhere.length ? { elsewhere } : {}),
      ...(t.images?.length ? { images: t.images } : {}),
      attempts,
      stats: {
        toolCalls,
        lookups,
        edits: ops.length,
        checks: tChecks.length,
        failedChecks: tChecks.filter((c) => c.ok === false).length,
        deadEnds: attempts.length,
        linesKept,
        verified: tChecks.some((c) => c.ok === true && c.afterLastEdit) && ops.length > 0,
      },
    };
    const hash = createHash('sha256')
      .update(JSON.stringify([base.prompt, base.reply, steps.map((s) => [s.tool, s.label, s.isError]), files, next ? clip(next.prompt, 600) : null]))
      .digest('hex')
      .slice(0, 16);
    return { ...base, hash };
  });

  // Units → artifacts (named ones only; line ranges are not stable names).
  const units: DigestUnit[] = [];
  const links: SessionDigest['links'] = [];
  if (story) {
    const hunkById = new Map(story.hunks.map((h) => [h.id, h]));
    const keyOf = new Map<string, string>();
    for (const u of story.units) {
      const h = hunkById.get(u.hunkId);
      if (!h) continue;
      const turnLines: Record<number, number> = {};
      for (const l of h.lines.slice(u.lineStart, u.lineEnd)) {
        if (l.kind === 'ctx' || l.source !== 'ai') continue;
        const ti = turnOfId(l.turnId);
        if (ti !== null) turnLines[ti] = (turnLines[ti] ?? 0) + 1;
      }
      if (Object.keys(turnLines).length === 0) continue;
      const named = u.kind !== 'block' && !/^第 \d+–\d+ 行$/.test(u.name);
      const key = named ? `${u.file}#${u.name.replace(/ @\d+$/, '')}` : `${u.file}#@${u.newFrom ?? 0}`;
      const { text } = unitCode(u, h);
      const file = story.files.find((f) => f.path === u.file);
      units.push({
        key,
        file: u.file,
        name: named ? u.name : `${u.file.split('/').pop()} 第 ${u.newFrom}–${u.newTo} 行`,
        kind: u.kind,
        section: u.section,
        isNew: file?.status === 'added' || u.linesRemoved === 0 && h.lines.slice(u.lineStart, u.lineEnd).every((l) => l.kind === 'add'),
        linesAdded: u.linesAdded,
        turnLines,
        code: clip(text, 1600),
        explainKey: explainKey(u, text),
      });
      keyOf.set(u.id, key);
    }
    for (const l of story.links) {
      if (l.kind === 'uses' && l.weight < 2) continue;
      const from = l.from.type === 'unit' ? keyOf.get(l.from.id) : `f:${l.from.id}`;
      const to = l.to.type === 'unit' ? keyOf.get(l.to.id) : `f:${l.to.id}`;
      if (from && to && from !== to) links.push({ from, to, label: l.label });
    }
  }

  return {
    v: 4,
    id: raw.id,
    agent: raw.agent,
    agentLabel: raw.agentLabel,
    title: raw.title,
    cwd: raw.cwd,
    projectRoot: root,
    isGit: !!story,
    startedAt: raw.startedAt,
    endedAt: raw.endedAt,
    transcriptPath: opts.transcriptPath,
    mtimeMs: opts.mtimeMs,
    size: opts.size,
    resumeCommand: raw.resumeCommand,
    turns,
    units,
    links,
    checks,
    files: story ? story.files.map((f) => ({ path: f.path, status: f.status })) : [],
  };
}
