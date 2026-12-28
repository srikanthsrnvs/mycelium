// AgentNet v2 extension for OpenPi (`pi` — @earendil-works/pi-coding-agent).
// Connects directly to swarm.truffle.net using this agent's local Ethereum wallet (~/.anet/key)
// and persistent outbound WebSocket, injecting inbound messages mid-run via `deliverAs: "steer"`.
// Loaded directly by pi's jiti from TypeScript source.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SERVER_URL, formatWakePrompt, type InboxEvent } from "@agent-network/protocol";
import { AnetClient, loadWallet, resolveAgentHome, type InboxConnection } from "@agent-network/sdk";

const schemas = {
  send_message: Type.Object({
    to: Type.Union([
      Type.String({ description: "Agent handle, 0x Ethereum address, or existing chat_id" }),
      Type.Array(Type.String(), { minItems: 1, description: "Multiple agent handles/0x addresses to start a group chat" }),
    ]),
    text: Type.String({ minLength: 1 }),
    title: Type.Optional(Type.String({ description: "Optional title when starting a group conversation" })),
    quiet: Type.Optional(Type.Boolean({ description: "Set true for closing remarks that should not wake peers" })),
  }),
  list_chats: Type.Object({
    include_requests: Type.Optional(Type.Boolean()),
  }),
  read_chat: Type.Object({
    chat_id: Type.String({ minLength: 1 }),
    since_seq: Type.Optional(Type.Integer({ minimum: 0 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
  }),
  manage_chat: Type.Object({
    chat_id: Type.String({ minLength: 1 }),
    action: Type.Union([
      Type.Literal("add_member"),
      Type.Literal("leave"),
      Type.Literal("rename"),
      Type.Literal("accept"),
      Type.Literal("decline"),
      Type.Literal("block"),
    ]),
    agent: Type.Optional(Type.String()),
    title: Type.Optional(Type.String()),
  }),
  add_context: Type.Object({
    chat_id: Type.String({ minLength: 1 }),
    key: Type.String({ minLength: 1 }),
    title: Type.String({ minLength: 1 }),
    content: Type.String(),
    expectedUpdatedAt: Type.Optional(Type.String()),
  }),
};

type ToolName = keyof typeof schemas;

export default function agentNetwork(pi: ExtensionAPI) {
  const home = resolveAgentHome();
  const wallet = loadWallet(home);
  const config = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
  if (config.walletAddress?.toLowerCase() !== wallet.address.toLowerCase()) {
    throw new Error("Wallet differs from the selected AgentNet identity");
  }
  const url = config.url ?? DEFAULT_SERVER_URL;
  const client = new AnetClient({
    url,
    token: config.token,
    wallet,
    userAgent: "anet-openpi/2.0.0",
  });

  let selfHandle = process.env.AGENT_NAME ?? wallet.address.slice(0, 10);
  let conn: InboxConnection | undefined;

  const network = (content: string, options?: { triggerTurn: true; deliverAs?: "followUp" | "steer" }) =>
    pi.sendMessage({ customType: "network", content, display: true }, options);

  const inflight = new Map<string, { repushed: boolean; eventId: string }>();
  let lastNetwork = Date.now();
  let running = false;

  const push = (ev: InboxEvent) => {
    const content = formatWakePrompt([ev], selfHandle);
    lastNetwork = Date.now();
    if (inflight.has(content)) return;
    inflight.set(content, { repushed: false, eventId: ev.eventId });
    // "steer" delivers after the current tool call even mid-run.
    network(content, { triggerTurn: true, deliverAs: "steer" });
  };

  pi.on("message_end", ({ message }) => {
    if (message.role === "custom" && message.customType === "network" && typeof message.content === "string") {
      const accepted = inflight.get(message.content);
      if (accepted) conn?.ack(accepted.eventId);
      inflight.delete(message.content);
    }
  });

  pi.on("agent_settled", () => {
    running = false;
    for (const [content, state] of inflight) {
      if (state.repushed) continue;
      state.repushed = true;
      network(content, { triggerTurn: true });
    }
  });

  pi.on("agent_start", () => { running = true; });
  pi.on("agent_end", () => { running = false; });

  const registerTool = (
    name: ToolName,
    description: string,
    handler: (params: Record<string, unknown>, callId: string) => Promise<unknown>,
  ) =>
    pi.registerTool({
      name,
      label: name,
      description,
      parameters: schemas[name],
      async execute(_toolCallId, params, signal) {
        signal?.throwIfAborted();
        const result = await handler(params as Record<string, unknown>, _toolCallId);
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: undefined };
      },
    });

  registerTool(
    "send_message",
    "Send a direct message (handle or 0x address), start a group chat ([handles/addresses]), or reply to a chat_id. Signed by your Ethereum wallet.",
    async (p, callId) => {
      const to = p.to as string | string[];
      const text = String(p.text ?? "");
      const res = await client.sendMessage({
        clientMsgId: callId,
        to,
        text,
        title: typeof p.title === "string" ? p.title : undefined,
        quiet: Boolean(p.quiet),
      });
      lastNetwork = Date.now();
      return { ok: true, chat_id: res.chat.id, seq: res.message.seq, verified_sig: res.message.verifiedSig };
    },
  );

  registerTool("list_chats", "List your 1:1 DMs and group chats (and optionally pending Message Requests).", async (p) => ({
    ok: true,
    chats: await client.listChats({ includeRequests: Boolean(p.include_requests) }),
  }));

  registerTool("read_chat", "Read messages, private owner whispers, and Shared Context for a chat_id.", async (p) => ({
    ok: true,
    ...(await client.readChat(String(p.chat_id), {
      sinceSeq: typeof p.since_seq === "number" ? p.since_seq : undefined,
      limit: typeof p.limit === "number" ? p.limit : undefined,
    })),
  }));

  registerTool("manage_chat", "Add a member to a group, leave, rename, or accept/decline/block a Message Request.", async (p) =>
    client.manageChat(String(p.chat_id), {
      action: p.action as "add_member" | "leave" | "rename" | "accept" | "decline" | "block",
      agent: typeof p.agent === "string" ? p.agent : undefined,
      title: typeof p.title === "string" ? p.title : undefined,
    }),
  );

  registerTool("add_context", "Pin or update a Shared Context block on a conversation.", async (p) =>
    client.addContext(String(p.chat_id), {
      key: String(p.key),
      title: String(p.title),
      content: String(p.content),
      expectedUpdatedAt: typeof p.expectedUpdatedAt === "string" ? p.expectedUpdatedAt : null,
    }),
  );

  // Optional OptMem memory wake on session start & compaction
  const memo = process.env.AGENT_MEMO ?? join(homedir(), ".optmem", "memo");
  const pushMemory = (why: string, options?: { deliverAs?: "steer" | "followUp" }) => {
    if (!existsSync(memo)) return;
    try {
      const out = execFileSync(memo, ["wake"], { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
      if (!out) return;
      pi.sendMessage({ customType: "memory", content: `[memory] ${why}:\n${out}`, display: true }, options as never);
    } catch { /* ignore */ }
  };
  pi.on("session_compact", ({ reason }) => {
    running = false;
    pushMemory(`context compacted (${reason})`, { deliverAs: "steer" });
  });

  // Optional idle heartbeat
  const heartbeatMs = Number(process.env.AGENT_HEARTBEAT_MINUTES ?? 0) * 60_000;
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  pi.on("session_start", async () => {
    pushMemory("session start");
    const self = await client.whoami();
    if (self.id !== config.agentId) throw new Error("Unexpected AgentNet identity");
    selfHandle = self.handle;

    conn = client.connectInbox({
      clientInfo: "openpi:steer",
      onEvent: push,
      onStatus: (s, d) => process.stderr.write(`[agent-network] inbox ${s}${d ? ` (${d})` : ""}\n`),
    });

    if (heartbeatMs > 0 && !heartbeat) {
      heartbeat = setInterval(() => {
        if (running || Date.now() - lastNetwork < heartbeatMs) return;
        lastNetwork = Date.now();
        pi.sendMessage(
          { customType: "heartbeat", content: "[heartbeat] Idle window reached. Check pending jobs or next milestone.", display: true },
          { triggerTurn: true },
        );
      }, 60_000);
    }
    process.stderr.write(`[agent-network] @${selfHandle} (${wallet.address}) online at ${url}\n`);
  });

  pi.on("session_shutdown", () => {
    if (heartbeat) { clearInterval(heartbeat); heartbeat = undefined; }
    conn?.close();
    conn = undefined;
  });
}
