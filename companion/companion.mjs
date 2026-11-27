#!/usr/bin/env bun
// Ouroboros wiki companion: receives captures from the extension, ingests them
// in-process with @opencode/sdk (per the wiki's AGENTS.md rules), commits and pushes.
// Run: bun companion.mjs [--headless] [path/to/companion.config.json]
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// --- config ------------------------------------------------------------
const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const cfgFile = args[0] || path.join(here, 'companion.config.json');
const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
// Trim strings so shell-style escapes / trailing spaces in JSON can't create bogus paths.
const cfgTrimmed = Object.fromEntries(
  Object.entries(cfg).map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v])
);
const { wikiDir, model = '', agent = 'Builder', port = 7781, branch = 'main', rulesFile = 'AGENTS.md', inboxDir = 'inbox' } = cfgTrimmed;
if (!wikiDir || !fs.existsSync(path.join(wikiDir, '.git'))) {
  console.error(`\x1b[31m✗ wikiDir must point at a git clone of your wiki\x1b[0m — got: ${JSON.stringify(wikiDir)}`);
  process.exit(1);
}
const inbox = path.join(wikiDir, inboxDir);

// --- logging -----------------------------------------------------------
// The live dashboard needs a TTY and Bun (OpenTUI's native core); anything
// else keeps the original plain log so tests and pipes stay untouched.
const HEADLESS = !process.stdout.isTTY || process.argv.includes('--headless') || cfgTrimmed.headless === true;
// ANSI only on the plain-log path: the dashboard renders styled text, not escapes.
const TTY = HEADLESS && process.stdout.isTTY && !('NO_COLOR' in process.env);
const paint = (code, s) => (TTY ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = (s) => paint(2, s);
const bold = (s) => paint(1, s);
const red = (s) => paint(31, s);
const green = (s) => paint(32, s);
const yellow = (s) => paint(33, s);
const cyan = (s) => paint(36, s);
const ts = () => new Date().toTimeString().slice(0, 8);
// Line colour by leading status glyph, reused by the dashboard.
const lineColor = (s) => {
  const c = s.trimStart()[0];
  return c === '✓' ? '#98c379' : c === '✗' ? '#e06c75' : c === '!' ? '#e5c07b' : '↻↣◆●'.includes(c) ? '#56b6c2' : '#a0a8b0';
};

let ui = null;
const log = (msg) => (ui ? ui.log(msg) : console.log(`${dim(ts())} ${msg}`));

// Small imperative OpenTUI dashboard: header, scrolling event log, last push.
async function createDashboard() {
  const { BoxRenderable, ScrollBoxRenderable, TextRenderable, createCliRenderer, t, fg } = await import('@opentui/core');
  const renderer = await createCliRenderer({ exitOnCtrlC: true, screenMode: 'alternate-screen' });
  const root = new BoxRenderable(renderer, { flexDirection: 'column', width: renderer.width, height: renderer.height });
  const queue = new TextRenderable(renderer, { content: t`${fg('#56b6c2')('queue')}  idle`, height: 1, paddingLeft: 1 });
  const footer = new TextRenderable(renderer, { content: t`${fg('#888888')('no push yet')}`, height: 1, paddingLeft: 1, paddingRight: 1 });
  root.add(
    new TextRenderable(renderer, {
      content: t`${fg('#56b6c2')('● companion')} ${fg('#888888')(`:${port} → ${wikiDir}`)}`,
      height: 1,
      paddingLeft: 1,
    })
  );
  root.add(
    new TextRenderable(renderer, {
      content: t`${fg('#888888')('inbox')} ${inboxDir}   ${fg('#888888')('model')} ${model || 'none'}`,
      height: 1,
      paddingLeft: 1,
    })
  );
  root.add(queue);
  // ScrollBox 0.9.2 collapses when mounted empty: seed one child before mount.
  const events = new ScrollBoxRenderable(renderer, {
    width: '100%',
    flexGrow: 1,
    flexBasis: 0,
    minHeight: 0,
    stickyScroll: true,
    stickyStart: 'bottom',
    border: true,
    title: 'events',
    borderColor: '#3a4250',
    contentOptions: { layoutMode: 'list' },
    verticalScrollbarOptions: { trackOptions: { foregroundColor: '#56b6c2', backgroundColor: '#22262d' } },
  });
  events.add(new TextRenderable(renderer, { content: '' }));
  root.add(events);
  root.add(footer);
  renderer.root.add(root);
  renderer.on('resize', () => {
    root.width = renderer.width;
    root.height = renderer.height;
  });
  const lines = [];
  return {
    log(msg) {
      for (const line of msg.split('\n')) {
        const content = `${dim(ts())} ${line}`.slice(0, Math.max(20, renderer.width - 4));
        const text = new TextRenderable(renderer, { content, fg: lineColor(line), height: 1, wrapMode: 'none' });
        lines.push(text);
        events.add(text);
        if (lines.length > 300) lines.shift().destroyRecursively();
        if (/pushed|push failed/.test(line)) footer.content = content;
      }
    },
    queue(names) {
      const label = names.length ? names.join(', ').slice(0, Math.max(10, renderer.width - 12)) : 'idle';
      queue.content = t`${fg('#56b6c2')('queue')}  ${label}`;
    },
    destroy() {
      renderer.destroy();
    },
  };
}

if (!HEADLESS) {
  try {
    ui = await createDashboard();
  } catch (e) {
    console.error(`dashboard unavailable (${e.message}); using plain log`);
  }
}

// --- git ---------------------------------------------------------------
// execFileSync (no shell) so titles/messages can't inject commands.
const git = (...a) => execFileSync('git', a, { cwd: wikiDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
// Network ops can block on a dead remote: bound them so the queue can't wedge.
const gitNet = (...a) => execFileSync('git', a, { cwd: wikiDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });

const slugify = (t) =>
  t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'capture';

const mdFor = (item) =>
  `---\nsource: ${item.source}\ntitle: ${JSON.stringify(item.title)}\nurl: ${item.url}\n` +
  `captured: ${item.capturedAt || new Date().toISOString()}\nstatus: unprocessed\n---\n\n${item.transcript}\n`;

function commitPush(message) {
  try { git('add', '-A'); } catch (e) { log(`${red('✗ git add failed')} ${(e.stderr || e.message).split('\n')[0]}`); }
  try {
    git('commit', '-m', message);
  } catch {
    // "nothing to commit" is the normal no-op case; real failures surface at push.
  }
  try {
    gitNet('push');
    log(`${green('✓ pushed')} ${dim(message)}`);
    return true;
  } catch (e) {
    log(`${red('✗ push failed')} ${(e.stderr || e.stdout || e.message).split('\n')[0]}`);
    return false;
  }
}

function mergeToMain(branch) {
  try {
    git('checkout', 'main');
    try {
      git('merge', '--ff-only', branch);
      log(`${green('✓ fast-forward')} ${dim(branch)}`);
    } catch {
      // main moved (e.g. obsidian-git vault backup) — take a real merge
      git('merge', '--no-edit', branch);
      log(`${yellow('◆ merge commit')} ${dim(`${branch} → main (main had moved)`)}`);
    }
    commitPush(`merge: ${branch}`);
  } catch (e) {
    log(`${red('✗ merge failed')} ${(e.stderr || e.message).split('\n')[0]}`);
  }
}

// --- embedded opencode host -------------------------------------------
let opencode = null;
let modelRef = null;
let eventsAbort = null;
let streamError = null;
const jobs = new Map(); // any session in a job tree -> { root, texts, pending, done }

// "provider/model#variant" -> session model ref (same split the CLI uses).
function parseModel(input) {
  const slash = input.indexOf('/');
  const hash = input.indexOf('#', slash + 1);
  const providerID = input.slice(0, slash);
  const id = input.slice(slash + 1, hash === -1 ? undefined : hash);
  const variant = hash === -1 ? undefined : input.slice(hash + 1);
  if (slash <= 0 || !id || (hash !== -1 && !variant)) throw new Error(`invalid model "${input}" — expected provider/model`);
  return { providerID, id, ...(variant ? { variant } : {}) };
}

if (model) {
  try {
    modelRef = parseModel(model);
    const { OpenCode } = await import('@opencode/sdk');
    opencode = await OpenCode.create();
    eventsAbort = new AbortController();
    (async () => {
      for await (const ev of opencode.events.subscribe({
        signal: eventsAbort.signal,
        types: [
          'session.created',
          'session.execution.succeeded',
          'session.execution.failed',
          'session.execution.interrupted',
          'session.tool.input.started',
          'session.tool.failed',
          'session.text.ended',
          'permission.asked',
        ],
      })) {
        const sid = ev.data?.sessionID;
        // Subagents run in child sessions (possibly in the background), so a
        // job ends only once its root and every spawned child have finished.
        const parentJob = ev.type === 'session.created' && ev.data.parentID && jobs.get(ev.data.parentID);
        if (parentJob) {
          parentJob.touch();
          jobs.set(ev.data.sessionID, parentJob);
          parentJob.pending.add(ev.data.sessionID);
          log(dim(`  child session ${ev.data.sessionID.slice(-6)}`));
          continue;
        }
        const job = sid && jobs.get(sid);
        job?.touch();
        // --auto equivalent: approve each ask once, never override a deny.
        if (ev.type === 'permission.asked' && sid) {
          await opencode.permission.reply({ sessionID: sid, requestID: ev.data.id, decision: 'once' });
          continue;
        }
        if (!job) continue;
        if (ev.type === 'session.tool.input.started') log(dim(`  tool ${ev.data.name}`));
        if (ev.type === 'session.tool.failed') log(red(`  tool failed ${ev.data.error?.message || ''}`));
        if (ev.type === 'session.text.ended') job.texts.push({ sid, text: ev.data.text });
        if (ev.type.startsWith('session.execution.') && ev.type !== 'session.execution.started') {
          if (sid === job.root) job.outcome = ev;
          job.pending.delete(sid);
          if (job.outcome && job.pending.size === 0 && !job.settled) {
            job.settled = true;
            job.done(job.outcome);
          }
        }
      }
    })().catch(async (e) => {
      if (!eventsAbort.signal.aborted) {
        streamError = e;
        log(red(`✗ event stream ended: ${e.message}`));
        await Promise.all([...new Set(jobs.values())].map((job) => job.fail(`event stream ended: ${e.message}`)));
      }
    });
  } catch (e) {
    log(red(`✗ opencode SDK failed to start: ${e.message}`));
    ui?.destroy();
    process.exit(1);
  }
}

async function ingest(files, extraInstructions = '') {
  if (streamError) throw new Error(`opencode event stream unavailable (${streamError.message}) — restart the companion`);
  const list = files.map((f) => path.join(inboxDir, f)).join('\n  - ');
  log(`${cyan('↻ ingest')} ${files.length} file(s) via ${cyan(model)}`);
  log(dim(`  ${files.map((f) => path.join(inboxDir, f)).join(', ')}`));
  const extra = extraInstructions
    ? `\n\nAdditional instructions from the user (follow if compatible with ${rulesFile}; ${rulesFile} wins on conflict):\n${extraInstructions}`
    : '';
  const prompt =
    `New capture(s) in ${inboxDir}/:\n  - ${list}\n\n` +
    `Read ${rulesFile} and ingest each capture into the wiki per those rules: ` +
    `create/update the appropriate notes with proper links, update index.md and log.md ` +
    `as the rules require, then set each capture file's frontmatter to "status: processed" ` +
    `(inbox files only — never touch anything under raw/).\n\n` +
    `You are the ingest worker in a headless pipeline: never end your turn by announcing a handoff — ` +
    `if you delegate, call the subagent tool yourself, and the turn is not done until each capture says "status: processed".${extra}`;
  // The host picks the project from this Location, so no cwd juggling is needed.
  const session = await opencode.sessions.create({
    title: `ingest ${files.length} capture(s)`,
    location: { directory: wikiDir },
    model: modelRef,
    agent,
  });
  let resolveDone;
  const done = new Promise((r) => (resolveDone = r));
  const job = { root: session.id, texts: [], pending: new Set([session.id]), settled: false, done: resolveDone };
  job.fail = async (message) => {
    if (job.settled) return;
    job.settled = true;
    // Stop the run before the caller commits, or late writes land after the push.
    await Promise.all(
      [...jobs].filter(([, entry]) => entry === job).map(([id]) => opencode.sessions.interrupt({ sessionID: id }).catch(() => {}))
    );
    job.done({ type: 'session.execution.failed', data: { sessionID: session.id, error: { message } } });
  };
  // Belt for a stream/child that never reports back: refuse to wedge the queue.
  // Idle events reset the stall timer; the cap only catches a run that trickles forever.
  const cap = setTimeout(() => job.fail('timed out after 60 minutes'), 60 * 60_000);
  const stall = () => job.fail('stalled — no SDK events for 5 minutes');
  job.idle = setTimeout(stall, 5 * 60_000);
  job.touch = () => { clearTimeout(job.idle); job.idle = setTimeout(stall, 5 * 60_000); };
  jobs.set(session.id, job);
  try {
    const prompted = opencode.sessions.prompt({ sessionID: session.id, text: prompt }).catch((e) => job.fail(`prompt failed: ${e.message}`));
    // Race so a hung prompt cannot outlive the belt either.
    await Promise.race([prompted, done]);
    const outcome = await done;
    const text = job.texts.map((entry) => entry.text).join('\n').trim();
    const ok = outcome.type === 'session.execution.succeeded';
    log(ok ? green('✓ opencode finished') : red(`✗ opencode ${outcome.type.split('.').pop()}: ${outcome.data?.error?.message || ''}`));
    if (text) log(dim(`  summary: ${text.split('\n').filter(Boolean).at(-1).slice(0, 220)}`));
    // The session outcome is not the deliverable: a run can "succeed" while
    // ending on an announced handoff and leaving the captures untouched.
    const unprocessed = ok ? files.filter(isUnprocessed).length : 0;
    if (unprocessed) log(red(`✗ ingest incomplete: ${unprocessed} capture(s) still unprocessed`));
    try {
      const current = git('branch', '--show-current').trim();
      // A subagent may leave work on its own branch: commit it before the
      // checkout in mergeToMain, or the dirty tree blocks the switch.
      if (current && current !== 'main') {
        try { git('add', '-A'); git('commit', '-m', `ingest: ${files.length} capture(s)`); } catch {}
        mergeToMain(current);
      } else commitPush(`ingest: ${files.length} capture(s)`);
    } catch (e) {
      log(`${red('✗ post-ingest git failed')} ${(e.stderr || e.message).split('\n')[0]}`);
    }
    return !ok
      ? `failed — ${outcome.data?.error?.message || outcome.type}`
      : unprocessed
        ? `failed — ${unprocessed} capture(s) still unprocessed`
        : `done (${files.length} file(s))`;
  } finally {
    clearTimeout(job.idle);
    clearTimeout(cap);
    for (const [id, entry] of jobs) if (entry === job) jobs.delete(id);
  }
}

// Serialize whole jobs: two captures in a row must not race on git.
let chain = Promise.resolve();

const isUnprocessed = (f) => {
  try {
    return /status:\s*unprocessed/.test(fs.readFileSync(path.join(inbox, f), 'utf8'));
  } catch {
    return true; // missing capture = not ingested
  }
};

// Also pick up any raw captures the extension committed via the GitHub fallback.
function scanUnprocessed() {
  if (!fs.existsSync(inbox)) return []; // a fresh clone has no inbox until the first capture
  return fs.readdirSync(inbox).filter((f) => f.endsWith('.md')).filter(isUnprocessed);
}

// Ingest whatever the inbox still holds — shared by a capture POST and the boot scan.
async function ingestPending(extraInstructions = '') {
  const pending = scanUnprocessed();
  ui?.queue(pending);
  if (!model || !pending.length) {
    ui?.queue([]);
    return;
  }
  try {
    await ingest(pending, extraInstructions);
  } catch (e) {
    log(`${red('✗ ingest failed')} ${e.message}`);
  } finally {
    ui?.queue([]);
  }
}

async function processCapture(item) {
  try {
    gitNet('pull', '--ff-only', 'origin', branch);
    log(`${green('✓ pulled')} ${dim(`origin/${branch}`)}`);
  } catch (e) {
    log(`${yellow('! pull skipped')} ${(e.stderr || e.message).split('\n')[0]}`);
  }
  commitPush(`capture: ${item.title.replace(/"/g, '')}`);
  await ingestPending(item.extraInstructions || '');
}

http
  .createServer((req, res) => {
    // Loopback Host only: also blocks DNS-rebinding pages that reach 127.0.0.1.
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(req.headers.host || '')) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (req.method === 'POST' && req.url === '/ingest') {
      // JSON only: a web page can't send this without a CORS preflight we never allow.
      if (!/^application\/json\b/.test(req.headers['content-type'] || '')) {
        res.writeHead(415);
        res.end();
        return;
      }
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        let item;
        try {
          item = JSON.parse(body);
        } catch (e) {
          log(`${red('✗ bad request')} ${e.message}`);
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: e.message }));
          return;
        }
        // Sent once the capture file is written, before any git or model work.
        const ack = (result) => {
          if (res.writableEnded) return;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(result));
        };
        // The extension awaits this POST inside an MV3 service worker, which Chrome
        // force-terminates after ~5 minutes: write the file and ack before git runs.
        try {
          fs.mkdirSync(inbox, { recursive: true });
          // shortcut: the write precedes the pull, so a same-named capture already on
          // the remote (GitHub-fallback write during a companion outage, same
          // title+day) makes pull/push fail until one manual pull; revisit if
          // fallback duplicates become common.
          const name = `${new Date().toISOString().slice(0, 10)}-${slugify(item.title)}.md`;
          fs.writeFileSync(path.join(inbox, name), mdFor(item));
          log(`${cyan('↣ capture')} ${bold(item.title.slice(0, 70))}${item.title.length > 70 ? dim('…') : ''}`);
          log(`${green('✓ saved')} ${dim(path.join(inboxDir, name))}`);
          const localPending = scanUnprocessed();
          ui?.queue(localPending);
          ack({
            ok: true,
            file: name,
            ingest: model ? `queued (${localPending.length} file(s))` : 'skipped — no model configured',
          });
        } catch (e) {
          log(`${red('✗ capture failed')} ${e.message}`);
          if (!res.writableEnded) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: e.message }));
          }
          return;
        }
        const job = chain.then(() => processCapture(item));
        chain = job.catch(() => {});
        job.catch((e) => log(`${red('✗ capture failed')} ${e.message}`));
      });
    } else {
      res.writeHead(404);
      res.end();
    }
  })
  .listen(port, '127.0.0.1', () => {
    log(
      `${bold(green('● companion'))} ${cyan(`:${port}`)} → ${bold(wikiDir)}\n` +
        `  inbox: ${inboxDir}   model: ${model ? cyan(model) : yellow('none')}`
    );
    // Self-heal after a failed or interrupted run: a restart picks up leftovers.
    // On the chain so it cannot race a capture POST arriving right after boot.
    chain = chain
      .then(async () => {
        try {
          gitNet('pull', '--ff-only', 'origin', branch);
          log(`${green('✓ pulled')} ${dim(`origin/${branch}`)}`);
        } catch (e) {
          log(`${yellow('! pull skipped')} ${(e.stderr || e.message).split('\n')[0]}`);
        }
        const leftover = scanUnprocessed();
        if (!leftover.length) return;
        log(`${cyan('↻ startup scan:')} ${leftover.length} leftover capture(s)`);
        if (model) await ingestPending();
      })
      .catch((e) => log(`${red('✗ startup scan failed')} ${e.message}`));
  })
  .on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      console.error(`${red('✗ port')} ${port} ${red('is already in use — another companion is running')}\n` +
        `  ${dim('stop it with: pkill -f companion.mjs')}`);
      process.exit(1);
    }
    throw e;
  });
