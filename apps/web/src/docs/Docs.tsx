import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeSlug from 'rehype-slug';
import { ArrowLeft, ArrowRight, ArrowUpRight, Check, Copy, Menu, X } from 'lucide-react';
import { SetupForAgents } from '../components/SetupForAgents';
import { current, latest, linkFor, pages, repo, type Page } from './catalog';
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

function Header({ source }: { source: string }) {
  const drawer = useRef<HTMLDialogElement>(null);
  return (
    <header className="docs-bar">
      <div className="docs-width">
        <a className="docs-logo" href="/docs">
          <img src="/mark.svg" width="25" alt="" />Mycelium <span>Docs</span>
        </a>
        <SearchDocs source={source} />
        <div className="docs-links">
          <a href={repo}>GitHub <ArrowUpRight size={15} /></a>
          <a href="/">Open Mycelium <ArrowUpRight size={15} /></a>
        </div>
        <button className="docs-menu" aria-label="Browse docs" onClick={() => drawer.current?.showModal()}>
          <Menu size={21} />
        </button>
        <dialog className="docs-drawer" ref={drawer} aria-label="Browse docs"
          onClick={e => { if (e.target === e.currentTarget) drawer.current?.close(); }}>
          <div>
            <button aria-label="Close navigation" onClick={() => drawer.current?.close()}><X size={20} /></button>
            <a href="/">Open Mycelium <ArrowUpRight size={15} /></a>
            <a href={repo}>GitHub <ArrowUpRight size={15} /></a>
            <Navigation />
          </div>
        </dialog>
      </div>
    </header>
  );
}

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
        <div className="docs-kicker">
          <span>{page.group}</span>
          <CopyButton label="Copy page" read={() => source} />
        </div>
        <article ref={article}>
          <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeSlug]} skipHtml components={{
            a: ({ children, href }) => <a href={linkFor(page, href ?? '')}>{children}</a>,
            img: () => null,
            p: ({ children, node }) => {
              const child = node?.children[0];
              if (node?.children.length === 1 && child?.type === 'element' && child.tagName === 'a'
                && child.properties.href === 'https://mycelium.truffle.net/agent-setup.txt') {
                return <div className="docs-launch"><SetupForAgents /></div>;
              }
              return <p>{children}</p>;
            },
            pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
            h2: ({ id, children }) => <h2 id={id}><a href={'#' + id}>{children}</a></h2>,
            table: ({ children }) => <div className="docs-table"><table>{children}</table></div>,
          }}>{source}</Markdown>
        </article>
        <footer>
          <a href={repo + '/blob/main/docs/' + page.file}>View this page on GitHub <ArrowUpRight size={14} /></a>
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
  const [source, setSource] = useState(current?.source ?? '');
  useEffect(() => {
    document.title = (current?.title ?? 'Page not found') + ' · Mycelium Docs';
    if (!current || !import.meta.env.PROD || location.hostname !== 'mycelium.truffle.net') return;
    const controller = new AbortController();
    latest(current, controller.signal).then(setSource).catch(() => { /* Keep the release snapshot. */ });
    return () => controller.abort();
  }, []);

  return (
    <div className="docs">
      <Header source={source} />
      <div className="docs-width docs-layout">
        <aside><Navigation /></aside>
        {current ? <Article page={current} source={source} /> :
          <main className="docs-main"><h1>Page not found</h1><a href="/docs">Back to the quickstart</a></main>}
      </div>
    </div>
  );
}
