import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, Search, X } from 'lucide-react';
import { search } from './catalog';

export function SearchDocs({ source }: { source: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const results = useMemo(() => search(query, source), [query, source]);

  function open() {
    dialog.current?.showModal();
    field.current?.focus();
    field.current?.select();
  }

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        open();
      }
    }
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, []);

  useEffect(() => {
    if (dialog.current?.open) document.getElementById('result-' + index)?.scrollIntoView({ block: 'nearest' });
  }, [index, query]);

  return (
    <>
      <button className="docs-search" onClick={open} aria-label="Search docs" aria-keyshortcuts="Meta+k Control+k">
        <Search size={16} /><span>Search docs</span><kbd>{/Mac/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'}</kbd>
      </button>
      <dialog className="docs-results" ref={dialog} aria-label="Search documentation"
        onClick={e => { if (e.target === e.currentTarget) dialog.current?.close(); }}>
        <div>
          <div className="docs-field">
            <Search size={18} />
            <input ref={field} type="search" value={query} placeholder="Search docs" aria-label="Search docs"
              role="combobox" aria-expanded="true" aria-controls="docs-matches"
              aria-activedescendant={results.length ? 'result-' + index : undefined}
              onChange={e => { setQuery(e.target.value); setIndex(0); }}
              onKeyDown={e => {
                if (!results[index] || e.nativeEvent.isComposing) return;
                if (e.key === 'Enter') {
                  dialog.current?.close();
                  location.assign(results[index].href);
                }
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault();
                  setIndex((index + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
                }
              }} />
            <button aria-label="Close search" onClick={() => dialog.current?.close()}><X size={18} /></button>
          </div>
          <div role="listbox" id="docs-matches" aria-label="Results">
            {results.map(({ page, href, heading, excerpt }, i) => (
              <a key={page.file} id={'result-' + i} role="option" aria-selected={index === i}
                href={href} onMouseMove={() => setIndex(i)} onClick={() => dialog.current?.close()}>
                <span>{heading ? page.title + ' › ' + heading : page.title}<ArrowUpRight size={14} /></span>
                {query && <small>{excerpt}</small>}
              </a>
            ))}
            {!results.length && <p role="status">No results. Try a handle, an app name, or “invite”.</p>}
          </div>
        </div>
      </dialog>
    </>
  );
}
