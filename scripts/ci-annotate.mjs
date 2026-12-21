#!/usr/bin/env node
// CI helper: turn failing tests in a TAP file into GitHub annotations, which are
// readable on the run page (and through the API) without downloading the logs.
import { readFileSync } from 'node:fs';

const file = process.argv[2] ?? 'test-results.tap';
let lines;
try {
  lines = readFileSync(file, 'utf8').split(/\r?\n/);
} catch {
  console.log(`::error title=tests::no TAP output at ${file} (the test run crashed before reporting)`);
  process.exit(0);
}
const esc = (s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escProp = (s) => esc(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
let shown = 0;
for (let i = 0; i < lines.length && shown < 10; i++) {
  const m = /^(\s*)not ok \d+ - (.*)$/.exec(lines[i]);
  if (!m) continue;
  const block = [];
  for (let j = i + 1; j < lines.length; j++) {
    const t = lines[j].trim();
    if (t === '---') continue;
    if (t === '...') break;
    block.push(lines[j].slice(m[1].length));
  }
  const body = block.join('\n');
  if (/failureType: 'subtestsFailed'/.test(body)) continue;
  shown++;
  console.log(`::error title=${escProp(m[2].slice(0, 120))}::${esc(body.slice(0, 3500))}`);
}
if (!shown) console.log('::error title=tests::the run failed but no failing test was found in the TAP output');
