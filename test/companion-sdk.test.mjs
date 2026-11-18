// Live SDK path: boots the companion against a temp git repo with the model
// from companion/companion.config.json, POSTs one capture, and waits for the
// embedded agent to mark it processed. Skipped when no model is configured.
import assert from 'node:assert';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomInt } from 'node:crypto';

const realCfg = fileURLToPath(new URL('../companion/companion.config.json', import.meta.url));
const model = fs.existsSync(realCfg) ? JSON.parse(fs.readFileSync(realCfg, 'utf8')).model : '';
if (!model) {
  console.log('companion-sdk.test.mjs skipped — no model configured');
  process.exit(0);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-sdk-test-'));
const run = (cmd, args) => execFileSync(cmd, args, { cwd: tmp, encoding: 'utf8' });
run('git', ['init', '-b', 'main']);
run('git', ['config', 'user.email', 't@t']);
run('git', ['config', 'user.name', 't']);
fs.mkdirSync(path.join(tmp, 'inbox'));
fs.writeFileSync(
  path.join(tmp, 'AGENTS.md'),
  'On ingest: create one summary page under wiki/sources/, link it from index.md, append a line to log.md, ' +
    'then set the capture frontmatter to "status: processed". Never modify raw/.\n'
);
fs.writeFileSync(path.join(tmp, 'index.md'), '# Index\n');
fs.writeFileSync(path.join(tmp, 'log.md'), '# Log\n');
run('git', ['add', '-A']);
run('git', ['commit', '-m', 'init']);

const cfgFile = path.join(tmp, 'cfg.json');
const port = randomInt(20000, 40000);
fs.writeFileSync(cfgFile, JSON.stringify({ wikiDir: tmp, model, port }));

const child = spawn('node', [fileURLToPath(new URL('../companion/companion.mjs', import.meta.url)), cfgFile, '--headless'], { stdio: 'pipe' });
await new Promise((res) => {
  child.stdout.on('data', (d) => d.toString().includes('→') && res());
  setTimeout(res, 30000);
});

let tail = '';
child.stdout.on('data', (d) => {
  tail = (tail + d.toString()).slice(-4000);
});

try {
  const body = JSON.stringify({
    source: 'page',
    title: 'SDK Ingest Check',
    url: 'https://example.com/sdk-check',
    transcript: 'A kiwi is a berry.',
    capturedAt: '2026-11-17T00:00:00Z',
  });
  const t0 = Date.now();
  const res = await fetch(`http://127.0.0.1:${port}/ingest`, {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  const elapsed = Date.now() - t0;
  const json = await res.json();
  assert.equal(json.ok, true, JSON.stringify(json));
  // The POST is only an ack: the model run must not hold the response open.
  assert.equal(json.ingest, 'queued (1 file(s))', JSON.stringify(json));
  assert.ok(elapsed < 3000, `ack took ${elapsed}ms — the POST must not wait for the ingest`);

  // The run continues after the ack, so poll the repo for its end state:
  // frontmatter flipped to processed and that change committed at HEAD
  // (direct commit or the subagent's branch merged to main).
  const file = path.join(tmp, 'inbox', json.file);
  const processed = () => fs.existsSync(file) && /status: processed/.test(fs.readFileSync(file, 'utf8'));
  const committed = () => {
    try {
      return processed() && /status: processed/.test(run('git', ['show', `HEAD:inbox/${json.file}`]));
    } catch {
      return false;
    }
  };
  const deadline = Date.now() + 600_000;
  while (Date.now() < deadline && child.exitCode === null && !committed()) await new Promise((r) => setTimeout(r, 1000));
  assert.ok(processed(), `capture not marked processed\n${tail}`);
  assert.ok(committed(), `processed capture not committed at HEAD\n${tail}`);
  console.log(`companion-sdk.test.mjs ✓ (ack ${elapsed}ms, processed after ${Date.now() - t0}ms)`);
} finally {
  child.kill();
}
