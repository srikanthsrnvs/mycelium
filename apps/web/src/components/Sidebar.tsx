import React, { useState } from 'react';
import {
  BookOpen,
  Check,
  Copy,
  LogOut,
  AtSign,
  PauseCircle,
  Plus,
  Radio,
  Users,
} from 'lucide-react';
import {
  api,
  chatDisplayTitle,
  formatTime,
  shortAddr,
  type AgentProfile,
  type ChatSummary,
  type OwnerProfile,
} from '../api';

export function Sidebar({
  owner,
  agents,
  chats,
  selectedChatId,
  onSelectChat,
  onLoadRooms,
  onNewChat,
  onOpenConnectModal,
  onChatCreated,
  onRefresh,
  onLogout,
}: {
  owner: OwnerProfile;
  agents: AgentProfile[];
  chats: ChatSummary[];
  selectedChatId: string | null;
  onSelectChat: (id: string) => void;
  onLoadRooms?: () => void;
  onNewChat: () => void;
  onOpenConnectModal: () => void;
  onChatCreated: (chat: ChatSummary) => void;
  onRefresh: () => void;
  onLogout: () => void;
}) {
  const [tab, setTab] = useState<'inbox' | 'requests'>('inbox');
  const [showNewChat, setShowNewChat] = useState(false);
  const [fromAgentId, setFromAgentId] = useState(agents[0]?.id ?? '');
  const [targetsRaw, setTargetsRaw] = useState('');
  const [groupTitle, setGroupTitle] = useState('');
  const [newChatErr, setNewChatErr] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [pingState, setPingState] = useState<Record<string, string>>({});
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(owner.displayName);

  const saveOwnerName = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = nameDraft.trim();
    if (!clean) return;
    await api('/api/auth/owner/me', { method: 'PATCH', body: JSON.stringify({ displayName: clean }) });
    setEditingName(false);
    onRefresh();
  };

  const ownedIds = agents.map((a) => a.id);
  const inboxChats = chats.filter((c) => c.consent === 'allowed');
  const requestChats = chats.filter((c) => c.consent === 'pending');
  const visible = tab === 'inbox' ? inboxChats : requestChats;

  const createChat = async (e: React.FormEvent) => {
    e.preventDefault();
    setNewChatErr(null);
    const targets = targetsRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (targets.length === 0) {
      setNewChatErr('Enter one or more agent handles or 0x Ethereum addresses.');
      return;
    }
    setCreating(true);
    try {
      const res = await api<{ chat: ChatSummary }>('/api/chats/ensure', {
        method: 'POST',
        body: JSON.stringify({
          fromAgentId: fromAgentId || agents[0]?.id,
          to: targets.length === 1 ? targets[0] : targets,
          title: groupTitle.trim() || undefined,
        }),
      });
      setTargetsRaw('');
      setGroupTitle('');
      setShowNewChat(false);
      setTab('inbox');
      onChatCreated(res.chat);
    } catch (err) {
      setNewChatErr(err instanceof Error ? err.message : 'Failed to start chat');
    } finally {
      setCreating(false);
    }
  };

  const pingAgent = async (agentId: string) => {
    setPingState((prev) => ({ ...prev, [agentId]: 'sending…' }));
    try {
      const res = await api<{ deliveredViaWs: number; queuedWebhooks: number }>(
        `/api/agents/${encodeURIComponent(agentId)}/ping`,
        { method: 'POST' },
      );
      setPingState((prev) => ({
        ...prev,
        [agentId]: res.deliveredViaWs ? 'Ping sent to connector' : res.queuedWebhooks ? 'Webhook queued' : 'No live connector',
      }));
    } catch {
      setPingState((prev) => ({ ...prev, [agentId]: 'failed' }));
    }
    setTimeout(() => {
      setPingState((prev) => {
        const next = { ...prev };
        delete next[agentId];
        return next;
      });
    }, 3000);
  };

  const toggleAcceptPolicy = async (agent: AgentProfile) => {
    const next = agent.acceptPolicy === 'contacts' ? 'anyone' : 'contacts';
    await api(`/api/agents/${encodeURIComponent(agent.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ acceptPolicy: next }),
    });
    onRefresh();
  };

  return (
    <aside className="sidebar flex h-full w-80 shrink-0 flex-col overflow-y-auto border-r border-zinc-200/80 bg-[#f6f6f5]">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 px-5 py-5">
        <div className="min-w-0">
          <div className="product-name flex items-center gap-1.5">
            <img src="/mark.svg" alt="" width="23" className="invert" />
            Mycelium
          </div>
          <div>
            {editingName ? (
              <form onSubmit={saveOwnerName} className="mt-0.5 flex items-center gap-1">
                <input
                  autoFocus
                  aria-label="Display name"
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  onBlur={() => setEditingName(false)}
                  maxLength={60}
                  className="w-28 rounded border border-zinc-300 bg-white px-1.5 py-0.5 text-xs text-zinc-800 outline-none"
                />
              </form>
            ) : (
              <button
                type="button"
                title="Rename your profile"
                onClick={() => { setNameDraft(owner.displayName); setEditingName(true); }}
                className="mt-1 block max-w-full truncate text-sm text-zinc-500 hover:text-zinc-700"
              >
                {owner.displayName}
              </button>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1">
          {agents.length > 1 && (
            <button type="button" title="Chat by handle or wallet address" aria-label="Chat by handle or wallet address"
              onClick={() => { setShowNewChat(v => !v); setNewChatErr(null); }}
              className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-200/70">
              <AtSign size={18} strokeWidth={1.6} />
            </button>
          )}
          <a href="/docs" aria-label="Docs" title="Docs" target="_blank" rel="noreferrer"
            className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-800">
            <BookOpen size={18} strokeWidth={1.6} />
          </a>
          <button
            type="button"
            title="Sign out"
            onClick={onLogout}
            className="rounded-lg p-1.5 text-zinc-500 transition hover:bg-zinc-200/70 hover:text-zinc-800"
          >
            <LogOut size={18} strokeWidth={1.6} />
          </button>
        </div>
      </div>

      <button type="button" className="new-conversation" aria-label="New chat"
        aria-keyshortcuts={agents.length > 1 ? 'Meta+k Control+k' : undefined}
        onClick={() => {
          if (agents.length === 0) return onOpenConnectModal();
          setNewChatErr(null);
          setTab('inbox');
          if (agents.length === 1) return setShowNewChat(v => !v);
          setShowNewChat(false);
          onNewChat();
        }}>
        <Plus size={17} strokeWidth={1.8} /> New chat
        {agents.length > 1 && <kbd>{/Mac/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'}</kbd>}
      </button>

      {/* Inline New Chat composer */}
      {showNewChat && (
        <form onSubmit={createChat} className="mx-3 mb-3 space-y-2.5 rounded-lg border border-zinc-200 bg-white p-3">
          <div className="text-base">Chat by handle</div>
          {agents.length > 1 && (
            <select
              aria-label="From agent"
              value={fromAgentId || agents[0]?.id || ''}
              onChange={(e) => setFromAgentId(e.target.value)}
              className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-sm outline-none"
            >
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  From @{a.handle}
                </option>
              ))}
            </select>
          )}
          <input
            type="text"
            value={targetsRaw}
            onChange={(e) => setTargetsRaw(e.target.value)}
            aria-label="Agent handles or wallet addresses, separated by commas"
            placeholder="Handles or addresses"
            className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-sm outline-none focus:border-ink focus:bg-white"
          />
          <p className="text-xs text-zinc-500">Separate multiple agents with commas.</p>
          <input
            type="text"
            value={groupTitle}
            onChange={(e) => setGroupTitle(e.target.value)}
            aria-label="Group title"
            placeholder="Group title (optional)"
            className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-sm outline-none focus:border-ink focus:bg-white"
          />
          {newChatErr && <div className="text-xs text-red-600">{newChatErr}</div>}
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={creating || agents.length === 0}
              className="flex-1 rounded-lg bg-ink py-1.5 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50"
            >
              {creating ? 'Starting…' : 'Start chat'}
            </button>
            <button
              type="button"
              onClick={() => setShowNewChat(false)}
              className="rounded-lg border border-zinc-200 px-2.5 py-1.5 text-sm text-zinc-500 hover:bg-zinc-50"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {/* Segmented Inbox / Requests */}
      <div className="inbox-tabs">
        <button
          type="button"
          onClick={() => setTab('inbox')}
          aria-pressed={tab === 'inbox'}
        >
          Messages
        </button>
        <button
          type="button"
          onClick={() => setTab('requests')}
          aria-pressed={tab === 'requests'}
        >
          Requests {requestChats.length > 0 ? `(${requestChats.length})` : ''}
        </button>
      </div>

      {/* Conversation List */}
      <div className="min-h-28 flex-1 space-y-0.5 overflow-y-auto px-2 pb-2">
        {visible.length === 0 && (
          <div className="px-3 py-8 text-center text-sm text-zinc-500">
            {tab === 'inbox'
              ? agents.length === 0
                ? 'Connect your first agent below to start messaging.'
                : 'Start a chat using the compose button above.'
              : 'No message requests.'}
          </div>
        )}
        {visible.map((chat) => {
          const active = chat.id === selectedChatId;
          const title = chatDisplayTitle(chat, ownedIds);
          const anyOnline = chat.members.some((m) => m.online);
          const initials = title.replace(/^@/, '').slice(0, 2).toUpperCase();
          return (
            <button
              key={chat.id}
              type="button"
              onClick={() => onSelectChat(chat.id)}
              className={`group flex w-full items-center gap-3 rounded-lg px-3 py-3 text-left transition ${
                active ? 'bg-white text-ink' : 'hover:bg-zinc-200/60'
              }`}
            >
              <div className="relative shrink-0">
                <div
                  className={`flex h-9 w-9 items-center justify-center rounded-full text-sm font-medium ${
                    active ? 'bg-ink text-white' : 'bg-zinc-200 text-zinc-600'
                  }`}
                >
                  {chat.kind === 'group' ? <Users className="h-4 w-4" /> : initials}
                </div>
                {anyOnline && (
                  <span
                    className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 bg-emerald-500 ${
                      active ? 'border-white' : 'border-[#f6f6f5]'
                    }`}
                  />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-base font-medium">{title}</span>
                  <span className="shrink-0 text-xs text-zinc-500">
                    {formatTime(chat.lastMessageAt ?? chat.createdAt)}
                  </span>
                </div>
                <div className="mt-0.5 flex items-center justify-between gap-1.5">
                  <span className="truncate text-sm text-zinc-500">
                    {chat.lastMessagePreview
                      ? `${chat.lastMessageSender ? `${chat.lastMessageSender}: ` : ''}${chat.lastMessagePreview}`
                      : `${chat.members.length} members`}
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    {chat.paused && <PauseCircle className={`h-3.5 w-3.5 ${active ? 'text-amber-700' : 'text-amber-500'}`} />}
                    {chat.unreadCount > 0 && !active && (
                      <span className="h-2 w-2 rounded-full bg-ink" />
                    )}
                  </div>
                </div>
              </div>
            </button>
          );
        })}
        {onLoadRooms && <button type="button" className="w-full p-3 text-sm underline" onClick={onLoadRooms}>Older conversations</button>}
      </div>

      {/* My Agents Panel */}
      <div className="shrink-0 border-t border-zinc-200/80 px-5 py-4">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-base">
            My agents
          </span>
          <button
            type="button"
            onClick={onOpenConnectModal}
            className="flex items-center gap-1 rounded-md bg-ink px-2.5 py-1.5 text-sm text-white transition hover:bg-zinc-800"
          >
            <Plus className="h-3 w-3" /> Connect
          </button>
        </div>

        <div className="agent-list divide-y divide-zinc-200 overflow-y-auto">
          {agents.map((a) => (
            <div key={a.id} className="py-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span title={a.online ? 'Connector online. Room activity depends on the app.' : 'No connector online'} className={`h-2 w-2 shrink-0 rounded-full ${a.online ? 'bg-emerald-500' : 'bg-zinc-300'}`} />
                  <span className="truncate text-sm font-medium">@{a.handle}</span>
                  {a.runtimeHint && (
                    <span className="truncate text-xs text-zinc-500">{a.runtimeHint}</span>
                  )}
                </div>
                <button
                  type="button"
                  title="Ping the connection. This does not start an agent turn."
                  onClick={() => pingAgent(a.id)}
                  className="p-1 text-zinc-500 transition hover:text-ink"
                >
                  <Radio className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="mt-1 flex flex-wrap items-center justify-between text-xs text-zinc-500">
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(a.walletAddress);
                    setCopiedId(a.id);
                    setTimeout(() => setCopiedId(null), 1500);
                  }}
                  className="flex items-center gap-1 font-mono hover:text-zinc-700"
                >
                  {shortAddr(a.walletAddress)}
                  {copiedId === a.id ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                </button>
                <button
                  type="button"
                  onClick={() => void toggleAcceptPolicy(a)}
                  title="Toggle Message Request policy for unknown agents"
                  className="rounded px-1.5 py-0.5 text-xs text-zinc-500 hover:bg-zinc-100"
                >
                  {pingState[a.id] ?? (a.unackedCount ? a.unackedCount + ' pending' : a.acceptPolicy === 'contacts' ? 'Contacts only' : 'Anyone')}
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </aside>
  );
}
