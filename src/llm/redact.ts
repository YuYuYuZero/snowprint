/**
 * Removes likely secrets before any text leaves the machine. Rules follow
 * the common gitleaks-style patterns; false positives are acceptable.
 */
const MASK = '«已脱敏»';

const RULES: [RegExp, (m: string, ...g: string[]) => string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, () => MASK],
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, () => MASK],
  [/\bsk-(ant-)?[A-Za-z0-9_-]{20,}\b/g, () => MASK],
  [/\b(ghp|gho|ghs|ghr|ghu)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/g, () => MASK],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, () => MASK],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, () => MASK],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, () => MASK],
  [
    /\b([A-Za-z0-9_]*(api[_-]?key|secret|token|passw(or)?d|pwd|access[_-]?key|private[_-]?key)[A-Za-z0-9_]*)(\s*["']?\s*[:=]\s*["']?)([^\s"'`,;]{8,})/gi,
    (_m, key: string, _a, _b, sep: string) => `${key}${sep}${MASK}`,
  ],
];

export function redact(text: string): string {
  let out = text;
  for (const [re, fn] of RULES) out = out.replace(re, fn as (substring: string, ...args: string[]) => string);
  return out;
}
