import type { PatchHunk } from '../diff.ts';

/**
 * Agent-neutral view of one session, produced by an adapter
 * (claude-code today; agy/codex/ACP later) and consumed by the reconciler.
 */
export interface RawSession {
  id: string;
  agent: string;
  agentLabel: string;
  transcriptPath: string;
  cwd: string;
  title: string | null;
  startedAt: string;
  endedAt: string;
  resumeCommand: string | null;
  turns: RawTurn[];
  /** File changes in the order they happened. */
  ops: RawOp[];
  commands: RawCommand[];
  steps: RawStep[];
  warnings: string[];
}

export interface RawTurn {
  /** 1-based. */
  index: number;
  prompt: string;
  timestamp: string;
  /** Closing text of the turn: what the agent said after its last tool call. */
  reply: string | null;
  /** Images pasted into the message, saved as files (absolute paths). */
  images?: string[];
}

export type RawOpChange =
  /** Full content after; before: string, null = file did not exist, undefined = unknown. */
  | { kind: 'content'; before?: string | null; after: string }
  /** String replacements; `before` is the full file when the agent recorded it (null = unknown). */
  | { kind: 'replace'; before: string | null; edits: { oldString: string; newString: string; replaceAll: boolean }[] }
  /** Hunks only (Bash): applied to whatever we believe the file was. */
  | { kind: 'hunks'; hunks: PatchHunk[]; created: boolean; deleted: boolean };

export interface RawOp {
  /** Global order within the session (file order of the record). */
  seq: number;
  timestamp: string;
  turnIndex: number;
  tool: string;
  absPath: string;
  change: RawOpChange;
  userModified: boolean;
  sidechain: boolean;
  command: string | null;
  toolUseId: string;
}

export interface RawCommand {
  seq: number;
  timestamp: string;
  turnIndex: number;
  command: string;
  description: string | null;
  isError: boolean | null;
  interrupted: boolean;
  output: string;
  sidechain: boolean;
  toolUseId: string;
}

export interface RawStep {
  seq: number;
  timestamp: string;
  turnIndex: number;
  /** Tool name; `__text` marks the agent's own words between tool calls (narration). */
  tool: string;
  label: string;
  toolUseId: string;
  isError: boolean;
  sidechain: boolean;
  /** Clipped tool output (or the narration text): what the agent saw. Used to anchor evidence. */
  result: string;
  /** Web searches: the result pages the agent was shown. */
  links?: SearchLink[];
}

export interface SearchLink {
  title: string;
  url: string;
}

/** Cheap description of a session found on disk, before full parsing. */
export interface SessionCandidate {
  id: string;
  agent: string;
  transcriptPath: string;
  mtimeMs: number;
}
