/**
 * Conversations from chat apps (ChatGPT, DeepSeek, Claude…), imported from
 * their account exports by `snowprint import` into one neutral file per
 * conversation under ~/.<product>/imports/<App>/<id>.json. Each app folder is
 * a project on the map; a file's mtime is the conversation's last update, so
 * the observer's "recent days" window applies to them as to agent sessions.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homeDataDir } from '../config.ts';
import { clipResult } from './claude-code.ts';
import { SessionBuilder, STEP_RESULT_MAX } from './common.ts';
import type { RawSession } from './types.ts';

export const CHAT_FORMAT = 'snowprint-chat/1';

export interface ChatMessage {
  role: 'user' | 'assistant' | 'tool';
  time: string | null;
  text: string;
  /** Tool messages: what kind (WebSearch, WebFetch, Python, Write, ImageGen, Read, or the app's name). */
  tool?: string;
  label?: string;
  isError?: boolean;
}

export interface ChatFile {
  format: typeof CHAT_FORMAT;
  agent: string;
  agentLabel: string;
  id: string;
  title: string | null;
  createdAt: string;
  updatedAt: string;
  messages: ChatMessage[];
}

export function importsRoot(): string {
  return join(homeDataDir(), 'imports');
}

export function isChatFile(path: string): boolean {
  return path.endsWith('.json') && path.startsWith(importsRoot());
}

export function parseChat(path: string): RawSession {
  const f = JSON.parse(readFileSync(path, 'utf8')) as ChatFile;
  if (f.format !== CHAT_FORMAT) throw new Error(`不是导入的对话文件：${path}`);
  const b = new SessionBuilder({ id: `${f.agent}-${f.id}`, agent: f.agent, agentLabel: f.agentLabel, transcriptPath: path, cwd: dirname(path), title: f.title, resumeCommand: null });
  let n = 0;
  for (const m of f.messages) {
    if (m.role === 'user') b.startTurn(m.text, m.time);
    else if (m.role === 'assistant') b.say(m.text, m.time);
    else {
      const st = b.step(m.tool ?? 'tool', m.label ?? m.tool ?? '', `tool-${n++}`, m.time);
      if (st) {
        st.result = clipResult(m.text, STEP_RESULT_MAX);
        st.isError = m.isError === true;
      }
    }
  }
  const s = b.done();
  if (f.createdAt && (!s.startedAt || s.startedAt === new Date(0).toISOString())) s.startedAt = f.createdAt;
  if (f.updatedAt && s.endedAt < f.updatedAt) s.endedAt = f.updatedAt;
  return s;
}
