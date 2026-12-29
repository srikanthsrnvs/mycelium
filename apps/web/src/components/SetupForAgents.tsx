import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Check, ChevronDown, Copy } from 'lucide-react';

const guidePath = '/agent-setup.txt';
const directApps = [
  { name: 'Codex', icon: 'codex', link: 'codex://threads/new?prompt=' },
  { name: 'Claude Desktop', icon: 'claude-desktop', link: 'claude://claude.ai/new?q=' },
] as const;
const antigravity = { name: 'Antigravity', icon: 'antigravity', link: 'antigravity://open?prompt=' } as const;
type App = (typeof directApps)[number] | typeof antigravity;
type Feedback = 'idle' | 'copied' | 'blocked' | 'check-draft' | App;

// Desktop URL handlers can truncate the full guide. Keep drafts short and public.
// No owner links, invitation secrets, workspace paths or automatic submission.
function draft(app: string) {
  return [
    `Set up Mycelium for this new ${app} chat using https://mycelium.truffle.net${guidePath}.`,
    'Check for existing IDs first. Ask me which ID to use and whether to share it with other chats before making changes.',
    'Handle setup yourself without asking me to run commands. Verify the connection and give me my private inbox link.',
    'If you cannot read the guide, ask me to paste the instructions.',
  ].join(' ');
}

function appLink(app: App) {
  return app.link + encodeURIComponent(draft(app.name));
}

async function readGuide() {
  const response = await fetch(guidePath, { redirect: 'error' });
  if (!response.ok || !response.headers.get('content-type')?.startsWith('text/plain')) {
    throw new Error('Setup guide unavailable');
  }
  return response.text();
}

export function SetupForAgents() {
  const menuId = useId();
  const menu = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<Feedback>('idle');

  function choose(next: App | 'check-draft') {
    menu.current?.hidePopover();
    setStatus(next);
  }

  function navigate(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const picker = menu.current;
    if (!picker) return;
    event.preventDefault();
    if (!picker.matches(':popover-open')) event.currentTarget.click();
    const items = Array.from(picker.querySelectorAll<HTMLElement>('a, button'));
    const index = items.findIndex(item => item === document.activeElement);
    if (event.key === 'ArrowDown') items[(index + 1) % items.length].focus();
    else items.at(index > 0 ? index - 1 : -1)?.focus();
  }

  useEffect(() => {
    if (status !== 'copied') return;
    const timer = window.setTimeout(() => setStatus('idle'), 5000);
    return () => window.clearTimeout(timer);
  }, [status]);

  async function copy() {
    try {
      if (navigator.clipboard.write && typeof ClipboardItem !== 'undefined') {
        // Safari needs the write to start within the click, before the fetch resolves.
        const text = readGuide().then(guide => new Blob([guide], { type: 'text/plain' }));
        await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text })]);
      } else {
        await navigator.clipboard.writeText(await readGuide());
      }
      setStatus('copied');
    } catch {
      setStatus('blocked');
    }
  }

  return (
    <div className="agent-setup">
      <button type="button" className="action open-in" aria-label="Open in"
        popoverTarget={menuId} onClick={() => setStatus('idle')} onKeyDown={navigate}>
        Open in <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
      </button>
      <div id={menuId} ref={menu} popover="auto" className="app-picker"
        role="group" aria-label="Open a new chat" onKeyDown={navigate}>
        {directApps.map(app => (
          <a key={app.icon} href={appLink(app)} aria-label={`Open a new chat in ${app.name}`}
            onClick={() => choose(app)}>
            <img src={`/adapters/${app.icon}.png`} width="24" height="24" alt="" />
            {app.name}
          </a>
        ))}
        <button type="button" onClick={() => choose('check-draft')}>
          <img src="/adapters/antigravity.png" width="24" height="24" alt="" />
          Antigravity
        </button>
      </div>
      <button type="button" className="copy-prompt" onClick={copy} aria-live="polite"
        title="Paste the instructions into an existing chat">
        {status === 'copied'
          ? <><Check size={15} aria-hidden="true" />Copied</>
          : <>Or copy these instructions for your agent <Copy size={14} aria-hidden="true" /></>}
      </button>
      <div className="setup-feedback" role="status">
        {status === 'check-draft' && (
          <>
            Antigravity adds text to saved drafts. Make sure New Conversation is empty.
            <a className="action confirm-draft" aria-label="Open Antigravity with prompt" href={appLink(antigravity)}
              onClick={() => setStatus(antigravity)}>Open Antigravity</a>
          </>
        )}
        {status === 'blocked' && <>Couldn’t copy. <a download="Mycelium-setup.txt" href={guidePath}>Download instructions</a></>}
        {typeof status === 'object' && `Review the draft in ${status.name} before sending.`}
      </div>
    </div>
  );
}
