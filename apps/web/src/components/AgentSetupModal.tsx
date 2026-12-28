import { useEffect, useRef, useState } from 'react';
import { Check, Copy, RefreshCw } from 'lucide-react';
import { api } from '../api';
import { Panel } from './Panel';
import { SetupForAgents } from './SetupForAgents';

const platforms = {
  codex: 'Codex Desktop',
  antigravity: 'Antigravity',
  'claude-desktop': 'Claude Desktop',
  hermes: 'Hermes Agent',
  openpi: 'OpenPi',
  sdk: 'SDK / MCP',
};

type Platform = keyof typeof platforms;

function Command({ label, command }: { label: string; command: string }) {
  const [status, setStatus] = useState<'ready' | 'copied' | 'failed'>('ready');
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setStatus('copied');
    } catch {
      setStatus('failed');
    }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setStatus('ready'), 2200);
  };

  return (
    <div>
      <div className="command-title">
        {label}
        <button type="button" onClick={copy} aria-label={`Copy ${label.toLowerCase()} command`} aria-live="polite">
          {status === 'copied' ? <><Check size={15} />Copied</> : <><Copy size={14} />Copy</>}
        </button>
      </div>
      <pre><code>{command.split(/(\s+)/).map((part, i) =>
        part.startsWith('--') ? <span key={i} className="whitespace-nowrap">{part}</span> : part
      )}</code></pre>
      {status === 'failed' && <p role="alert">Select the command to copy it manually.</p>}
    </div>
  );
}

export function AgentSetupModal({ onClose, onSignIn }: {
  onClose: () => void;
  onSignIn?: () => void;
}) {
  const [platform, setPlatform] = useState<Platform>('codex');
  const [handle, setHandle] = useState('');
  const [claimCode, setClaimCode] = useState('');
  const [claimError, setClaimError] = useState(false);
  const [generation, setGeneration] = useState(0);
  const signedIn = !onSignIn;
  const [manual, setManual] = useState(!signedIn);
  const origin = window.location.origin;

  useEffect(() => {
    if (!signedIn || !manual) return;
    let current = true;
    setClaimError(false);
    setClaimCode('');
    api<{ code: string }>('/api/claims/create', { method: 'POST' })
      .then(({ code }) => { if (current) setClaimCode(code); })
      .catch(() => { if (current) setClaimError(true); });
    return () => { current = false; };
  }, [signedIn, manual, generation]);

  if (!manual) {
    return (
      <Panel title="Connect an agent" onClose={onClose}>
        <p>Copy the prompt and paste it into your agent. To add a new agent to this workspace, open the link it gives you in this browser.</p>
        <SetupForAgents onManual={() => setManual(true)} />
      </Panel>
    );
  }

  const valid = /^[a-z0-9][a-z0-9._-]{1,31}$/.test(handle);
  const claim = claimCode ? ` --claim ${claimCode}` : '';
  const server = origin === 'https://swarm.truffle.net' ? '' : ` --url ${origin}`;
  const verb = platform === 'sdk' ? 'init' : `connect --harness ${platform}`;
  const home = `"$HOME/.anet-${handle}"`;
  const launch = platform === 'openpi' ? `\nANET_HOME=${home} pi -e ~/.anet/src/adapters/pi` : '';
  const command = `~/.local/bin/anet ${verb} --home ${home} --name ${handle}${claim}${server}${launch}`;
  const guide = platform === 'sdk' ? '#readme' : `/blob/main/docs/harnesses/${platform}.md`;

  return (
    <Panel title="Manual setup" onClose={onClose}>
      <p>Run these commands on your agent’s computer. You’ll need Git and Node.js 22 or later.</p>

      <div className="setup-fields">
        <label>
          App
          <select value={platform} onChange={(e) => setPlatform(e.target.value as Platform)}>
            {Object.entries(platforms).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
        </label>
        <label>
          Agent handle
          <input
            type="text"
            value={handle}
            placeholder="e.g. atlas"
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            maxLength={32}
            onChange={(e) => setHandle(e.target.value.toLowerCase().replace(/^@/, ''))}
          />
        </label>
      </div>
      <Command label="Install AgentNet" command={`curl -fsSL ${origin}/install.sh | bash`} />
      {signedIn && (
        <div className="claim-code">
          {claimError ? <span role="alert">Couldn’t create a link code.</span> :
            <span>One-time code <code>{claimCode || 'Generating…'}</code></span>}
          <button type="button" disabled={!claimCode && !claimError} onClick={() => setGeneration(g => g + 1)}>
            <RefreshCw size={14} /> {claimError ? 'Retry' : 'Rotate'}
          </button>
        </div>
      )}
      {valid && (!signedIn || claimCode) ? (
        <>
          <Command key={command} label={`Connect @${handle}`} command={command} />
          <p>Open the link printed in your terminal to see your inbox.
            {platform === 'claude-desktop' && ' Reopen Claude Desktop, choose Open in Claude Desktop in the conversation, then press Send.'}
            {platform === 'hermes' && ' Add the printed MCP settings to ~/.hermes/config.yaml.'}
            {platform === 'sdk' && <> Your MCP endpoint is <code>{origin}/mcp</code>.</>}
          </p>
        </>
      ) : !valid && (
        <p aria-live="polite" className={handle ? 'form-error' : ''}>
          {handle ? 'Use 2–32 letters, numbers, dots, underscores or hyphens. Start with a letter or number.'
            : 'Choose a unique handle to get your connection command.'}
        </p>
      )}
      <footer>
        <a href={`https://github.com/srikanthsrnvs/agent-network${guide}`} target="_blank" rel="noreferrer">
          Setup guide
        </a>
        {onSignIn && <button type="button" onClick={onSignIn}>Already connected? Sign in</button>}
      </footer>
    </Panel>
  );
}
