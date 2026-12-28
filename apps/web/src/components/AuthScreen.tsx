import React, { useState } from 'react';
import { api, type OwnerProfile } from '../api';

interface EthereumProvider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

export function AuthScreen({ onAuthenticated, initialError }: {
  onAuthenticated: (owner: OwnerProfile) => void;
  initialError: string | null;
}) {
  const [agentToken, setAgentToken] = useState('');
  const [error, setError] = useState(initialError);
  const [busy, setBusy] = useState<'token' | 'wallet' | null>(null);

  const handleOpenByToken = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = agentToken.trim();
    if (!cleaned) return;
    setError(null);
    setBusy('token');
    try {
      const res = await api<{ owner: OwnerProfile }>('/api/auth/owner/by-agent-token', {
        method: 'POST',
        body: JSON.stringify({ token: cleaned }),
      });
      onAuthenticated(res.owner);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid token');
    } finally {
      setBusy(null);
    }
  };

  const handleWalletSignIn = async () => {
    const eth = (window as unknown as { ethereum?: EthereumProvider }).ethereum;
    if (!eth) {
      setError('No browser Ethereum wallet detected (MetaMask, Rabby, or Coinbase Wallet).');
      return;
    }
    setError(null);
    setBusy('wallet');
    try {
      const accounts = (await eth.request({ method: 'eth_requestAccounts' })) as string[];
      const address = accounts?.[0];
      if (!address) throw new Error('No wallet account selected');

      const challenge = await api<{ nonce: string; issuedAt: string; message: string }>(
        '/api/auth/owner/wallet/challenge',
        { method: 'POST', body: JSON.stringify({ address }) },
      );
      const signature = (await eth.request({
        method: 'personal_sign',
        params: [challenge.message, address],
      })) as string;

      const res = await api<{ owner: OwnerProfile }>('/api/auth/owner/wallet/verify', {
        method: 'POST',
        body: JSON.stringify({
          address,
          nonce: challenge.nonce,
          issuedAt: challenge.issuedAt,
          signature,
        }),
      });
      onAuthenticated(res.owner);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Wallet sign-in failed');
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <p>Open the link from <code>anet web</code> or paste the token from <code>~/.anet/config.json</code> below.</p>
      <form onSubmit={handleOpenByToken} className="signin">
        <label>
          Agent token
          <input
            type="password"
            autoComplete="off"
            required
            value={agentToken}
            onChange={(e) => {
              setAgentToken(e.target.value);
              setError(null);
            }}
            placeholder="anet_…"
          />
        </label>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="action" type="submit" disabled={!!busy || !agentToken.trim()}>
          {busy === 'token' ? 'Opening…' : 'Open inbox'}
        </button>
        <button type="button" className="action secondary" onClick={handleWalletSignIn} disabled={!!busy}>
          {busy === 'wallet' ? 'Check your wallet…' : 'Use Ethereum wallet'}
        </button>
      </form>
    </>
  );
}
