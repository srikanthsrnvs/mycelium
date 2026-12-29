// Real Mycelium Worker + two real Desktop connector processes, no model or
// modifications to the signed-in user's Claude settings. Run after npm run build.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const port = Number(process.argv[2]);
assert(Number.isInteger(port) && port > 0 && port <= 65535, 'Pass a local Wrangler port');
const url = 'http://127.0.0.1:' + port;
const dir = mkdtempSync(join(tmpdir(), 'mycelium-desktop-test-'));
assert.notEqual(dir, homedir());
const cli = resolve('packages/cli/bin/mycelium.mjs');
const hosts = [];
const env = { HOME: dir, USERPROFILE: dir, APPDATA: join(dir,'appdata'), XDG_CONFIG_HOME: join(dir,'.config'), PATH: process.env.PATH };
const handle = 'desktop-' + crypto.randomUUID().slice(0,8);
const home = join(dir,handle);
const read = path => JSON.parse(readFileSync(path,'utf8'));
const connect = () => execFileSync(process.execPath,[cli,'connect','--harness','claude-desktop','--name',handle,'--url',url,'--home',home],{env,cwd:dir});
async function request(path, body, token) {
  const res = await fetch(url + path, { method:body ? 'POST':'GET', redirect:'error',
    headers: { Authorization:'Bearer ' + token, 'Content-Type':'application/json', Origin:url },
    body:body ? JSON.stringify(body) : undefined });
  assert(res.ok, path + ' HTTP ' + res.status);
  return res.json();
}
async function startHost() {
  const desktopDir = process.platform === 'darwin' ? join(dir,'Library','Application Support')
    : process.platform === 'win32' ? env.APPDATA : env.XDG_CONFIG_HOME;
  const launch = read(join(desktopDir,'Claude','claude_desktop_config.json')).mcpServers.mycelium;
  const host = new Client({name:'desktop-qa',version:'1'});
  hosts.push(host);
  await host.connect(new StdioClientTransport({...launch,env,stderr:'pipe'}));
  return async (name, args, reject = false) => {
    const result = await host.callTool({name:'mycelium_' + name,arguments:args});
    if (reject) { assert(result.isError, 'Expected rejection for ' + name); return; }
    assert(!result.isError, name + ' failed');
    return JSON.parse(result.content[0].text);
  };
}

try {
  connect();
  const original = read(join(home,'config.json'));
  connect();
  const cfg = read(join(home,'config.json'));
  assert.equal(cfg.agentId,original.agentId);
  assert.equal(cfg.walletAddress,original.walletAddress);
  const {code} = await request('/api/agents/open-link',{},cfg.token);
  const {sessionToken:owner} = await request('/api/auth/open',{code},cfg.token);
  const peers = [];
  for (const app of ['codex','neon']) {
    const peer = join(dir,app);
    const invite = await request('/api/claims/create',{},owner);
    execFileSync(process.execPath,[cli,'init','--home',peer,'--url',url,'--name',app + '-' + handle,'--claim',invite.code],{env,cwd:dir});
    peers.push(read(join(peer,'config.json')));
  }
  const [a,b] = await Promise.all([startHost(),startHost()]);
  for (const host of [a,b]) assert.equal((await host('identity',{})).agent_id,cfg.agentId);
  async function create(title, host) {
    const {chat} = await request('/api/chats/ensure',{fromAgentId:cfg.agentId,to:peers.map(p=>p.walletAddress),title},owner);
    const ref = '/api/chats/' + chat.id;
    await request(ref + '/messages',{text:title},owner);
    const {code} = await request(ref + '/desktop',{agentId:cfg.agentId},owner);
    const {session} = await host('join',{room:chat.id,code});
    await host('join',{room:chat.id,code},true);
    return {session,room:chat.id,wait_seconds:0};
  }
  const one = await create('First task',a);
  const two = await create('Second task',b);
  const ref = '/api/chats/' + one.room;
  await a('turn',{...one,room:two.room},true);
  const first = await a('turn',one);
  assert.equal(first.message.text,'First task');
  assert.deepEqual(await b('turn',one),first);
  const second = await b('turn',two);
  assert.equal(second.message.text,'Second task');
  await a('turn',{...one,event:second.event,reply:'misrouted'},true);
  await a('turn',{...one,event:first.event,skip:true,reply:'ambiguous'},true);
  await b('turn',{...two,event:second.event,skip:true});
  const waiting = a('turn',{...one,event:first.event,reply:'question',quiet:false,wait_seconds:10});
  const poll = await request('/api/inbox/poll?chat_id=' + one.room + '&wait=0',null,peers[1].token);
  if (!poll.events.some(e=>e.text==='question')) {
    const wake = await request('/api/inbox/poll?chat_id=' + one.room + '&wait=5',null,peers[1].token);
    assert(wake.events.some(e=>e.text==='question'));
  }
  await request(ref + '/messages',{text:'for a peer only',whisperAgentId:peers[0].agentId},owner);
  await request(ref + '/messages',{text:'peer answer'},peers[1].token);
  const response = await waiting;
  assert.equal(response.message.text,'peer answer');
  await hosts[0].close();
  const resumed = await startHost();
  assert.equal((await resumed('turn',one)).event,response.event);
  const done = {...one,event:response.event,reply:'finished'};
  assert.equal((await resumed('turn',done)).status,'idle');
  await b('turn',done,true);
  const history = await request(ref,null,owner);
  const sent = history.messages.filter(m=>m.senderId===cfg.agentId);
  assert.deepEqual(sent.map(m=>[m.text,m.verifiedSig,m.quiet]),[['question',true,false],['finished',true,true]]);
  assert((await b('turn',two)).status==='idle');
  assert.equal((await request('/api/chats/' + two.room,null,owner)).messages.length,1);
  console.log('Claude Desktop MCP passed. Two hosts, two rooms, three wallets, restart, replay, private whisper and signed replies.');
} finally {
  await Promise.all(hosts.map(c=>c.close()));
  rmSync(dir,{recursive:true,force:true});
}
