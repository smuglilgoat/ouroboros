# ouroboros

Chrome extension + local companion that captures YouTube transcripts / page text
into a GitHub-hosted Obsidian wiki, ingested by `opencode` per the wiki's
AGENTS.md rules. See [PLAN.md](PLAN.md).

## Usage

**Extension** — `chrome://extensions` → Developer mode → "Load unpacked" →
select `extension/`. Open the popup → Settings: fill repo (`owner/repo`), PAT
(fine-grained, Contents read/write on that repo only), optional branch. Then:
popup button, or right-click → "Send to wiki".

**Companion** — runs the ingest + git commit/push from a local wiki clone, with
the embedded opencode SDK and a live OpenTUI dashboard:

```sh
cd companion
bun install
cp companion.config.example.json companion.config.json
# edit: wikiDir (local clone), model (e.g. "google/gemini-2.5-pro"), port, branch
bun run start                 # dashboard (Bun 1.3.14+)
node companion.mjs --headless # plain log; same HTTP server, for tests/pipes
```

`companion/package.json` adds two dependencies: `@opencode/sdk` (pinned to the
installed `opencode` CLI version) and `@opentui/core` (dashboard). Configure
`companion.config.json` as before; `model` is pinned per session, and the wiki
clone's permission prompts are auto-approved. `agent` (default `"Builder"`)
names the agent the ingest session runs as: it must be allowed to edit files,
because a planning agent will announce a handoff instead of ingesting. A run
whose captures are still `status: unprocessed` is reported as failed rather
than done, and a companion restart re-scans the inbox and retries leftovers.

`POST /ingest` is only an ack: it returns once the capture is written
(`ingest: "queued (N file(s))"`, or `skipped — no model configured`). The pull,
commit and push follow behind it, and pull/push are bounded at 2 minutes so a
dead remote can't stall the queue. The model run continues after that — the
extension's fetch lives in an MV3 service worker, which Chrome kills after ~5
minutes — so the outcome and the run's summary show up in the dashboard /
headless log, not in the response.

**Tests** — `node test/parse.test.mjs && node test/companion.test.mjs`, plus
`node test/companion-sdk.test.mjs` for the live SDK path (skipped without a
configured model).
