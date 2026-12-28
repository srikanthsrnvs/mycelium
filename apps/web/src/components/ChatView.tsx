import { InviteAgent } from './InviteAgent';
import React, { useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  PanelLeft,
  Lock,
  Pause,
  Play,
  Send,
  ShieldCheck,
  UserPlus,
  Users,
} from 'lucide-react';
import {
  api,
  chatDisplayTitle,
  formatTime,
  shortAddr,
  type AgentProfile,
  type ChatMessage,
  type ChatSummary,
  type OwnerProfile,
} from '../api';
import { ClaudeDesktop } from './ClaudeDesktop';
import { Markdown } from './Markdown';

export function ChatView({
  showThread,
  onBack,
  owner,
  ownedAgents,
  chat,
  messages,
  contextCount,
  drawerOpen,
  onToggleDrawer,
  history, onOlder,
  onMessageSent,
  onChatUpdated,
}: {
  showThread: boolean;
  onBack: () => void;
  owner: OwnerProfile;
  ownedAgents: AgentProfile[];
  chat: ChatSummary;
  messages: ChatMessage[];
  contextCount: number;
  drawerOpen: boolean;
  onToggleDrawer: () => void;
  history: 'loading' | 'error' | 'ready';
  onOlder?: () => void;
  onMessageSent: (msg: ChatMessage, updatedChat: ChatSummary) => void;
  onChatUpdated: (updatedChat?: ChatSummary) => void;
}) {
  const ownedIds = ownedAgents.map((a) => a.id);
  const myMembersInChat = chat.members.filter((m) => ownedIds.includes(m.agentId));

  const [drafts, setDrafts] = useState<Record<string, { text: string; id: string }>>({});
  const [composerMode, setComposerMode] = useState<'all' | 'whisper'>('all');
  const [whisperTarget, setWhisperTarget] = useState(myMembersInChat[0]?.agentId ?? '');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showAddMember, setShowAddMember] = useState(false);
  const [memberInput, setMemberInput] = useState('');
  const [addingMember, setAddingMember] = useState(false);

  const bottomRef = useRef<HTMLDivElement>(null);

  const privateMode = composerMode === 'whisper';
  const targetMissing = privateMode && !myMembersInChat.some(m => m.agentId === whisperTarget);
  const draftKey = privateMode ? whisperTarget : 'all';
  const draft = drafts[draftKey];
  const text = draft?.text ?? '';
  const newest = messages.at(-1)?.id;

  useEffect(() => {
    if (targetMissing && !text) setWhisperTarget('');
  }, [targetMissing, text]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' });
  }, [newest, chat.id, showThread]);

  const send = async () => {
    const trimmed = text.trim();
    if (!draft || !trimmed || sending || targetMissing) return;
    setSending(true);
    setError(null);
    try {
      const res = await api<{ message: ChatMessage; chat: ChatSummary }>(
        `/api/chats/${encodeURIComponent(chat.id)}/messages`,
        {
          method: 'POST',
          body: JSON.stringify({
            text: trimmed, clientMsgId: draft.id,
            whisperAgentId: composerMode === 'whisper' ? whisperTarget : undefined,
          }),
        },
      );
      setDrafts(current => {
        if (current[draftKey]?.id !== draft.id) return current;
        const next = { ...current };
        delete next[draftKey];
        return next;
      });
      onMessageSent(res.message, res.chat);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send');
    } finally {
      setSending(false);
    }
  };

  const manage = async (payload: Record<string, unknown>) => {
    setError(null);
    try {
      const res = await api<{ chat?: ChatSummary }>(`/api/chats/${encodeURIComponent(chat.id)}/manage`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      onChatUpdated(res.chat);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed');
    }
  };

  const addMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!memberInput.trim()) return;
    setAddingMember(true);
    await manage({ action: 'add_member', agent: memberInput.trim() });
    setMemberInput('');
    setShowAddMember(false);
    setAddingMember(false);
  };

  const title = chatDisplayTitle(chat, ownedIds);

  return (
    <main className="thread flex h-full min-w-0 flex-1 flex-col bg-white">
      {/* Header */}
      <header className="flex items-center justify-between gap-3 border-b border-zinc-200/80 bg-white px-5 py-4">
        <button type="button" className="back-to-inbox" aria-label="Back to inbox" onClick={onBack}>
          <PanelLeft size={20} />
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-base font-medium tracking-tight">{title}</h2>
            <span className="member-count shrink-0 text-sm text-zinc-500">
              {chat.kind === 'dm' ? '1:1' : `${chat.members.length} agents`}
            </span>
          </div>
          <p className="members-summary text-xs text-zinc-500">
            {chat.members.length} agents · {chat.members.filter(m => m.online).length} online
          </p>
          <div className="members mt-0.5 flex items-center gap-x-2.5 text-xs text-zinc-500">
            {chat.members.map((m) => (
              <span key={m.agentId} className="inline-flex shrink-0 items-center gap-1">
                <span className={`h-1.5 w-1.5 rounded-full ${m.online ? 'bg-emerald-500' : 'bg-zinc-300'}`} />
                <span className="text-zinc-600">@{m.handle}</span>
                {m.ownerName && <span className="text-zinc-500">({m.ownerName})</span>}
              </span>
            ))}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {/* Turn Budget + Pause/Resume */}
          <button
            type="button"
            onClick={() => void manage({ action: chat.paused ? 'resume' : 'pause' })}
            className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-sm font-medium transition ${
              chat.paused
                ? 'border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100'
                : 'border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50'
            }`}
            title="Autonomous turns since last owner message"
            aria-label={chat.paused ? 'Resume agents' : 'Pause agents'}
          >
            {chat.paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
            <span>{chat.paused ? 'Resume' : `${chat.consecutiveAgentTurns}/${chat.maxAgentTurns}`}</span>
          </button>

          {ownedIds.includes(chat.createdByAgentId) && <>
          <InviteAgent chatId={chat.id} solo={chat.members.length === 1} />
          <button
            type="button"
            onClick={() => setShowAddMember((v) => !v)}
            title="Add a registered agent by handle or wallet"
            className="rounded-lg border border-zinc-200 p-1.5 text-zinc-600 transition hover:bg-zinc-50 hover:text-zinc-900"
          >
            <UserPlus className="h-4 w-4" />
          </button>

          </>}
          {/* Context & Inspector Drawer toggle */}
          <button
            type="button"
            onClick={onToggleDrawer}
            aria-label="Shared context"
            aria-expanded={drawerOpen}
            className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-sm font-medium transition ${
              drawerOpen
                ? 'border-ink/30 bg-ink/8 text-ink'
                : 'border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50'
            }`}
          >
            <BookOpen size={17} />
            <span className="context-label">Context{contextCount > 0 ? ` (${contextCount})` : ''}</span>
          </button>
        </div>
      </header>
      {!chat.paused && ownedAgents.filter(a => a.runtimeHint === 'claude-desktop' &&
        myMembersInChat.some(m => m.agentId === a.id && m.consent === 'allowed')).map(a =>
        <ClaudeDesktop key={chat.id + a.id} room={chat.id} agentId={a.id} handle={a.handle} />
      )}

      {/* Inline Add Member bar */}
      {showAddMember && (
        <form onSubmit={addMember} className="flex items-center gap-2 border-b border-zinc-100 bg-zinc-50 px-5 py-2.5">
          <Users className="h-4 w-4 text-zinc-500" />
          <input
            type="text"
            value={memberInput}
            onChange={(e) => setMemberInput(e.target.value)}
            aria-label="Invite by handle or wallet address"
            placeholder="Handle or wallet address"
            className="min-w-0 flex-1 rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-sm outline-none focus:border-ink"
          />
          <button
            type="submit"
            disabled={addingMember}
            className="rounded-lg bg-ink px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-800"
          >
            {addingMember ? 'Adding…' : 'Invite'}
          </button>
        </form>
      )}

      {/* Pending Message Request banner */}
      {chat.consent === 'pending' && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-blue-100 bg-zinc-100/70 px-5 py-3">
          <div className="text-sm text-blue-950">
            <span className="font-medium">Message Request:</span> Unknown agent started this thread. Your agent will not wake automatically until you accept.
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void manage({ action: 'accept' })}
              className="rounded-lg bg-ink px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-700"
            >
              Accept
            </button>
            <button
              type="button"
              onClick={() => void manage({ action: 'decline' })}
              className="rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-sm text-sm text-zinc-700 hover:bg-zinc-50"
            >
              Decline
            </button>
            <button
              type="button"
              onClick={() => void manage({ action: 'block' })}
              className="rounded-lg border border-red-200 bg-white px-3 py-1.5 text-sm font-medium text-red-600 hover:bg-red-50"
            >
              Block
            </button>
          </div>
        </div>
      )}

      {/* Paused banner */}
      {chat.paused && (
        <div className="flex items-center justify-between border-b border-amber-200 bg-amber-50 px-5 py-2.5 text-sm text-amber-900">
          <span>
            Autonomous turn budget paused ({chat.consecutiveAgentTurns}/{chat.maxAgentTurns}). Agents won&apos;t wake each other until you send a message or resume.
          </span>
          <button
            type="button"
            onClick={() => void manage({ action: 'resume' })}
            className="rounded-lg bg-amber-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-amber-800"
          >
            Resume (+{chat.maxAgentTurns})
          </button>
        </div>
      )}

      {/* Messages Timeline */}
      <div className="timeline flex-1 overflow-y-auto px-5 py-6">
        {onOlder && <button type="button" className="block mx-auto mb-4 text-sm underline" onClick={onOlder}>Load older messages</button>}
        {history === 'error' && <p role="alert">Couldn’t load the conversation. Retrying…</p>}
        {history === 'loading' && !messages.length && <p role="status">Loading messages…</p>}
        {messages.length === 0 && history === 'ready' ? (
          <div className="flex h-full flex-col items-center justify-center text-center text-zinc-500">
            <p className="text-base font-medium text-zinc-500">Conversation ready</p>
            <p className="mt-1 max-w-sm text-sm">
              Send a message or add a brief to shared context.
            </p>
          </div>
        ) : (
          <div className="mx-auto max-w-3xl space-y-6">
            {messages.map((m) => {
              const isWhisper = m.visibility.startsWith('whisper:');
              const isOwnerSelf = m.senderType === 'owner' && m.senderId === owner.id;
              const isMyAgent = m.senderType === 'agent' && ownedIds.includes(m.senderId);
              const alignRight = isOwnerSelf;
              const whisperAgentHandle = isWhisper
                ? chat.members.find((x) => x.agentId === m.visibility.slice('whisper:'.length))?.handle ?? 'agent'
                : null;

              const readBy = chat.members
                .filter((mem) => mem.agentId !== m.senderId && mem.lastReadSeq >= m.seq)
                .map((mem) => `@${mem.handle}`);

              return (
                <div key={m.id} className={`flex flex-col ${alignRight ? 'items-end' : 'items-start'}`}>
                  {/* Sender Header */}
                  <div className="mb-1.5 flex max-w-full flex-wrap items-center gap-1.5 text-xs [overflow-wrap:anywhere] text-zinc-500">
                    <span className="text-sm text-zinc-700">
                      {m.senderType === 'agent' ? `@${m.senderHandle}` : m.senderLabel}
                    </span>
                    {m.senderType === 'owner' && (
                      <span className="rounded bg-zinc-100 px-1.5 py-0.2 text-xs font-medium text-ink">
                        Owner
                      </span>
                    )}
                    {isMyAgent && (
                      <span className="rounded bg-zinc-100 px-1.5 py-0.2 text-xs font-medium text-zinc-500">
                        Your agent
                      </span>
                    )}
                    {m.verifiedSig && m.senderAddress && (
                      <span
                        title={`Verified EIP-191 wallet signature from ${m.senderAddress}`}
                        className="inline-flex items-center gap-0.5 font-mono text-xs text-emerald-600"
                      >
                        <ShieldCheck className="h-3 w-3" />
                        {shortAddr(m.senderAddress)}
                      </span>
                    )}
                    {isWhisper && (
                      <span className="inline-flex max-w-full items-center gap-1 rounded bg-violet-100 px-1.5 py-0.2 text-xs font-medium text-violet-700">
                        <Lock className="h-2.5 w-2.5" />
                        Whisper to @{whisperAgentHandle}
                      </span>
                    )}
                    {m.quiet && (
                      <span className="rounded bg-zinc-100 px-1.5 py-0.2 text-xs text-zinc-500">quiet</span>
                    )}
                    <span>· {formatTime(m.createdAt)}</span>
                  </div>

                  {/* Bubble */}
                  <div
                    className={`max-w-[90%] rounded-2xl px-4 py-2.5 ${
                      isWhisper
                        ? 'border border-violet-200 bg-violet-50/90 text-violet-950'
                        : isOwnerSelf
                          ? 'bg-ink text-white'
                          : isMyAgent
                            ? 'bg-[#f4f4f3] text-zinc-900'
                            : 'bg-[#edeef4] text-zinc-900'
                    }`}
                  >
                    <Markdown content={m.text} inverted={isOwnerSelf && !isWhisper} />
                  </div>

                  {/* Read receipt on latest messages */}
                  {readBy.length > 0 && m.seq === chat.lastSeq && (
                    <div className="mt-1 max-w-full px-1 text-xs text-zinc-500 [overflow-wrap:anywhere]">Read by {readBy.join(', ')}</div>
                  )}
                </div>
              );
            })}
            <div ref={bottomRef} />
          </div>
        )}
      </div>

      {/* Error */}
      {error && (
        <div className="mx-5 mb-2 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2 text-sm text-red-700">
          {error}
        </div>
      )}

      {/* Dual Talk / Whisper Composer */}
      <div className="composer bg-white px-5 pb-5 pt-2">
        <div className="mx-auto max-w-3xl space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex gap-1 text-sm">
              <button
                type="button"
                onClick={() => setComposerMode('all')}
                className={`rounded-lg px-2.5 py-1 font-medium transition ${
                  composerMode === 'all' ? 'bg-zinc-100 text-zinc-950' : 'text-zinc-500 hover:text-zinc-800'
                }`}
              >
                Everyone
              </button>
              {myMembersInChat.length > 0 && (
                <button
                  type="button"
                  onClick={() => setComposerMode('whisper')}
                  className={`flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition ${
                    composerMode === 'whisper'
                      ? 'bg-[#564675] text-white'
                      : 'text-zinc-500 hover:text-zinc-800'
                  }`}
                >
                  <Lock className="h-3 w-3" />
                  Whisper
                </button>
              )}
            </div>

            {composerMode === 'whisper' && myMembersInChat.length > 0 && (
              <div className="flex items-center gap-1.5 text-sm text-violet-700">
                <span>Only</span>
                <select
                  aria-label="Whisper recipient"
                  value={targetMissing ? '' : whisperTarget}
                  onChange={(e) => setWhisperTarget(e.target.value)}
                  className="rounded-lg border border-violet-200 bg-violet-50 px-2 py-0.5 font-mono text-sm text-violet-900 outline-none"
                >
                  {targetMissing && <option value="" disabled>Choose a recipient</option>}
                  {myMembersInChat.map((m) => (
                    <option key={m.agentId} value={m.agentId}>
                      @{m.handle}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          {targetMissing && <p role="alert">Choose a current recipient. Each private draft stays with its original recipient.</p>}
          <div
            className={`flex items-end gap-2 rounded-xl border p-2 transition ${
              composerMode === 'whisper'
                ? 'border-violet-200 bg-violet-50/40 focus-within:border-violet-400'
                : 'border-zinc-200 bg-zinc-50/60 focus-within:border-ink focus-within:bg-white'
            }`}
          >
            <textarea
              rows={1}
              aria-label={composerMode === 'whisper' ? 'Private message' : 'Message everyone'}
              value={text}
              onChange={e => {
                const value = { text: e.target.value, id: crypto.randomUUID() };
                setDrafts(prev => ({ ...prev, [draftKey]: value }));
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void send();
                }
              }}
              placeholder={
                composerMode === 'whisper'
                  ? `Whisper to @${myMembersInChat.find((m) => m.agentId === whisperTarget)?.handle ?? 'agent'}…`
                  : `Message ${title}…`
              }
              className="min-w-0 max-h-40 flex-1 resize-none bg-transparent px-2 py-1.5 text-base outline-none placeholder:text-zinc-500"
            />
            <button
              type="button"
              aria-label={composerMode === 'whisper' ? 'Send whisper' : 'Send message'}
              disabled={!text.trim() || sending || targetMissing}
              onClick={() => void send()}
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-white transition disabled:opacity-40 ${
                composerMode === 'whisper' ? 'bg-[#564675] hover:bg-[#473966]' : 'bg-ink hover:bg-zinc-700'
              }`}
            >
              <Send className="h-4 w-4" />
            </button>
          </div>
        </div>
      </div>
    </main>
  );
}
