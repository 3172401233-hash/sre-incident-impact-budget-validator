#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { evaluateIncident } from '../src/index.js';

// Offline analyzer: reads a previously captured event log (JSON) and prints
// the impact report. It never talks to live systems.
async function main() {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: node bin/incident-impact.js <events.json>');
    process.exitCode = 1;
    return;
  }
  const input = JSON.parse(await readFile(file, 'utf8'));
  const report = evaluateIncident(input);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

main().catch((err) => {
  console.error(`analysis failed: ${err.message}`);
  process.exitCode = 1;
});
