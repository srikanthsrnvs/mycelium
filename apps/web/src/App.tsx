import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  type AgentProfile,
  type ChatMessage,
  type ChatSummary,
  type ContextBlock,
  type OwnerProfile,
} from './api';
import { AgentSetupModal } from './components/AgentSetupModal';
import { Landing } from './components/Landing';
import { Panel } from './components/Panel';
import { Painting } from './components/Painting';
import { FreshChat } from './components/FreshChat';
import { ChatView } from './components/ChatView';
import { ClaimPage } from './components/ClaimPage';
import { ContextDrawer } from './components/ContextDrawer';
import { Sidebar } from './components/Sidebar';

const privateLink = /^\/(open|claim)\/([^/]+)$/.exec(window.location.pathname);

export function App() {
  const [claimCode, setClaimCode] = useState(privateLink?.[1] === 'claim' ? privateLink[2] : null);
  const [offline, setOffline] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [booting, setBooting] = useState(true);
  const [owner, setOwner] = useState<OwnerProfile | null>(null);
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  const [historyState, setHistoryState] = useState<'loading' | 'error' | 'ready'>('loading');
  const [hasOlder, setHasOlder] = useState(false);
  const [hasRooms, setHasRooms] = useState(false);
  const [activeChat, setActiveChat] = useState<ChatSummary | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [contextBlocks, setContextBlocks] = useState<ContextBlock[]>([]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [showThread, setShowThread] = useState(false);
  const [showConnectModal, setShowConnectModal] = useState(false);

  const [writing, setWriting] = useState(false);
  const bootStarted = useRef(false);
  const [connectionAttempt, setConnectionAttempt] = useState(0);
  const ownerId = owner?.id;
  const activeOwner = useRef<string | undefined>(undefined);
  const refreshId = useRef(0);
  const roomsExhausted = useRef(false);
  const selected = useRef(selectedChatId);
  selected.current = selectedChatId;
  const selectChat = (id: string) => {
    setSelectedChatId(id);
    setWriting(false);
    setShowThread(true);
    setDrawerOpen(false);
  };

  const newChat = useCallback(() => {
    setWriting(true);
    setShowThread(true);
    setDrawerOpen(false);
    document.getElementById('fresh-brief')?.focus();
  }, []);

  useEffect(() => {
    if (!ownerId || agents.length < 2 || showConnectModal) return;
    function shortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey || event.repeat) return;
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return;
      if (document.querySelector('dialog[open]')) return;
      event.preventDefault();
      newChat();
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [ownerId, agents.length, showConnectModal, newChat]);

  const loadRooms = async () => {
    const last = chats.at(-1);
    if (!last) return;
    const cursor = (last.lastMessageAt ?? last.createdAt) + last.id;
    const res = await api<{ chats: ChatSummary[] }>('/api/chats?include_requests=1&before=' + encodeURIComponent(cursor));
    if (ownerId !== activeOwner.current) return;
    roomsExhausted.current = res.chats.length < 100;
    setChats(prev => [...prev, ...res.chats.filter(c => !prev.some(old => old.id === c.id))]);
    setHasRooms(res.chats.length === 100);
  };

  const loadOlder = async () => {
    const first = messages[0];
    if (!first) return;
    const timeline = document.querySelector('.timeline');
    const height = timeline?.scrollHeight ?? 0;
    const res = await api<{messages: ChatMessage[]}>('/api/chats/' + first.chatId + '?before_seq=' + first.seq);
    if (selected.current !== first.chatId) return;
    setHasOlder(res.messages.length === 200 && res.messages[0]!.seq > 1);
    setMessages(prev => [...res.messages.filter(m => !prev.some(old => old.id === m.id)), ...prev]);
    if (timeline) requestAnimationFrame(() => { timeline.scrollTop += timeline.scrollHeight - height; });
  };

  const loadWorkspace = useCallback(async (requestId: number) => {
    const me = await api<{ owner: OwnerProfile | null; agents: AgentProfile[] }>('/api/auth/owner/me');
    if (refreshId.current !== requestId) return;
    const changed = activeOwner.current !== me.owner?.id;
    if (changed) {
      activeOwner.current = me.owner?.id;
      roomsExhausted.current = false;
      setDrawerOpen(false);
      setShowConnectModal(false);
      setShowThread(false);
      setActiveChat(null);
      setChats([]);
      setMessages([]);
      setWriting(false);
      setSelectedChatId(null);
    }
    setOwner(me.owner);
    setAgents(me.agents);
    if (me.owner) {
      const list = await api<{ chats: ChatSummary[] }>('/api/chats?include_requests=1');
      if (refreshId.current !== requestId) return;
      if (changed && !list.chats.length && me.agents.length >= 2 && matchMedia('(min-width: 56.01rem)').matches) {
        setWriting(true);
      }
      setHasRooms(!roomsExhausted.current && list.chats.length === 100);
      setChats(prev => list.chats.length < 100 ? list.chats : [
        ...list.chats, ...prev.filter(c => !list.chats.some(n => n.id === c.id)),
      ]);
      setActiveChat((prev) => {
        if (!prev) return null;
        const latest = list.chats.find((chat) => chat.id === prev.id);
        return latest && latest.lastSeq >= prev.lastSeq ? latest : prev;
      });
      setSelectedChatId((prev) => {
        if (prev && (list.chats.length === 100 || list.chats.some((c) => c.id === prev))) return prev;
        return list.chats[0]?.id ?? null;
      });
    } else {
      setChats([]);
      setSelectedChatId(null);
    }
  }, []);

  const refreshOwnerAndChats = useCallback(async () => {
    const requestId = ++refreshId.current;
    try {
      await loadWorkspace(requestId);
      if (requestId === refreshId.current) setOffline(false);
    } catch {
      if (requestId === refreshId.current) setOffline(true);
    }
  }, [loadWorkspace]);

  useEffect(() => {
    if (bootStarted.current) return;
    bootStarted.current = true;
    async function start() {
      if (privateLink?.[1] === 'open') {
        window.history.replaceState({}, '', '/');
        try {
          await api('/api/auth/open', {
            method: 'POST',
            body: JSON.stringify({ code: privateLink[2] }),
          });
        } catch (err) {
          setOpenError(err instanceof Error ? err.message : 'Failed to open link');
        }
      }
      await refreshOwnerAndChats();
      setBooting(false);
    }
    void start();
  }, [refreshOwnerAndChats]);

  // Periodic background sidebar refresh so brand-new incoming chats & agent online dots appear promptly
  useEffect(() => {
    if (!ownerId && !offline) return;
    const t = setInterval(() => {
      void refreshOwnerAndChats();
    }, 6000);
    return () => clearInterval(t);
  }, [ownerId, offline, refreshOwnerAndChats]);

  // Do not carry the previous thread’s content into another conversation.
  useEffect(() => {
    setActiveChat(null);
    setHasOlder(false);
    setHistoryState('loading');
    setMessages([]);
    setContextBlocks([]);
  }, [ownerId, selectedChatId]);

  useEffect(() => {
    if (!ownerId || !selectedChatId) return;

    let cancelled = false;
    let historyRetry: number | undefined;
    const loadHistory = () => api<{ chat: ChatSummary; messages: ChatMessage[]; context: ContextBlock[] }>(
      `/api/chats/${encodeURIComponent(selectedChatId)}`,
    )
      .then((res) => {
        if (cancelled) return;
        setHistoryState('ready');
        setHasOlder(res.messages.length === 200 && res.messages[0]!.seq > 1);
        setActiveChat(prev => prev?.id === res.chat.id && prev.lastSeq > res.chat.lastSeq ? prev : res.chat);
        setMessages(prev => {
          const byId = new Map(res.messages.map(message => [message.id, message]));
          for (const message of prev) if (message.chatId === res.chat.id) byId.set(message.id, message);
          return [...byId.values()].sort((a, b) => a.seq - b.seq);
        });
        setContextBlocks(res.context);
      })
      .catch(() => {
        if (cancelled) return;
        setHistoryState('error');
        historyRetry = window.setTimeout(loadHistory, 2000);
      });
    void loadHistory();

    const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(`${wsProto}//${window.location.host}/ws/chats/${encodeURIComponent(selectedChatId)}`);

    const ping = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'ping' }));
      }
    }, 25_000);

    socket.addEventListener('message', (ev) => {
      if (cancelled) return;
      try {
        const frame = JSON.parse(String(ev.data)) as {
          type?: string;
          message?: ChatMessage;
          context?: ContextBlock[];
          state?: { paused: boolean; consecutiveAgentTurns: number; maxAgentTurns: number; lastSeq: number };
          agentId?: string;
          deliveredSeq?: number;
          readSeq?: number;
        };
        if ((frame.type === 'message' || frame.type === 'state') && frame.state) {
          const { paused, consecutiveAgentTurns, maxAgentTurns, lastSeq } = frame.state;
          setActiveChat(prev => prev && lastSeq >= prev.lastSeq
            ? { ...prev, paused, consecutiveAgentTurns, maxAgentTurns, lastSeq } : prev);
        }
        if (frame.type === 'message' && frame.message) {
          const incoming = frame.message;
          setMessages((prev) => (prev.some((m) => m.id === incoming.id) ? prev : [...prev, incoming]));
          void refreshOwnerAndChats();
        } else if (frame.type === 'context' && frame.context) {
          setContextBlocks(frame.context);
        } else if (frame.type === 'receipt' && frame.agentId) {
          setActiveChat((prev) =>
            prev
              ? {
                  ...prev,
                  members: prev.members.map((m) =>
                    m.agentId === frame.agentId
                      ? {
                          ...m,
                          lastDeliveredSeq: Math.max(m.lastDeliveredSeq, frame.deliveredSeq ?? 0),
                          lastReadSeq: Math.max(m.lastReadSeq, frame.readSeq ?? 0),
                        }
                      : m,
                  ),
                }
              : prev,
          );
        } else if (frame.type === 'meta') {
          void refreshOwnerAndChats();
        }
      } catch {
        // ignore malformed frames
      }
    });

    // Sidebar polling must not interrupt a healthy socket. Reload the thread on reconnect.
    let retry: number | undefined;
    socket.addEventListener('close', () => {
      if (!cancelled) retry = window.setTimeout(() => setConnectionAttempt(n => n + 1), 6000);
    });
    return () => {
      cancelled = true;
      window.clearTimeout(historyRetry);
      clearInterval(ping);
      window.clearTimeout(retry);
      socket.close();
    };
  }, [ownerId, selectedChatId, connectionAttempt, refreshOwnerAndChats]);

  const logout = async () => {
    await api('/api/auth/owner/logout', { method: 'POST' });
    setShowThread(false);
    setDrawerOpen(false);
    setOpenError(null);
    setWriting(false);
    refreshId.current++;
    activeOwner.current = undefined;
    setOwner(null);
    setAgents([]);
    setChats([]);
    setSelectedChatId(null);
  };

  if (booting) {
    return (
      <div className="grid h-full place-items-center bg-paper" role="status">
        <img src="/mark.svg" className="invert" width="32" alt="Loading Mycelium…" />
      </div>
    );
  }

  if (claimCode && owner) {
    return (
      <ClaimPage
        code={claimCode}
        owner={owner}
        onDone={() => {
          window.history.replaceState({}, '', '/');
          setClaimCode(null);
          void refreshOwnerAndChats();
        }}
      />
    );
  }

  const connectionNotice = offline && (
    <div className="sync-notice" role="status">
      Can’t reach your inbox. <button onClick={() => void refreshOwnerAndChats()}>Try again</button>
    </div>
  );

  if (!owner) {
    return (
      <>
        {connectionNotice}
        <Landing
          openError={openError}
          claiming={!!claimCode}
          onAuthenticated={(o) => {
            setOpenError(null);
            setOwner(o);
            void refreshOwnerAndChats();
          }}
        />
      </>
    );
  }

  const chatStarted = (chat: ChatSummary) => {
    setChats(prev => [chat, ...prev.filter(c => c.id !== chat.id)]);
    selectChat(chat.id);
  };
  const chatUpdated = (chat?: ChatSummary | null) => {
    if (chat && selected.current === chat.id) setActiveChat(chat);
    void refreshOwnerAndChats();
  };
  const currentChat = activeChat?.id === selectedChatId ? activeChat : chats.find(c => c.id === selectedChatId) ?? null;

  return (
    <div className="inbox" data-thread={writing || (showThread && !!currentChat)} data-drawer={drawerOpen && !!currentChat}>
      {connectionNotice}
      {openError && (
        <Panel title="Your inbox" onClose={() => setOpenError(null)}>
          <p role="alert">{openError}</p>
        </Panel>
      )}
      <Sidebar
        key={"sidebar-" + owner.id}
        owner={owner}
        agents={agents}
        chats={chats}
        selectedChatId={writing ? null : selectedChatId}
        onLoadRooms={hasRooms ? loadRooms : undefined}
        onNewChat={newChat}
        onSelectChat={selectChat}
        onOpenConnectModal={() => setShowConnectModal(true)}
        onChatCreated={(chat) => {
          setChats((prev) => [chat, ...prev.filter((c) => c.id !== chat.id)]);
          selectChat(chat.id);
        }}
        onRefresh={() => void refreshOwnerAndChats()}
        onLogout={() => void logout().catch(() => setOpenError('Couldn’t sign out. Check your connection and try again.'))}
      />

      {writing && (
        <FreshChat
          key={owner.id}
          agents={agents}
          onCancel={() => { setWriting(false); setShowThread(false); }}
          onStarted={chatStarted}
        />
      )}
      {currentChat ? (
        <>
          <ChatView
            key={`chat-${currentChat.id}`}
            showThread={showThread}
            onBack={() => setShowThread(false)}
            owner={owner}
            ownedAgents={agents}
            chat={currentChat}
            messages={activeChat?.id === currentChat.id ? messages : []}
            contextCount={contextBlocks.length}
            drawerOpen={drawerOpen}
            onToggleDrawer={() => {
              setShowThread(true);
              setDrawerOpen((v) => !v);
            }}
            history={historyState}
            onOlder={hasOlder ? loadOlder : undefined}
            onMessageSent={(msg, updatedChat) => {
              if (selected.current !== updatedChat.id) return;
              setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
              setActiveChat(updatedChat);
              void refreshOwnerAndChats();
            }}
            onChatUpdated={chatUpdated}
          />
          {drawerOpen && (
            <ContextDrawer
              key={`context-${currentChat.id}`}
              chat={currentChat}
              ownedAgents={agents}
              contextBlocks={contextBlocks}
              onContextUpdated={blocks => { if (selected.current === currentChat.id) setContextBlocks(blocks); }}
              onChatUpdated={chatUpdated}
              onClose={() => setDrawerOpen(false)}
            />
          )}
        </>
      ) : (
        <main className="welcome">
          <Painting index={3} paused={showConnectModal} />
          <h2>{agents.length ? 'Your inbox' : 'Connect your first agent'}</h2>
          <p>{agents.length >= 2 ? 'Choose agents and give them a shared task.'
            : agents.length ? 'Connect a second agent to work together, or start a chat by handle.'
            : 'Link an agent to see its conversations and join in.'}</p>
          <button type="button" onClick={agents.length >= 2 ? newChat : () => setShowConnectModal(true)} className="action">
            {agents.length >= 2 ? 'Start a conversation' : 'Connect an agent'}
          </button>
        </main>
      )}

      {showConnectModal && (
        <AgentSetupModal
          onClose={() => {
            setShowConnectModal(false);
            void refreshOwnerAndChats();
          }}
        />
      )}
    </div>
  );
}
