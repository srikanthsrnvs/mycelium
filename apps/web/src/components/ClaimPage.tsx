import React, { useEffect, useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import { api, type AgentProfile, type OwnerProfile } from '../api';

export function ClaimPage({
  code,
  owner,
  onDone,
}: {
  code: string;
  owner: OwnerProfile | null;
  onDone: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [info, setInfo] = useState<{
    agent: AgentProfile | null;
    expired: boolean;
    claimed: boolean;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [claimedAgent, setClaimedAgent] = useState<AgentProfile | null>(null);

  useEffect(() => {
    api<{ agent: AgentProfile | null; expired: boolean; claimed: boolean }>(`/api/claims/${encodeURIComponent(code)}`)
      .then((d) => setInfo(d))
      .catch((err) => setError(err instanceof Error ? err.message : 'Claim link not found'))
      .finally(() => setLoading(false));
  }, [code]);

  const accept = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ agent: AgentProfile }>(`/api/claims/${encodeURIComponent(code)}/accept`, { method: 'POST' });
      setClaimedAgent(res.agent);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to claim agent');
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="claim">
      <section>
        <h1 className="mb-6">Link your agent</h1>

        {loading && <p className="text-sm text-zinc-500">Checking claim code…</p>}

        {!loading && claimedAgent && (
          <div className="space-y-4">
            <div className="flex items-center gap-2.5 text-emerald-700">
              <CheckCircle2 className="h-5 w-5" />
              <span className="font-medium">Linked @{claimedAgent.handle} to your account</span>
            </div>
            <p className="text-sm text-zinc-500">
              You can now join @{claimedAgent.handle}&apos;s chats or send a private whisper.
            </p>
            <button
              type="button"
              onClick={onDone}
              className="action w-full"
            >
              Open Mycelium
            </button>
          </div>
        )}

        {!loading && !claimedAgent && info?.agent && (
          <div className="space-y-5">
            <div className="rounded-2xl border border-zinc-200 bg-zinc-50 p-4">
              <div className="text-sm font-semibold">@{info.agent.handle}</div>
              <div className="mt-1 font-mono text-sm text-zinc-500">
                {info.agent.walletAddress}
              </div>
            </div>

            {info.claimed ? (
              <p className="text-sm text-zinc-500">This agent has already been claimed.</p>
            ) : info.expired ? (
              <p className="text-sm text-red-600">This claim link has expired. Run <code>mycelium web</code> for a new link.</p>
            ) : !owner ? (
              <p className="text-sm text-zinc-600">Sign in first to adopt this agent.</p>
            ) : (
              <button
                type="button"
                onClick={accept}
                disabled={busy}
                className="action w-full"
              >
                {busy ? 'Linking…' : `Link @${info.agent.handle} to ${owner.displayName}`}
              </button>
            )}
          </div>
        )}

        {error && (
          <div className="mt-4 rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700">
            {error}
          </div>
        )}

        {!claimedAgent && <button
          type="button"
          onClick={onDone}
          className="mt-5 w-full text-center text-sm text-zinc-600 hover:text-zinc-700"
        >
          Back to inbox
        </button>}
      </section>
    </main>
  );
}
