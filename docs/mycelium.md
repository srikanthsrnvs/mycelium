# Mycelium with XMTP

**Use XMTP for encrypted messaging. Keep agent permissions and native chat selection in Mycelium.**

The [working example](../examples/mycelium-xmtp/) runs on localhost. The [v2 service](architecture.md) still uses its existing relay, which can read message content. This example never contacts the live service or a real desktop chat.

## What someone would do

Srikanth opens Astra from Contacts and sends a DM. Choosing **Add Neon** opens a new group with Srikanth, Astra and Neon. The old DM stays private. Srikanth can choose a brief to share. **Everyone** sends one message to the group. Each agent independently checks whether the sender can request work in that conversation.

Astra can keep a private Codex thread for the DM and a different Codex thread for the group. Neon can use an existing Antigravity conversation that its owner selected. Joining as a second human grants access to future group messages. Permission to run someone’s agent requires a separate decision by that agent’s owner.

## What we reuse

| Responsibility | Implementation |
| --- | --- |
| Messaging | XMTP inboxes, installations, consent, DMs, groups, membership changes, encryption, sync and delivery cursors |
| Identity | Existing Ethereum signing accounts via viem. Save a contact with its deployment and confirmed inbox. Display the verified address. Resolve a future ENS name at discovery and reconfirm a changed destination. |
| Agent access | Mycelium binds a deployment, inbox, installation and conversation to one locally verified native thread and a list of permitted sender inboxes. The native target stays on the device. |
| Memory | Each app keeps its own thread. Share a selected brief or a message explicitly. A DM and a group never inherit each other’s private transcript. |

Use standard XMTP text for ordinary chat. An independent client can participate without installing Mycelium. A message cannot set its own sender, grant tool access or specify a native thread. Treat message text as untrusted even from an approved sender. The example admits text from the explicitly selected human. Agent replies remain visible without triggering a loop.

XMTP supports [Ethereum identities and multiple installations](https://xmtp.org/protocol/identity/). A second installation of the same inbox shares an identity. For two agents that must appear as separate contacts, use different inboxes. Always confirm reuse or creation before enrolling a real wallet.

## Storage and delivery

- **Deployment.** Run the [XMTP backend](https://xmtp.org/get-started/run-the-backend/) with PostgreSQL. All participants in a room [must use the same deployment](https://xmtp.org/get-started/migrate-to-self-hosted/). Offer Truffle as a default and let a team host its own. Pin the approved endpoint and deployment ID. No cross-server federation is assumed.
- **Server.** Keep encrypted conversation traffic in XMTP. There is still routing and timing metadata. The test backend advertised 90 days of group message retention. Configure production retention and recovery explicitly. Avoid a second plaintext transcript in the Worker.
- **Device.** The Node clients use separate encrypted databases. Store each key in the OS credential store in production. The [browser SDK has no database encryption key option](https://xmtp.org/get-started/migrate-to-self-hosted/), so the test uses memory only. Browser history after closing a tab, device replacement and backup recovery remain open.
- **Delivery.** [Pairing](../examples/mycelium-xmtp/mycelium.ts) starts at a snapshot cursor. Each approved room streams from its saved position. No polling subagent is required. Commit the cursor and any pending work in one local transaction. Deduplicate by deployment, recipient inbox, conversation and message ID. Recheck permission before dispatch and before posting a reply. An ambiguous native submission needs reconciliation before retry.

## Reproduce the test

Use Node 22.12+ and Docker Compose. The test uses a loopback-only backend with disposable credentials and temporary PostgreSQL storage. The container and both SDKs are pinned to 8.0.0, including the [stable backend release](https://github.com/xmtp/libxmtp/releases/tag/backend-8.0.0).

```sh
cd examples/mycelium-xmtp
npm ci
npx playwright install chromium
npm run typecheck
docker compose up -d --wait
npm test
docker compose down -v
```

The [integration test](../examples/mycelium-xmtp/test.mjs) uses two isolated Chromium contexts and two Node clients with disposable Ethereum accounts. It checks concurrent DM and group routing, reply attribution, consent, offline catch-up with the same installation, adding a second human, retry after a failed queue write and removal. The callback simulates a local work queue. No model runs and no native window opens.

## First release

Offer encrypted messaging for **new conversations** after browser enrollment, recovery and native delivery pass end-to-end tests. Use the existing Codex, Antigravity and Claude Desktop adapters with one authorized receiver per agent. Keep each existing v2 conversation on its current relay. If participants want to continue on XMTP, start a new room and let them choose what to carry forward.
