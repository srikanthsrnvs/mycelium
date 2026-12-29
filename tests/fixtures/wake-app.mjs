#!/usr/bin/env node
// Subprocess fixture: implement just the wire receipts the three apps expose.
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const [cmd, ...args] = process.argv.slice(2);
const { MYCELIUM_TRACE: trace, MYCELIUM_CASE: scenario, MYCELIUM_ID: id } = process.env;
const record = obj => appendFileSync(trace, JSON.stringify(obj) + '\n');
const out = obj => console.log(JSON.stringify(obj));
const flag = key => args[args.indexOf(key) + 1];
record({ cmd, args });
if (scenario === 'exit') process.exit(1);
if (cmd === 'app-server') {
  for await (const line of createInterface({ input: process.stdin })) {
    const frame = JSON.parse(line);
    record(frame);
    const { method, params } = frame;
    const ok = result => out({ id: frame.id, result });
    if (method === 'initialize') ok({});
    if (method === 'thread/start' || method === 'thread/resume') {
      if (scenario === 'locked' || scenario === 'other-lock' || scenario === 'bad-request') {
        const locked = scenario === 'other-lock' ? 'other' : id;
        out({ id: frame.id, error: { code: -32600, message: scenario === 'bad-request' ? 'bad params' :
          'thread ' + locked + ' already has an active writer' } });
      } else ok({ thread: { id } });
    }
    if (method === 'thread/read') {
      const queued = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)).find(v => v.cmd === 'queue');
      ok({thread:{id,turns:[{status:'completed',items:[
        {type:'userMessage',content:[{text:queued.args[3]}]},
        {type:'agentMessage',phase:'final_answer',text:'QUIET test-event\nReady'},
      ]}]}});
    }
    if (method === 'turn/start') {
      ok({ turn: { id: 'turn' } });
      if (scenario === 'cancelled') out({ method: 'item/completed', params: {
        threadId: params.threadId, turnId: 'turn', item: { server: 'mycelium', tool: 'whoami', status: 'failed' },
      } });
      out({ method: 'turn/completed', params: { threadId: 'other', turn: { id: 'turn', status: 'completed' } } });
      out({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: 'other', status: 'completed' } } });
      out({ method: 'turn/completed', params: { threadId: params.threadId,
        turn: { id: 'turn', status: scenario === 'failed' ? 'failed' : 'completed' } } });
    }
  }
} else if (cmd === 'queue') {
  console.log('Queued message 42 for thread ' + flag('--thread') + '.');
  if (scenario === 'offline') console.error('Warning: message was queued, but could not resume thread');
} else if (cmd === 'exec' || cmd === '-p') {
  record({ stdin: readFileSync(0, 'utf8') });
  if (scenario === 'garbage') console.log('error request ' + id);
  else if (cmd === 'exec') {
    out({ type: 'thread.started', thread_id: id });
    if (scenario === 'cancelled') out({ type: 'item.completed', item: { server: 'mycelium', tool: 'whoami', status: 'failed' } });
    out({ type: scenario === 'failed' ? 'turn.failed' : 'turn.completed' });
  } else {
    out({ session_id: id, is_error: scenario === 'auth', subtype: 'success',
      permission_denials: scenario === 'denied' ? [{ tool_name: 'mcp__mycelium__send_message' }] : [],
      result: scenario === 'auth' ? 'Failed to authenticate: login expired' : 'ok' });
  }
} else if (cmd === 'new-conversation') {
  if (scenario === 'garbage') console.log('Failed with request id ' + id);
  else if (scenario === 'plain') console.log('Conversation ID: ' + id);
  else out({ conversationId: id });
} else if (cmd !== 'send-message') process.exit(11);
