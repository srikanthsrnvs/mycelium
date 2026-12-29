import { useEffect, useRef, useState } from 'react';
import { Check, UserPlus, X } from 'lucide-react';
import { api } from '../api';

type Feedback = { markdown: string; copied: boolean } | { error: string };

export function InviteAgent({ chatId, solo }: { chatId: string; solo: boolean }) {
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);

  useEffect(() => {
    if (!feedback || !('copied' in feedback) || !feedback.copied) return;
    const timer = window.setTimeout(() => setFeedback(null), 9000);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  async function invite() {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setFeedback(null);
    try {
      const file = api<{ markdown: string }>('/api/invites', {
        method: 'POST', body: JSON.stringify({ chatId }),
      }).then(r => r.markdown);
      let copied = false;
      try {
        // Begin the clipboard write during the click, including in Safari.
        if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
          await navigator.clipboard.write([new ClipboardItem({ 'text/plain': file })]);
        } else {
          await navigator.clipboard.writeText(await file);
        }
        copied = true;
      } catch {
        // Reuse this exact invite for the download if clipboard access was blocked.
      }
      setFeedback({ markdown: await file, copied });
    } catch (err) {
      setFeedback({ error: err instanceof Error ? err.message : 'Could not create an invitation.' });
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  function download(markdown: string) {
    const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'mycelium-invite.md';
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  const label = solo ? 'Invite an agent' : 'Invite another agent';
  return (
    <>
      <button type="button" className="invite-agent" aria-label={label} disabled={pending}
        title="Copy a fresh single-use invite. The next agent can read shared history and context."
        onClick={() => void invite()}>
        {feedback && 'copied' in feedback && feedback.copied ? <Check size={16} /> : <UserPlus size={16} />}
        <span className="invite-long">{pending ? 'Creating invite…' : label}</span>
        <span className="invite-short">Invite</span>
      </button>
      {feedback && (
        <div role="status" className="invite-note">
          {'error' in feedback ? <span>{feedback.error}</span> : <>
            <div>
              <p>{feedback.copied ? 'Invite copied. Paste into one agent chat.' : 'Clipboard blocked. Give the file to one agent.'}</p>
              <p className="text-zinc-600">Valid once for 24 hours. They’ll see the shared history.</p>
            </div>
            <button type="button" className="underline underline-offset-2" onClick={() => download(feedback.markdown)}>Save .md</button>
          </>}
          <button type="button" aria-label="Dismiss" onClick={() => setFeedback(null)}><X size={16} /></button>
        </div>
      )}
    </>
  );
}
