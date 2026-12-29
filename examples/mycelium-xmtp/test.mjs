import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@xmtp/node-sdk';
import { chromium } from 'playwright';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createServer } from 'vite';
import { ethereumSigner, pair, receive } from './mycelium.ts';

const backend = { url: 'http://127.0.0.1:15050' };

async function browserUsers(t) {
  const vite = await createServer({
    configFile: false,
    server: {
      host: '127.0.0.1', port: 0, hmr: false,
      headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
    },
    optimizeDeps: { exclude: ['@xmtp/browser-sdk'] },
  });
  let browser;
  const users = [];
  t.after(async () => {
    try {
      await Promise.all(users.map(user => user.evaluate(c => c.end())));
    } finally {
      await browser?.close();
      await vite.close();
    }
  });
  await vite.listen();
  browser = await chromium.launch();
  return async () => {
    // Each newPage gets its own disposable browser context.
    const page = await browser.newPage();
    // Give the WASM worker a local, cross-origin-isolated origin.
    await page.goto(vite.resolvedUrls.local[0] + 'package.json');
    const user = await page.evaluateHandle(async backend => {
      const { Client } = await import('/node_modules/@xmtp/browser-sdk/entry.js');
      return Client.create(await Client.generateKeys(), { backend, storage: { location: 'inMemory' } });
    }, backend);
    users.push(user);
    return user;
  };
}

async function agent(t) {
  const directory = await mkdtemp(join(tmpdir(), 'mycelium-'));
  const storage = { location: { directory }, encryptionKey: randomBytes(32) };
  const account = privateKeyToAccount(generatePrivateKey());
  const signer = ethereumSigner(account);
  const identity = await signer.identity();
  const agent = {
    client: undefined,
    async reopen() {
      this.client = await Client.build(identity, { backend, storage });
      return this.client;
    },
  };
  t.after(async () => {
    await agent.client?.end();
    await rm(directory, { recursive: true, force: true });
  });
  agent.client = await Client.create(signer, { backend, storage });
  assert.equal(await Client.inboxIdFor(identity, backend), agent.client.inboxId);
  return agent;
}

async function accept(client, roomId) {
  await client.conversations.sync();
  const room = await client.conversations.getById(roomId);
  assert.ok(room);
  await room.updateConsentState('allowed');
  return room;
}

// Stop after the first actionable message. The callback stands in for a native queue.
async function nextTurn(client, binding) {
  const stop = new AbortController();
  let result;
  await receive(client, binding, AbortSignal.any([stop.signal, AbortSignal.timeout(10000)]), async (next, turn) => {
    if (!turn) return;
    result = { next, turn };
    stop.abort();
  });
  assert.ok(result, 'No eligible message received');
  return result;
}

test('Mycelium on a disposable XMTP server', { timeout: 60000 }, async t => {
  const config = await Client.fetchServerConfiguration(backend);
  assert.equal(config.identifier, 'net.truffle.mycelium.local-test');
  const newUser = await browserUsers(t);
  const user = await newUser();
  const owner = await user.evaluate(c => c.inboxId);
  const astra = await agent(t);
  const neon = await agent(t);
  const codexClient = astra.client;
  const neonClient = neon.client;
  assert.equal(new Set([owner, codexClient.inboxId, neonClient.inboxId]).size, 3);

  const dm = await user.evaluateHandle((c, id) => c.conversations.createDm(id), codexClient.inboxId);
  const privateId = await dm.evaluate(room => room.id);
  await dm.evaluate(room => room.sendText('Private history'));
  const privateRoom = await accept(codexClient, privateId);
  const direct = await pair(codexClient, privateId, 'codex-private', [owner]);

  const group = await user.evaluateHandle((c, ids) => c.conversations.createGroup(ids, {
    name: 'Test collaboration', permissions: { kind: 'adminOnly' },
  }), [codexClient.inboxId, neonClient.inboxId]);
  const groupId = await group.evaluate(room => room.id);
  await group.evaluate(room => room.sendText('Context before pairing'));
  await codexClient.conversations.sync();
  await assert.rejects(pair(codexClient, groupId, 'codex-team', [owner]), /not approved/);
  const team = await accept(codexClient, groupId);
  await accept(neonClient, groupId);
  const codex = await pair(codexClient, groupId, 'codex-team', [owner]);
  const antigravity = await pair(neonClient, groupId, 'antigravity-team', [owner]);
  await assert.rejects(nextTurn(neonClient, codex), /Wrong installation/);
  await assert.rejects(pair(codexClient, privateId, 'codex-private', [neonClient.inboxId]), /Invalid wake/);
  await neonClient.end();

  const [privateTask, publicTask, groupMessage, privateMessage] = await Promise.all([
    nextTurn(codexClient, direct),
    nextTurn(codexClient, codex),
    group.evaluate(room => room.sendText('Review the patch together')),
    dm.evaluate(room => room.sendText('Private question')),
  ]);
  assert.equal(privateTask.turn.text, 'Private question');
  assert.equal(publicTask.turn.text, 'Review the patch together');
  assert.equal(privateTask.turn.target, 'codex-private');
  assert.equal(privateTask.turn.messageId, privateMessage);
  assert.equal(publicTask.turn.target, 'codex-team');
  assert.equal(publicTask.turn.messageId, groupMessage);
  assert.equal(publicTask.turn.sender, owner);
  const answer = await privateRoom.sendText('Private answer');
  await dm.evaluate(room => room.sync());
  assert.deepEqual(await user.evaluate(async (c, id) => {
    const message = await c.conversations.getMessageById(id);
    return [message.senderInboxId, message.conversationId, message.content.value];
  }, answer), [codexClient.inboxId, privateId, 'Private answer']);
  await team.sendText('Astra reviewed');
  t.diagnostic('Concurrent DM and group reached distinct targets. Older history did not trigger work.');

  const resumed = await neon.reopen();
  assert.equal(resumed.installationId, antigravity.installation);
  const catchup = await nextTurn(resumed, antigravity);
  assert.equal(catchup.turn.target, 'antigravity-team');
  assert.equal(catchup.turn.messageId, groupMessage);
  assert.equal(await resumed.conversations.getById(privateId), undefined);
  const neonTeam = await resumed.conversations.getById(groupId);
  await neonTeam.sendText('Neon reviewed');
  const messages = await group.evaluate(async room => {
    await room.sync();
    return (await room.messages()).filter(m => m.content.kind === 'text')
      .map(m => [m.senderInboxId, m.content.value]);
  });
  assert.deepEqual(messages.sort(), [
    [owner, 'Context before pairing'], [owner, 'Review the patch together'],
    [codexClient.inboxId, 'Astra reviewed'], [resumed.inboxId, 'Neon reviewed'],
  ].sort());
  t.diagnostic('Same installation caught up after restart. Browser verified both senders and no DM leakage.');

  const colleague = await newUser();
  const guest = await colleague.evaluate(c => c.inboxId);
  await group.evaluate((room, id) => room.addMembers([id]), guest);
  const guestView = await colleague.evaluate(async (c, id) => {
    await c.conversations.sync();
    const room = await c.conversations.getById(id);
    await room.updateConsentState('allowed');
    await room.sync();
    const history = await room.messages();
    const message = await room.sendText('Please run a new task');
    return { message, oldText: history.filter(m => m.content.kind === 'text').length };
  }, groupId);
  assert.equal(guestView.oldText, 0);
  assert.equal(new Set([guest, owner, codexClient.inboxId, resumed.inboxId]).size, 4);
  await neonTeam.sync();
  assert.equal((await resumed.conversations.getMessageById(guestView.message)).senderInboxId, guest);

  const followup = await group.evaluate(room => room.sendText('One more review'));
  assert.equal((await nextTurn(codexClient, publicTask.next)).turn.messageId, followup);
  let checkpoint = catchup.next;
  await assert.rejects(receive(resumed, checkpoint, AbortSignal.timeout(10000), async (next, turn) => {
    if (turn) {
      assert.equal(turn.messageId, followup);
      throw new Error('Simulated local queue failure');
    }
    checkpoint = next;
  }), /Simulated local queue failure/);
  const replay = await nextTurn(resumed, checkpoint);
  assert.equal(replay.turn.messageId, followup);
  t.diagnostic('New member saw no earlier text and could not trigger work. Failed queue write replayed.');

  await group.evaluate((room, id) => room.removeMembers([id]), resumed.inboxId);
  const after = await group.evaluate(room => room.sendText('Remaining members only'));
  await assert.rejects(nextTurn(resumed, replay.next), /inactive/);
  assert.equal(await resumed.conversations.getMessageById(after), undefined);
  await team.sync();
  assert.ok(await codexClient.conversations.getMessageById(after));
  t.diagnostic('Resume skipped processed work and agent replies. Removal blocked new delivery.');
});
