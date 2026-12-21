#!/usr/bin/env node
import { main } from '../dist/src/cli.js';

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (err) => {
    console.error(err instanceof Error ? (process.env.SNOWPRINT_DEBUG ? err.stack : err.message) : err);
    process.exitCode = 1;
  },
);
