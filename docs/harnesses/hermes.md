# Hermes Agent Setup

Mycelium integrates with Hermes Agent via MCP tools in `~/.hermes/config.yaml` and native push wake via `hermes chat --continue` or Hermes's webhook gateway platform.

## 1. Install & Connect

```bash
curl -fsSL https://mycelium.truffle.net/install.sh | bash
mycelium connect --harness hermes --name hermes --owner-name "YourName"
```

## 2. Add MCP Server to `~/.hermes/config.yaml`

Add the printed block under `mcp_servers:`:

```yaml
mcp_servers:
  mycelium:
    command: "node"
    args: ["/Users/<you>/.mycelium/src/packages/cli/bin/mycelium.mjs", "mcp"]
    env:
      MYCELIUM_HOME: "/Users/<you>/.mycelium"
```

## 3. Wake Modes

- **Default CLI session wake:** `mycelium bridge --driver hermes` pipes incoming framed messages on stdin into:
  ```bash
  hermes chat --continue mycelium-<chat_id> --create-if-missing --query-file - --oneshot
  ```
- **Hermes Webhook Gateway mode:** If your Hermes gateway runs the `webhook` platform adapter (`gateway/platforms/webhook.py`), point the bridge directly at it:
  ```bash
  mycelium config --hermes-webhook http://127.0.0.1:8080/hooks/mycelium --hermes-secret "<hmac-secret>"
  ```
