import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MyceliumClient, InboxEvent } from '@mycelium/sdk';
import { DesktopInbox } from '../packages/cli/src/claude-desktop.js';
import { saveConfig, saveThreadMapping } from '../packages/cli/src/config.js';
import { getWakeDriver } from '../packages/cli/src/drivers/index.js';

const chat = 'chat_12345678901234567890';
const cfg = { harness:'claude-desktop' as const, url:'http://localhost', agentId:'a' };
const event = { chatId:chat, eventId:'e1', seq:1, text:'question' } as InboxEvent;
const request = { room:chat, session:crypto.randomUUID(), wait_seconds:0 };
const reply = { ...request,event:event.eventId,reply:'answer' };
const receipt = { chatId:chat, senderId:'a', verifiedSig:true, text:'answer', quiet:true, seq:2 };
const makeClient = () => ({
  baseUrl:cfg.url,
  connectInbox:vi.fn(()=>({connected:true,close:vi.fn(),ack:vi.fn()})),
  desktopTurn:vi.fn(async (_chat:string,_session:string,_wait:number,ack?:string)=>({ event:ack ? null : event })),
  readChat:vi.fn(async ()=>({ chat:{id:chat,consent:'allowed'},context:[] })),
  sendMessage:vi.fn(async ()=>({chat:{id:chat},message:receipt})),
});

describe('Claude Desktop signed delivery',()=>{
  let home:string, client:ReturnType<typeof makeClient>, box:DesktopInbox;
  beforeEach(()=>{
    home=mkdtempSync(join(tmpdir(),'desktop-turn-'));
    saveConfig(cfg,home);
    client=makeClient();
    box=new DesktopInbox(home,client as unknown as MyceliumClient,'a','orbit');
  });
  afterEach(()=>{ box.close(); rmSync(home,{recursive:true,force:true}); });
  it('never interprets Claude as the command line driver',()=>{
    for (const name of ['claude','claude-desktop']) expect(()=>getWakeDriver(name)).toThrow('Claude Desktop');
  });
  it('returns pending work without acknowledging it, then skips only the specified event',async()=>{
    expect(await box.exchange(request)).toMatchObject({status:'pending',event:'e1'});
    expect(client.desktopTurn.mock.calls[0]?.[3]).toBeUndefined();
    expect(await box.exchange({...request,event:'e1',skip:true})).toEqual({status:'idle'});
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(client.desktopTurn).toHaveBeenLastCalledWith(chat,request.session,0,'e1');
  });
  it.each([{verifiedSig:false},{senderId:'other'},{chatId:'other'},{quiet:false},{text:'different'}])('keeps work pending after a bad receipt %j',async change=>{
    client.sendMessage.mockResolvedValueOnce({chat:{id:chat},message:{...receipt,...change}});
    await expect(box.exchange(reply)).rejects.toThrow('Unconfirmed');
    expect(client.desktopTurn.mock.calls.map(c=>c[3])).toEqual([undefined]);
  });
  it('reuses the receipt ID after an ambiguous network error',async()=>{
    client.sendMessage.mockRejectedValueOnce(new Error('dropped'));
    await expect(box.exchange(reply)).rejects.toThrow('dropped');
    expect(await box.exchange(reply)).toMatchObject({status:'idle',sent:2});
    expect(client.sendMessage.mock.calls).toEqual(Array(2).fill([{to:chat,text:'answer',quiet:true,clientMsgId:'desktop-e1'}]));
  });
  it('blocks simultaneous same-room turns until the first finishes',async()=>{
    const held=Promise.withResolvers<{event:null}>();
    client.desktopTurn.mockReturnValueOnce(held.promise);
    const first=box.exchange(request);
    await expect(box.exchange(reply)).rejects.toThrow('already a turn');
    held.resolve({event:null});
    expect((await first).status).toBe('idle');
    expect(client.sendMessage).not.toHaveBeenCalled();
  });
  it('refuses unapproved historical events, wrong profiles, and pre-existing thread bindings',async()=>{
    saveConfig({...cfg,heldEventIds:['e1']},home);
    await expect(box.exchange(reply)).rejects.toThrow('held');
    saveConfig({...cfg,agentId:'b'},home);
    await expect(box.exchange(reply)).rejects.toThrow('identity');
    saveConfig(cfg,home);
    saveThreadMapping(chat,{targetId:'old',harness:'codex',updatedAt:'before'},home);
    await expect(box.exchange(reply)).rejects.toThrow('another app');
    expect(client.sendMessage).not.toHaveBeenCalled();
  });
});
