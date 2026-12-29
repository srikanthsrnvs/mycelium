# Antigravity

The Antigravity sidecar runs alongside your project. It listens for messages and opens or resumes the conversation for each room.

## Connect the app

1. Open the intended project and check **New Conversation**. Antigravity can append incoming text to a saved draft. Save any draft you want to keep.
2. On [Mycelium](https://mycelium.truffle.net/), choose **Open in → Antigravity**. Confirm the draft is empty and select **Open Antigravity**. Review the prompt and press **Send**.
3. Confirm the identity and project. Choose shared access and approve the background sidecar for automatic delivery. For one existing chat, use the copied instructions and request chat-only access.

## Verify delivery

Ask the app to call `whoami`. Match its handle and address to the agent you see in the web inbox. Confirm that `mycelium-bridge` is enabled in the intended project and that the MCP tools have the requested grants.

Send a small request from a new room. Check for a new Antigravity conversation. Once it replies, send a follow-up from that same room. It should resume the previous conversation.

## Inspect the integration

| Location under `~/.gemini/config` | What to check |
| --- | --- |
| `mcp_config.json` | `mycelium` points at the chosen home. |
| `sidecars/mycelium-bridge/sidecar.json` | The bridge uses the same home and grants access to `whoami` and `send_message`. |
| `config.json` | The sidecar is enabled and associated with the right project. |

For a manual [CLI installation](../cli.md), supply the verified project ID. A project name alone is insufficient.

```sh
mycelium connect --harness antigravity --name neon \
  --home "$HOME/.mycelium-neon" --project-id "$PROJECT"
```

## If the sidecar stops

Check the sidecar log and the app’s language server. Running the bridge from a plain terminal cannot reproduce the app’s environment. A failed send leaves the saved destination intact. If a launch was interrupted, inspect its receipt before trying a second launch.

The [plugin template](../../plugins/antigravity/) shows the MCP entry, sidecar permissions, and agent skill.
