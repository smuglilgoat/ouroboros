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

try {
  const body = JSON.stringify({
    source: 'page',
    title: 'SDK Ingest Check',
    url: 'https://example.com/sdk-check',
    transcript: 'A kiwi is a berry.',
    capturedAt: '2026-11-17T00:00:00Z',
  });
  const res = await fetch(`http://127.0.0.1:${port}/ingest`, {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(300000),
  });
  const json = await res.json();
  assert.equal(json.ok, true, JSON.stringify(json));
  assert.match(json.ingest, /^done/, JSON.stringify(json));

  const file = path.join(tmp, 'inbox', json.file);
  assert.match(fs.readFileSync(file, 'utf8'), /status: processed/, 'capture marked processed');
  assert.match(run('git', ['log', '--oneline']), /ingest: 1 capture\(s\)/, 'ingest commit made');
  console.log('companion-sdk.test.mjs ✓');
} finally {
  child.kill();
}
