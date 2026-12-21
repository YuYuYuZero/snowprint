import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { PRODUCT, envVar } from './product.ts';

/** 'auto', 'off', a signed-in CLI ('claude-code', 'agy') or an API preset id (llm/catalog.ts). */
export type LlmProviderName = string;

export interface Config {
  agents: {
    'claude-code': {
      /** Command used to resume sessions and (optionally) as an LLM provider. */
      command: string;
      /** Claude Code config dirs to read transcripts from (each has a projects/ folder). */
      configDirs: string[];
    };
    agy: { command: string };
    /** Signed-in agent CLIs that can also summarize (no API key needed). */
    codex: { command: string };
    gemini: { command: string };
    qwen: { command: string };
  };
  llm: {
    /** Use the model on every review (turn off with --no-llm). */
    enabled: boolean;
    provider: LlmProviderName;
    /** Model id passed to the provider; null = provider default. */
    model: string | null;
    /** API root override (proxies, regional endpoints); required for the custom OpenAI-compatible provider. */
    baseUrl: string | null;
    timeoutSeconds: number;
    /** Model calls run at the same time. */
    concurrency: number;
  };
  observer: {
    /** Let the observer model distill each finished turn (rules always run). */
    llm: boolean;
    /** Sessions written to in the last N days are observed. */
    days: number;
    /** On start, distill up to this many recent turns per project that have no distillation yet. */
    backfillTurns: number;
    /** When the observer starts: how many recent sessions per project to outline (one model call each). */
    backfillOutlines: number;
    /** Fixed port for the observer page; null = pick a free one. */
    port: number | null;
  };
  /** Output language for generated text. */
  lang: 'zh' | 'en';
}

export const DEFAULT_CONFIG: Config = {
  agents: {
    'claude-code': { command: 'claude', configDirs: ['~/.claude'] },
    agy: { command: 'agy' },
    codex: { command: 'codex' },
    gemini: { command: 'gemini' },
    qwen: { command: 'qwen' },
  },
  llm: { enabled: true, provider: 'auto', model: null, baseUrl: null, timeoutSeconds: 300, concurrency: 4 },
  observer: { llm: false, days: 14, backfillTurns: 6, backfillOutlines: 3, port: null },
  lang: 'zh',
};

export function homeDataDir(): string {
  return envVar('HOME') ?? join(homedir(), PRODUCT.homeDir);
}

export function configPath(): string {
  return envVar('CONFIG') ?? join(homeDataDir(), 'config.json');
}

export function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2));
  return resolve(p);
}

/** Loads ~/.<product>/config.json merged over defaults, then env overrides. */
export function loadConfig(): { config: Config; path: string; exists: boolean } {
  const path = configPath();
  let user: Partial<Config> & Record<string, unknown> = {};
  const exists = existsSync(path);
  if (exists) {
    try {
      user = JSON.parse(readFileSync(path, 'utf8'));
    } catch (e) {
      throw new Error(`配置文件不是合法 JSON：${path}\n${(e as Error).message}`);
    }
  }
  const cc = { ...DEFAULT_CONFIG.agents['claude-code'], ...(user.agents?.['claude-code'] ?? {}) };
  const config: Config = {
    agents: {
      'claude-code': cc,
      agy: { ...DEFAULT_CONFIG.agents.agy, ...(user.agents?.agy ?? {}) },
      codex: { ...DEFAULT_CONFIG.agents.codex, ...(user.agents?.codex ?? {}) },
      gemini: { ...DEFAULT_CONFIG.agents.gemini, ...(user.agents?.gemini ?? {}) },
      qwen: { ...DEFAULT_CONFIG.agents.qwen, ...(user.agents?.qwen ?? {}) },
    },
    llm: { ...DEFAULT_CONFIG.llm, ...(user.llm ?? {}) },
    observer: { ...DEFAULT_CONFIG.observer, ...((user.observer as Partial<Config['observer']>) ?? {}) },
    lang: user.lang === 'en' ? 'en' : 'zh',
  };
  const envProvider = envVar('LLM');
  if (envProvider) config.llm.provider = envProvider;
  const envModel = envVar('LLM_MODEL');
  if (envModel) config.llm.model = envModel;
  return { config, path, exists };
}

/** Merges a patch into the user's config file (creating it from defaults) and returns the new file content. */
export function updateConfigFile(patch: (c: Record<string, unknown>) => void, path = configPath()): Record<string, unknown> {
  let user: Record<string, unknown> = {};
  if (existsSync(path)) user = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  else user = JSON.parse(JSON.stringify(DEFAULT_CONFIG)) as Record<string, unknown>;
  patch(user);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(user, null, 2) + '\n');
  return user;
}

export function writeDefaultConfig(path = configPath()): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n');
}

/**
 * Claude Code transcript roots: CLAUDE_CONFIG_DIR (if set) plus configured dirs.
 * Returns existing `<dir>/projects` folders, de-duplicated.
 */
export function claudeProjectRoots(config: Config, extraDirs: string[] = []): string[] {
  const dirs = [...extraDirs, ...(process.env.CLAUDE_CONFIG_DIR ? [process.env.CLAUDE_CONFIG_DIR] : []), ...config.agents['claude-code'].configDirs];
  const out: string[] = [];
  for (const d of dirs) {
    const abs = expandHome(d);
    const projects = /[\\/]projects$/.test(abs) ? abs : join(abs, 'projects');
    if (existsSync(projects) && !out.includes(projects)) out.push(projects);
  }
  return out;
}
