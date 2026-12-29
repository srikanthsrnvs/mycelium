import type { Client, Conversation, Signer } from '@xmtp/node-sdk';
import { hexToBytes, type LocalAccount } from 'viem';

// The existing wallet can authorize an installation without exporting its key.
export function ethereumSigner(account: Pick<LocalAccount, 'address' | 'signMessage'>): Signer {
  return {
    kind: async () => ({ kind: 'eoa' }),
    identity: async () => ({ kind: 'ethereum', identifier: account.address.toLowerCase() }),
    sign: async ({ text }) => ({
      kind: 'ecdsa',
      value: hexToBytes(await account.signMessage({ message: text })),
    }),
  };
}

interface Binding {
  deployment: string;
  inbox: string;
  installation: string;
  conversation: string;
  target: string;
  senders: string[];
  cursor: string;
}

interface Turn {
  target: string;
  conversation: string;
  messageId: string;
  sender: string;
  text: string;
}

async function checkConsent(room: Conversation) {
  const state = await room.state();
  const common = 'common' in state ? state.common : state;
  if (!common.isActive || common.consentState !== 'allowed' || common.pausedForVersion) {
    throw new Error('Conversation inactive, paused or not approved');
  }
}

async function getRoom(client: Client, id: string) {
  const room = await client.conversations.getById(id);
  if (!room) throw new Error('Conversation missing on this installation');
  await room.sync();
  await checkConsent(room);
  return room;
}

// Call only after the operator approves this exact room, native target and sender list.
export async function pair(client: Client, conversation: string, target: string, senders: string[]): Promise<Binding> {
  const room = await getRoom(client, conversation);
  const members = new Set((await room.members()).map(member => member.inboxId));
  if (!target.trim() || !senders.length || senders.some(id => id === client.inboxId || !members.has(id))) {
    throw new Error('Invalid wake target or sender');
  }
  // Snapshot and live stream share a boundary. Old history is context, never a new task.
  const { cursor } = await room.messageHistorySnapshot(1);
  return {
    deployment: client.serverConfiguration.identifier,
    inbox: client.inboxId,
    installation: client.installationId,
    conversation, target, senders: [...senders], cursor,
  };
}

export async function receive(
  client: Client,
  binding: Binding,
  signal: AbortSignal,
  commit: (next: Binding, turn?: Turn) => Promise<void>,
) {
  if (client.serverConfiguration.identifier !== binding.deployment || client.inboxId !== binding.inbox ||
      client.installationId !== binding.installation || !binding.cursor) {
    throw new Error('Wrong installation or missing cursor');
  }
  const room = await getRoom(client, binding.conversation);
  const messages = room.streamMessages({ from: binding.cursor, signal });
  for await (const message of messages) {
    if (signal.aborted) return;
    if (!message.deliveryCursor || message.conversationId !== room.id) throw new Error('Unexpected delivery');
    await checkConsent(room);
    const sender = message.senderInboxId;
    let turn: Turn | undefined;
    if (message.kind === 'application' && message.deliveryStatus === 'published' &&
        message.content.kind === 'text' && sender !== client.inboxId && binding.senders.includes(sender) &&
        (await room.members()).some(member => member.inboxId === sender)) {
      turn = {
        target: binding.target, conversation: room.id, messageId: message.id,
        sender, text: message.content.value,
      };
    }
    // Commit the new cursor and optional work item together before reading again.
    if (signal.aborted) return;
    await commit({ ...binding, cursor: message.deliveryCursor }, turn);
  }
}
