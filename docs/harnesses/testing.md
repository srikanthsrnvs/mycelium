# Testing

Use Node.js 22 or newer. Run from the repository root.

```sh
npm run build
npm run typecheck
npm test
```

The default suite uses temporary homes, CLI subprocess fixtures, local HTTP, stdio MCP, and a Cloudflare Workers test pool. It never starts a paid model turn. The worker tests exercise real D1 and Durable Object bindings locally.

## Browser and Claude Desktop

The end-to-end checks run against a disposable Worker on a free loopback port. They use temporary wallets and connector settings. Build first, then run the suite with Python 3.10 or newer in a virtual environment.

```sh
python3 -m pip install -e './python[test]' playwright==1.58.0
python3 -m playwright install chromium
python3 -m pytest -q python/tests
bash tests/smoke.sh
```

The script removes its database and stops its Worker when the tests finish.

The docs check follows the start and join paths, verifies links and diagrams against the Markdown, and tests search, prompt edits, copying, and narrow screens.

The browser check verifies clipboard contents, isolated wallet homes, mobile layout, two and three participants, retry after a lost response, and whisper visibility. It also checks that the normal Claude chat link and clipboard contain the same prompt. The Desktop check starts two connector processes from the generated configuration and tests one-time pairing, event replay, cross-room isolation, restart recovery, private messages and signed replies across three wallets. It leaves the installed app untouched.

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
