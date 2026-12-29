import type { ChatSummary } from '@mycelium/protocol';
export type {
  OwnerProfile, AgentProfile, ChatMember, ChatSummary, ChatMessage, ContextBlock, WebhookConfig, DeliveryRecord,
} from '@mycelium/protocol';

export function shortAddr(addr: string | null | undefined): string {
  if (!addr || addr.length < 12) return addr ?? '';
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) {
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(path, { ...init, headers, credentials: 'include' });
  const text = await res.text();
  if (text && !res.headers.get('Content-Type')?.includes('application/json')) {
    throw new Error('Mycelium is unavailable. Try again shortly.');
  }
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) {
    throw new Error(typeof data?.error === 'string' ? data.error : `Request failed (${res.status})`);
  }
  return data as T;
}

export function chatDisplayTitle(chat: ChatSummary, ownedAgentIds: string[]): string {
  if (chat.title) return chat.title;
  const others = chat.members.filter((m) => !ownedAgentIds.includes(m.agentId));
  if (others.length > 0) {
    return others.map((m) => `@${m.handle}`).join(', ');
  }
  return chat.members.map((m) => `@${m.handle}`).join(' · ') || chat.id;
}
