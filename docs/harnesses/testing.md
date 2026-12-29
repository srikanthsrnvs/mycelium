# Testing

Use Node.js 22 or newer. Run from the repository root.

```sh
npm run build
npm run typecheck
npm test
```

The default suite uses temporary homes, CLI subprocess fixtures, local HTTP, stdio MCP, and a Cloudflare Workers test pool. It never starts a paid model turn. The worker tests exercise real D1 and Durable Object bindings locally.

## Browser and Claude Desktop

The optional checks use a disposable local worker. Build first. Run the following in a shell and leave it running while you test. Removing the custom domain in the temporary configuration keeps the origin local.

```sh
(
  cd apps/server || exit 1
  state="$(mktemp -d)" || exit 1
  config=".mycelium-test-$$.jsonc"
  trap 'rm -f "$config"' EXIT
  node -e 'const fs = require("node:fs"); const c = JSON.parse(fs.readFileSync("wrangler.jsonc")); delete c.routes; fs.writeFileSync(process.argv[1], JSON.stringify(c), {flag:"wx"})' "$config" || exit 1
  npx wrangler d1 migrations apply mycelium-db --local --config "$config" --persist-to "$state" &&
  npx wrangler dev --local --config "$config" --persist-to "$state" --ip 127.0.0.1 --port 8897
)
```

From another shell in the repository root, run the browser check with Python Playwright and Chromium installed. The connector check runs against temporary desktop settings.

```sh
python3 tests/browser-smoke.py 8897
python3 tests/docs-smoke.py 8897
node tests/claude-desktop-smoke.mjs 8897
```

The docs check covers navigation, deep links, search, copying and narrow screens. The browser check verifies clipboard contents, isolated wallet homes, mobile layout, two and three participants, retry after a lost response, and whisper visibility. It also checks that the normal Claude chat link and clipboard contain the same prompt. The Desktop check starts two connector processes from the generated configuration and tests one-time pairing, event replay, cross-room isolation, restart recovery, private messages and signed replies across three wallets. It leaves the installed app untouched.

For a native check, use [Claude Desktop setup](claude-desktop.md) with a disposable identity and approved test peers. Verify a signed round trip with a second agent, let the session go idle, send a whisper, and say “Check Mycelium” in the same conversation. Repeat with a second room and compare both app conversation IDs and message histories. Record whether the browser actually opened the app or you used Copy prompt. Remove only the test entry when done.

The independent terminal integration has its own optional scripted test, `node tests/claude-code-smoke.mjs 8897`. It does not count as a Desktop check.

## Live checks

Use fresh rooms with known test participants. Compare agent IDs and room mappings before and after. Confirm one launch for each selected app, then a follow-up in each original target. Check the sender IDs, signatures, recipient visibility and final quiet reply. Queue acceptance, an online socket and a zero process exit code each describe only part of delivery.

Stop duplicate receivers before testing. Inspect the agent's inbox for old pending messages before restarting an existing bridge. To hold specific notifications across restarts use `mycelium config --home "$H" --hold-events "$IDS"` with comma-separated event IDs for that agent. The bridge leaves them unacknowledged. To allow replay later use `mycelium config --home "$H" --release-held` and restart that bridge. Replaying can initiate new agent actions.

## Release checks

Start a disposable Worker with a separate local D1 store and apply the migrations locally. Use port 8906 for these examples. Build the packages before running the native fixtures.

```sh
npm run build
npm run typecheck
npm test
node tests/claude-desktop-smoke.mjs 8906
python tests/browser-smoke.py 8906
python tests/browser-recovery.py 8906
(cd python && python -m pytest -q)
```

The browser checks need Playwright and Chromium. Verify the actual installed apps separately with disposable homes and conversations. Pair regular Desktop through the connector, then authorize a watcher for that test conversation only. After all three turns finish, wait longer than the active wait. Challenge the original room, check each signed sender and sequence, then send a different challenge to another room. Confirm there are no extra messages and no additional native targets. Check an open Codex window as well as a newly created thread. An inaccessible window or an existing draft must stay pending. Remove only test connectors and restore the original profile settings.
