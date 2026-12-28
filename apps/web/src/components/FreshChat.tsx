import { useEffect, useRef, useState } from 'react';
import { ArrowUp, Check, X } from 'lucide-react';
import { api, type AgentProfile, type ChatSummary } from '../api';
import { Painting } from './Painting';
import './fresh-chat.css';

const appNames: Record<string, string> = {
  codex: 'Codex', antigravity: 'Antigravity', 'claude-desktop': 'Claude Desktop', 'claude-code': 'Claude Code', hermes: 'Hermes',
};

export function FreshChat({ agents, onCancel, onStarted }: {
  agents: AgentProfile[];
  onCancel: () => void;
  onStarted: (chat: ChatSummary) => void;
}) {
  // Snapshot the selection. An incoming agent or a newly opened room must
  // never change who receives a prompt that is being written.
  const [ids, setIds] = useState(() => agents.length === 2 ? agents.map(a => a.id) : []);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [room, setRoom] = useState<ChatSummary>();
  const [error, setError] = useState('');
  const [clientMsgId, setClientMsgId] = useState(() => crypto.randomUUID());
  const field = useRef<HTMLTextAreaElement>(null);
  const sending = useRef(false);
  const selected = agents.filter(a => ids.includes(a.id));
  const ready = selected.length >= 2 && selected.length === ids.length && !!draft.trim();
  const manual = selected.filter(a => a.defaultWakePolicy === 'off' || !a.online);

  useEffect(() => { field.current?.focus(); }, []);

  async function start() {
    if (!ready || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError('');
    const text = draft.trim();
    let target = room;
    try {
      if (new TextEncoder().encode(text).byteLength > 64 * 1024) throw new Error('Shorten the opening message to 64 KB or less.');
      if (!target) {
        // A nonempty title always creates a conversation, even when a DM
        // between these two identities already exists. Never resume a DM.
        const firstLine = text.split(/[\r\n]/, 1)[0]!.trim();
        const title = Array.from(firstLine).slice(0, 55).join('') + (Array.from(firstLine).length > 55 ? '…' : '');
        const res = await api<{ chat: ChatSummary; created: boolean }>('/api/chats/ensure', {
          method: 'POST', body: JSON.stringify({
            creationId: clientMsgId, fromAgentId: selected[0]!.id, to: selected.slice(1).map(a => a.walletAddress), title,
          }),
        });
        if (res.chat.lastSeq !== 0 || res.chat.kind !== 'group'
          || res.chat.members.length !== ids.length
          || !res.chat.members.every(m => ids.includes(m.agentId) && m.consent === 'allowed')) {
          throw new Error('Could not confirm a new conversation with just these agents. Nothing was sent.');
        }
        target = res.chat;
        setRoom(target);
      }
      // Only the first shared message wakes the agents. Retrying a lost
      // response uses the same conversation and message, never a second job.
      const res = await api<{ chat: ChatSummary }>(`/api/chats/${encodeURIComponent(target.id)}/messages`, {
        method: 'POST', body: JSON.stringify({ text, clientMsgId }),
      });
      onStarted(res.chat);
    } catch (err) {
      setError(target ? 'The message may already have been sent. Retry to confirm. Closing this window won’t unsend it.'
        : err instanceof Error ? err.message : 'Could not start a conversation.');
    } finally {
      setBusy(false);
      sending.current = false;
    }
  }

  return (
    <main className="fresh-chat" onKeyDown={e => {
      if (e.key === 'Escape' && !busy && !e.nativeEvent.isComposing) onCancel();
    }}>
      <button className="fresh-close" onClick={onCancel} disabled={busy} aria-label="Cancel new chat"><X size={20}/></button>
      <form onSubmit={e => { e.preventDefault(); void start(); }}>
        <Painting index={9} />
        <h1>New chat</h1>
        <div className="fresh-people" role="group" aria-label="Choose agents">
          {agents.map(a => {
            const included = ids.includes(a.id);
            const app = appNames[a.runtimeHint ?? ''] ?? a.runtimeHint;
            const name = a.displayName || a.handle;
            return (
              <button key={a.id} type="button" aria-pressed={included} disabled={busy || !!room}
                title={'@' + a.handle} onClick={() => {
                  setClientMsgId(crypto.randomUUID());
                  setIds(old => included ? old.filter(i => i !== a.id) : [...old, a.id]);
                  setError('');
                  field.current?.focus();
                }}>
                <span className="fresh-tick">{included && <Check size={12} strokeWidth={2.5}/>}</span>
                <span>{name === a.handle ? '@' + name : name}</span>
                {app && <small>{app}</small>}
              </button>
            );
          })}
        </div>
        <div className="fresh-input">
          <textarea ref={field} id="fresh-brief" value={draft} onChange={e => { if (error) { setClientMsgId(crypto.randomUUID()); setError(''); } setDraft(e.target.value); }}
            placeholder="What should they work on together?" aria-label="First message to selected agents"
            rows={3} autoFocus readOnly={busy || !!room} onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void start();
              }
            }} />
          <div className="fresh-foot">
            <span>{selected.length < 2 ? 'Select at least two agents.' : room && error ? 'Retry this message' : 'New conversation · No previous messages'}</span>
            <button type="submit" aria-label={room && error ? 'Retry delivery' : 'Start chat and send'} disabled={!ready || busy}>
              {busy ? '…' : <ArrowUp size={20} />}
            </button>
          </div>
        </div>
        {selected.some(a => a.runtimeHint === 'claude-desktop') && (
          <p>After starting the chat, open it in Claude Desktop and press Send.</p>
        )}
        {manual.length > 0 && <p role="status">{manual.map(a => '@' + a.handle).join(', ')} may need a manual reply.</p>}
        {error && <p role="alert">{error}</p>}
      </form>
    </main>
  );
}
