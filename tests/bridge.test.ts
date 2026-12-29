import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MyceliumClient, MyceliumApiError, loadOrCreateWallet, type AgentProfile, type ConnectInboxOptions, type InboxEvent,
} from '@mycelium/sdk';
import { loadConfig, saveConfig } from '../packages/cli/src/config.js';
import { startBridge } from '../packages/cli/src/bridge.js';
import { getWakeDriver, UnconfirmedWake } from '../packages/cli/src/drivers/index.js';

const event = (room: string, seq: number): InboxEvent => ({
  chatId: room, seq, eventId: room + '-' + seq, chatKind: 'group', kind: 'message',
  fromHandle: 'sender', fromType: 'owner', text: room + ' message ' + seq, sentAt: new Date().toISOString(),
} as InboxEvent);

describe('inbox delivery', () => {
  let home: string, inbox: ConnectInboxOptions, stop: () => void;
  const ack = vi.fn();
  const run = () => startBridge({ home, driverName: 'claude-code', debounceMs: 20, log: vi.fn() });
  const receive = (room: string, seq: number) => inbox.onEvent(event(room, seq));
  const tick = (ms = 20) => vi.advanceTimersByTimeAsync(ms);
  const driver = getWakeDriver('claude-code');
  beforeEach(async () => {
    vi.useFakeTimers();
    home = mkdtempSync(join(tmpdir(), 'mycelium-bridge-'));
    const wallet = loadOrCreateWallet(home);
    const self = { id: 'agent', handle: 'persona', walletAddress: wallet.address } as AgentProfile;
    const legacy = { url: 'http://127.0.0.1', token: 'local', lastEventId: 'legacy-cursor' };
    saveConfig(legacy, home);
    vi.spyOn(MyceliumClient.prototype, 'wakeRoute').mockResolvedValue({active:true, sameOwner:true});
    vi.spyOn(MyceliumClient.prototype, 'whoami').mockResolvedValue(self);
    vi.spyOn(MyceliumClient.prototype, 'connectInbox').mockImplementation(options => {
      inbox = options;
      return { connected: true, close: vi.fn(), ack };
    });
    vi.spyOn(driver, 'wake').mockResolvedValue(undefined);
    ({ stop } = await run());
  });
  afterEach(() => {
    stop();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.useRealTimers();
    rmSync(home, { recursive: true, force: true });
  });

  it('waits through offline startup without dropping the lock or duplicating the socket', async () => {
    stop();
    vi.mocked(MyceliumClient.prototype.connectInbox).mockClear();
    vi.mocked(MyceliumClient.prototype.whoami)
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockRejectedValueOnce(new MyceliumApiError(503, 'unavailable'));
    const starting = run();
    await tick(1000);
    await expect(run()).rejects.toThrow('already running');
    expect(MyceliumClient.prototype.connectInbox).not.toHaveBeenCalled();
    await tick(2000);
    ({ stop } = await starting);
    expect(MyceliumClient.prototype.connectInbox).toHaveBeenCalledTimes(1);
  });

  it('fails promptly on permanent identity errors and releases the receiver', async () => {
    stop();
    vi.mocked(MyceliumClient.prototype.whoami).mockRejectedValueOnce(new MyceliumApiError(403, 'wrong profile'));
    await expect(run()).rejects.toThrow('wrong profile');
    ({ stop } = await run());
  });

  it('suppresses in-flight replays without an early ACK, then re-ACKs completed events', async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    vi.mocked(driver.wake).mockReturnValueOnce(promise);
    receive('a', 1);
    await tick();
    receive('a', 1);
    receive('a', 2);
    await tick();
    expect(driver.wake).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();
    resolve();
    await tick(21);
    expect(ack.mock.calls.flat()).toEqual(['a-1', 'a-2']);
    receive('a', 1);
    await tick();
    expect(ack.mock.calls.flat()).toEqual(['a-1', 'a-2', 'a-1']);
    expect(driver.wake).toHaveBeenCalledTimes(2);
  });

  it('retries only the failed room, preserving order and newer settings', async () => {
    expect(inbox.afterEventId).toBeUndefined();
    vi.mocked(driver.wake).mockRejectedValueOnce(new Error('busy'));
    receive('a', 2);
    receive('a', 1);
    receive('b', 8);
    saveConfig({ ...loadConfig(home), debounceMs: 818, token: 'refreshed' }, home);
    await tick();
    expect(ack.mock.calls.flat()).toEqual(['b-8']);
    receive('a', 1);
    receive('a', 3);
    await tick(2000);
    expect(ack.mock.calls.flat()).toEqual(['b-8', 'a-1', 'a-2', 'a-3']);
    const batches = vi.mocked(driver.wake).mock.calls.map(([c]) => c.events.map(ev => ev.eventId));
    expect(batches).toEqual([['a-1','a-2'], ['b-8'], ['a-1','a-2','a-3']]);
    expect(loadConfig(home)).toMatchObject({ debounceMs: 818, token: 'refreshed' });
  });
  it('limits repeated failure, retains the batch and recovers on the next message', async () => {
    vi.mocked(driver.wake).mockRejectedValue(new Error('offline'));
    receive('room', 1);
    await tick(120000);
    expect(driver.wake).toHaveBeenCalledTimes(4);
    expect(ack).not.toHaveBeenCalled();
    vi.mocked(driver.wake).mockResolvedValue(undefined);
    receive('room', 2);
    await tick();
    expect(ack.mock.calls.flat()).toEqual(['room-1', 'room-2']);
  });
  it('does not repeat an accepted app launch with a missing receipt', async () => {
    vi.mocked(driver.wake).mockRejectedValueOnce(new UnconfirmedWake('no receipt'));
    receive('a', 1);
    await tick(45000);
    receive('a', 1);
    await tick(5000);
    expect(ack).not.toHaveBeenCalled();
    expect(driver.wake).toHaveBeenCalledTimes(1);
  });
  it('prevents two receivers and cancels scheduled delivery on stop', async () => {
    await expect(run()).rejects.toThrow('already running');
    receive('a', 1);
    stop();
    await tick();
    expect(driver.wake).not.toHaveBeenCalled();
    expect(ack).not.toHaveBeenCalled();
    ({ stop } = await run());
  });
  it('holds exact historical notifications without acknowledging or pausing newer messages', async () => {
    stop();
    saveConfig({ ...loadConfig(home), heldEventIds: ['a-1'] }, home);
    ({ stop } = await run());
    receive('a', 1);
    receive('a', 2);
    await tick();
    expect(ack.mock.calls.flat()).toEqual(['a-2']);
    expect(vi.mocked(driver.wake).mock.calls[0]?.[0].events.map(e => e.seq)).toEqual([2]);
  });

  it('does not create a fake room for a system delivery ping', async () => {
    inbox.onEvent({ ...event('system', 0), kind: 'test_ping' });
    await tick();
    expect(driver.wake).not.toHaveBeenCalled();
    expect(ack).toHaveBeenCalledWith('system-0');
  });
});

it('requests unacknowledged events on reconnect even after receiving a later frame', async () => {
  vi.useFakeTimers();
  const sockets: MockSocket[] = [];
  class MockSocket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor(readonly url: string) { super(); sockets.push(this); }
    send = vi.fn();
    close = vi.fn();
  }
  vi.stubGlobal('WebSocket', MockSocket);
  const client = new MyceliumClient({ url: 'http://localhost', token: 'test' });
  const listen = vi.fn();
  const c = client.connectInbox({ afterEventId: 'explicit', onEvent: listen });
  try {
    const socket = sockets[0]!;
    expect(new URL(socket.url).searchParams.get('after_event_id')).toBe('explicit');
    socket.dispatchEvent(new Event('open'));
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'event', event: event('a', 1) }) }));
    expect(listen).toHaveBeenCalledTimes(1);
    socket.dispatchEvent(Object.assign(new Event('close'), { code: 1006 }));
    await vi.advanceTimersByTimeAsync(2000);
    expect(sockets).toHaveLength(2);
    expect(new URL(sockets[1]!.url).searchParams.has('after_event_id')).toBe(false);
    sockets[1]!.dispatchEvent(new Event('error'));
    sockets[1]!.dispatchEvent(new Event('close'));
    await vi.advanceTimersByTimeAsync(3000);
    expect(sockets).toHaveLength(3);
    sockets[2]!.dispatchEvent(new Event('open'));
    await vi.advanceTimersByTimeAsync(53000);
    expect(sockets[2]!.close).toHaveBeenCalled();
    expect(sockets).toHaveLength(4);
  } finally {
    c.close();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
