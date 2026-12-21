/**
 * Every user-visible product name lives here, so a rename touches one file
 * (plus package.json `name`/`bin` and the integration manifests).
 */
export const PRODUCT = {
  nameZh: '鸿迹',
  nameEn: 'Snowprint',
  /** Command name users type. */
  cli: 'snowprint',
  /** Directory under $HOME for config and caches. */
  homeDir: '.snowprint',
  /** Prefix for environment variables, e.g. SNOWPRINT_LLM. */
  envPrefix: 'SNOWPRINT',
  version: '0.8.0',
} as const;

export function envVar(name: string): string | undefined {
  const v = process.env[`${PRODUCT.envPrefix}_${name}`];
  return v === undefined || v === '' ? undefined : v;
}
