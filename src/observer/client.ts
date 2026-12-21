/**
 * Talking to a running observer from the CLI (and from agent hooks): find it
 * through ~/.<product>/observer/state.json, start it detached when asked.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { PACKAGE_ROOT } from '../html.ts';
import { PRODUCT } from '../product.ts';
import { observerDir } from './observer.ts';

export interface ObserverState {
  pid: number;
  port: number;
  token: string;
  startedAt: string;
  version: string;
}

export function statePath(): string {
  return join(observerDir(), 'state.json');
}

export function logPath(): string {
  return join(observerDir(), 'observer.log');
}

export function readState(): ObserverState | null {
  try {
    return JSON.parse(readFileSync(statePath(), 'utf8')) as ObserverState;
  } catch {
    return null;
  }
}

export function writeState(s: ObserverState): void {
  mkdirSync(observerDir(), { recursive: true });
  writeFileSync(statePath(), JSON.stringify(s), { mode: 0o600 });
}

export function clearState(pid: number): void {
  const s = readState();
  if (s && s.pid === pid) rmSync(statePath(), { force: true });
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function call(s: ObserverState, method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = 3000): Promise<{ status: number; data: unknown }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port: s.port, method, path: `/${s.token}/${path}`, headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}, timeout: timeoutMs },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode ?? 0, data: text ? JSON.parse(text) : null });
          } catch {
            resolve({ status: res.statusCode ?? 0, data: text });
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('观察员没有响应')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** The running observer, if any (verified by asking it). */
export async function running(): Promise<ObserverState | null> {
  const s = readState();
  if (!s || !pidAlive(s.pid)) return null;
  try {
    const r = await call(s, 'GET', 'api/status', undefined, 1500);
    return r.status === 200 ? s : null;
  } catch {
    return null;
  }
}

/** Starts the observer in the background unless it runs; waits until it answers. */
export async function ensureObserver(timeoutMs = 10_000): Promise<ObserverState> {
  const s = await running();
  if (s) return s;
  mkdirSync(observerDir(), { recursive: true });
  const out = openSync(logPath(), 'a');
  const bin = join(PACKAGE_ROOT, 'bin', `${PRODUCT.cli}.js`);
  const child = spawn(process.execPath, [bin, 'observe', 'run'], { detached: true, windowsHide: true, stdio: ['ignore', out, out], env: { ...process.env, [`${PRODUCT.envPrefix}_DAEMON`]: '1' } });
  child.unref();
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 250));
    const st = await running();
    if (st) return st;
    if (child.exitCode !== null) break;
  }
  throw new Error(`观察员没有启动，日志：${logPath()}`);
}

export function observerExists(): boolean {
  return existsSync(statePath());
}
