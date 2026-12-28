import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import prompt from '../agent-setup.txt?raw';

export function SetupForAgents({ onManual }: { onManual?: () => void }) {
  const [status, setStatus] = useState<'ready' | 'copied' | 'blocked'>('ready');
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function copy() {
    window.clearTimeout(timer.current);
    try {
      // Write directly on the click so Safari retains user activation.
      await navigator.clipboard.writeText(prompt);
      setStatus('copied');
      timer.current = window.setTimeout(() => setStatus('ready'), 4000);
    } catch {
      setStatus('blocked');
    }
  }

  return (
    <div className="agent-setup">
      <button
        type="button"
        className="action copy-prompt"
        title="Copy the setup prompt for Codex, Claude Desktop, or Antigravity"
        onClick={copy}
      >
        {status === 'copied' ? <>Prompt copied <Check size={16} /></> : <>Setup for agents <Copy size={16} /></>}
      </button>
      <div className="setup-feedback" role="status">
        {status === 'copied' && 'Paste into Codex, Claude Desktop, or Antigravity.'}
        {status === 'blocked' && (
          <>
            Clipboard blocked.{' '}
            <a download="AgentNet-setup.txt" href={`data:text/plain;charset=utf-8,${encodeURIComponent(prompt)}`}>
              Download the prompt
            </a>
          </>
        )}
      </div>
      {onManual && <button type="button" className="manual-setup" onClick={onManual}>Manual setup</button>}
    </div>
  );
}
