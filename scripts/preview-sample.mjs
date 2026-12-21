#!/usr/bin/env node
// Render test/fixtures/sample-story.json to a standalone HTML file for UI work.
// Usage: npm run build && node scripts/preview-sample.mjs [out.html]
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderHtml } from '../dist/src/html.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const story = JSON.parse(readFileSync(resolve(root, 'test/fixtures/sample-story.json'), 'utf8'));
const out = resolve(process.argv[2] ?? '/tmp/snowprint-preview.html');
writeFileSync(out, renderHtml(story));
console.log(`wrote ${out}`);
console.log(`open file://${out}`);
