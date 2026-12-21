/**
 * API keys. `setup` saves them in ~/.<product>/credentials.json, readable by
 * the user only (on Windows the file sits in the user's profile, which other
 * users can't read by default). A key saved there wins over environment
 * variables, so a key set for this tool isn't overridden by one exported for
 * something else; without a saved key, the provider's usual variable is used.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homeDataDir } from '../config.ts';
import { envVar } from '../product.ts';
import type { Preset } from './catalog.ts';

export function credentialsPath(): string {
  return envVar('CREDENTIALS') ?? join(homeDataDir(), 'credentials.json');
}

function readAll(): Record<string, string> {
  try {
    const raw = JSON.parse(readFileSync(credentialsPath(), 'utf8')) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) if (typeof v === 'string' && v) out[k] = v;
    return out;
  } catch {
    return {};
  }
}

export function savedKey(providerId: string): string | null {
  return readAll()[providerId] ?? null;
}

export function saveKey(providerId: string, key: string): void {
  const path = credentialsPath();
  mkdirSync(dirname(path), { recursive: true });
  const all = { ...readAll(), [providerId]: key.trim() };
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(all, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    /* Windows: permissions come from the profile folder */
  }
}

export function removeKey(providerId: string): boolean {
  const all = readAll();
  if (!(providerId in all)) return false;
  delete all[providerId];
  writeFileSync(credentialsPath(), JSON.stringify(all, null, 2) + '\n', { mode: 0o600 });
  return true;
}

/** The key to use and where it came from; null when there is none. */
export function keyFor(preset: Preset): { key: string; from: string } | null {
  const saved = savedKey(preset.id);
  if (saved) return { key: saved, from: '已保存的 key' };
  for (const name of preset.envKeys) {
    const v = process.env[name];
    if (v && v.trim()) return { key: v.trim(), from: `环境变量 ${name}` };
  }
  return null;
}

export function hasSavedCredentials(): boolean {
  return existsSync(credentialsPath()) && Object.keys(readAll()).length > 0;
}

/** For messages: first and last few characters only. */
export function maskKey(key: string): string {
  return key.length <= 10 ? '••••' : `${key.slice(0, 4)}…${key.slice(-4)}`;
}
