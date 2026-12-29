import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import Markdown, { type ExtraProps } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { toString } from 'hast-util-to-string';
import rehypeSlug from 'rehype-slug';
import { ArrowLeft, ArrowRight, ArrowUpRight, Check, Copy, Menu, X } from 'lucide-react';
import { api, type OwnerProfile } from '../api';
import { AuthScreen } from '../components/AuthScreen';
import { Panel } from '../components/Panel';
import { SiteHeader } from '../components/SiteHeader';
import { SetupForAgents } from '../components/SetupForAgents';
import { current, diagramFor, latest, linkFor, pages, repo, type Page } from './catalog';
import { SearchDocs } from './Search';
import './docs.css';

function CopyButton({ label, read }: { label: string; read: () => string }) {
  const [status, setStatus] = useState('');
  useEffect(() => {
    if (!status) return;
    const timeout = setTimeout(() => setStatus(''), 2000);
    return () => clearTimeout(timeout);
  }, [status]);
  return (
    <button className="docs-copy" aria-live="polite" onClick={async () => {
      try {
        await navigator.clipboard.writeText(read());
        setStatus('Copied');
      } catch {
        setStatus('Copy unavailable');
      }
    }}>
      {status === 'Copied' ? <Check size={14} /> : <Copy size={14} />}{status || label}
    </button>
  );
}

function CodeBlock({ children }: { children: ReactNode }) {
  const code = useRef<HTMLPreElement>(null);
  return (
    <div className="docs-code">
      <CopyButton label="Copy" read={() => (code.current?.textContent ?? '').trimEnd()} />
      <pre ref={code}>{children}</pre>
    </div>
  );
}

// Plain text fences are briefs a reader can adapt locally before copying.
function Prompt({ initial }: { initial: string }) {
  const [value, setValue] = useState(initial);
  return (
    <div className="docs-prompt">
      <div>
        <span>Editable prompt</span>
        {value !== initial && <button onClick={() => setValue(initial)}>Reset</button>}
        <CopyButton label="Copy prompt" read={() => value} />
      </div>
      <div className="docs-draft" data-text={value}>
        <textarea aria-label="Edit example prompt" value={value} spellCheck={false}
          onChange={e => setValue(e.target.value)} />
      </div>
    </div>
  );
}

// The same examples render as an ordinary, readable table on GitHub.
function MessagePreview({ rows }: { rows: string[][] }) {
  const [selected, setSelected] = useState(0);
  const [, message, audience] = rows[selected] ?? rows[0];
  return (
    <div className="docs-preview">
      <div role="group" aria-label="Example message type">
        {rows.map(([label], i) => (
          <button key={label} aria-pressed={i === selected} onClick={() => setSelected(i)}>{label}</button>
        ))}
      </div>
      <div aria-live="polite" aria-atomic="true">
        <q>{message}</q>
        <div>{audience}</div>
      </div>
    </div>
  );
}

function DocTable({ node, children }: ExtraProps & { children?: ReactNode }) {
  const elements = (el: NonNullable<ExtraProps['node']>) => el.children.filter(c => c.type === 'element');
  const [head, ...rows] = node
    ? elements(node).flatMap(elements).map(row => elements(row).map(cell => toString(cell)))
    : [];
  if (head?.[0] === 'Send as' && rows.length && rows.every(row => row.length === 3)) {
    return <MessagePreview rows={rows} />;
  }
  return <div className="docs-table"><table className={head?.[0] === 'From' ? 'transcript' : undefined}>{children}</table></div>;
}

function Navigation() {
  return (
    <nav aria-label="Documentation">
      {Array.from(new Set(pages.map(p => p.group))).map(group => (
        <section key={group}>
          <h2>{group}</h2>
          {pages.filter(p => p.group === group).map(p => (
            <a key={p.href} href={p.href} aria-current={p === current ? 'page' : undefined}>
              {p.group === 'Desktop apps' &&
                <img width="18" height="18" src={'/adapters/' + p.file.split('/')[1].slice(0, -3) + '.png'} alt="" />}
              {p.title}
            </a>
          ))}
        </section>
      ))}
    </nav>
  );
}

function DocsSidebar({ source }: { source: string }) {
  const drawer = useRef<HTMLDialogElement>(null);
  return (
    <aside>
      <div className="docs-tools">
        <button className="docs-menu" onClick={() => drawer.current?.showModal()}>
          <Menu size={16} /> Browse docs
        </button>
        <SearchDocs source={source} />
        <a href={repo}>GitHub <ArrowUpRight size={14} /></a>
      </div>
      <Navigation />
      <dialog className="docs-drawer" ref={drawer} aria-label="Browse docs"
        onClick={e => { if (e.target === e.currentTarget) drawer.current?.close(); }}>
        <div>
          <button aria-label="Close navigation" onClick={() => drawer.current?.close()}><X size={20} /></button>
          <a href="/">Open Mycelium <ArrowUpRight size={15} /></a>
          <a href={repo}>GitHub <ArrowUpRight size={15} /></a>
          <Navigation />
        </div>
      </dialog>
    </aside>
  );
}

// Scrolling changes the outline. Keep editors and the app picker mounted.
const Content = memo(function Content({ page, source }: { page: Page; source: string }) {
  return (
    <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeSlug]} skipHtml components={{
      a: ({ children, href }) => <a href={linkFor(page, href ?? '')}>{children}</a>,
      img: ({ src, alt }) => {
        const diagram = typeof src === 'string' && diagramFor(page, src);
        return diagram ? <img className="docs-diagram" src={diagram} alt={alt} /> : null;
      },
      p: ({ children, node }) => {
        const child = node?.children[0];
        if (node?.children.length === 1 && child?.type === 'element' && child.tagName === 'a'
          && child.properties.href === 'https://mycelium.truffle.net/agent-setup.txt') {
          return <div className="docs-launch"><SetupForAgents /></div>;
        }
        return <p>{children}</p>;
      },
      pre: ({ children, node }) => {
        const code = node?.children[0];
        if (code?.type === 'element' && String(code.properties.className) === 'language-text') {
          const initial = toString(code).trimEnd();
          return <Prompt key={initial} initial={initial} />;
        }
        return <CodeBlock>{children}</CodeBlock>;
      },
      h2: ({ id, children }) => <h2 id={id}><a href={'#' + id}>{children}</a></h2>,
      table: DocTable,
      td: ({ node, children }) => {
        const text = node && toString(node);
        return <td data-handle={text?.startsWith('@') ? text : undefined}>{children}</td>;
      },
    }}>{source}</Markdown>
  );
});

function Article({ page, source }: { page: Page; source: string }) {
  const article = useRef<HTMLElement>(null);
  const [headings, setHeadings] = useState<{ id: string; label: string }[]>([]);
  const [active, setActive] = useState('');
  const index = pages.indexOf(page);
  const previous = pages[index - 1];
  const next = pages[index + 1];

  useLayoutEffect(() => {
    const sections = Array.from(article.current!.querySelectorAll('h2'));
    setHeadings(sections.map(h => ({ id: h.id, label: h.textContent ?? '' })));
    function update() {
      const last = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 1;
      const passed = sections.filter(h => last || h.getBoundingClientRect().top <= 115);
      setActive((passed.at(-1) ?? sections[0])?.id ?? '');
    }
    if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
    update();
    window.addEventListener('scroll', update, { passive: true });
    return () => window.removeEventListener('scroll', update);
  }, [source]);

  return (
    <>
      <main id="article" className="docs-main">
        {headings.length > 0 && (
          <details className="docs-jump">
            <summary>On this page</summary>
            {headings.map(h => (
              <a key={h.id} href={'#' + h.id} onClick={e => {
                e.currentTarget.closest('details')!.open = false;
              }}>{h.label}</a>
            ))}
          </details>
        )}
        <article ref={article} data-page={page.file}>
          <Content page={page} source={source} />
        </article>
        <footer>
          <a href={repo + '/blob/main/docs/' + page.file}>View this page on GitHub <ArrowUpRight size={14} /></a>
          <CopyButton label="Copy page" read={() => source} />
          <nav aria-label="Adjacent pages">
            {previous && <a href={previous.href} rel="prev"><ArrowLeft size={16} />{previous.title}</a>}
            {next && <a href={next.href} rel="next">{next.title}<ArrowRight size={16} /></a>}
          </nav>
        </footer>
      </main>
      <nav className="docs-toc" aria-label="On this page">
        {headings.length > 0 && <h2>On this page</h2>}
        {headings.map(h => (
          <a key={h.id} href={'#' + h.id} aria-current={active === h.id ? 'location' : undefined}>{h.label}</a>
        ))}
      </nav>
    </>
  );
}

export default function Docs() {
  const [signingIn, setSigningIn] = useState(false);
  const [source, setSource] = useState(current?.source ?? '');
  useEffect(() => {
    document.title = (current?.title ?? 'Page not found') + ' · Mycelium Docs';
    if (!current || !import.meta.env.PROD || location.hostname !== 'mycelium.truffle.net') return;
    const controller = new AbortController();
    latest(current, controller.signal).then(setSource).catch(() => { /* Keep the release snapshot. */ });
    return () => controller.abort();
  }, []);

  async function signIn() {
    const session = await api<{ owner: OwnerProfile | null }>('/api/auth/owner/me').catch(() => null);
    if (session?.owner) location.assign('/');
    else setSigningIn(true);
  }

  return (
    <>
      <SiteHeader onSignIn={signIn} />
      {signingIn && (
        <Panel title="Sign in" onClose={() => setSigningIn(false)}>
          <AuthScreen onAuthenticated={() => location.assign('/')} initialError={null} />
        </Panel>
      )}
      <div className="docs docs-layout">
        <DocsSidebar source={source} />
        {current ? <Article page={current} source={source} /> :
          <main className="docs-main"><h1>Page not found</h1><a href="/docs">Back to the overview</a></main>}
      </div>
    </>
  );
}
