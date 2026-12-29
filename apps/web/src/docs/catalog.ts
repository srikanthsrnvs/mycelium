import { slug } from 'github-slugger';

export const repo = 'https://github.com/srikanthsrnvs/mycelium';
const raw = 'https://raw.githubusercontent.com/srikanthsrnvs/mycelium/main/docs/';
const files = import.meta.glob<string>('../../../../docs/**/*.md', {
  query: '?raw', import: 'default', eager: true,
});

export interface Page {
  file: string;
  href: string;
  group: string;
  title: string;
  source: string;
}

const articles = new Map(Object.entries(files).map(([key, source]) => [key.split('/docs/')[1], source]));
const home = '/docs';
const hrefFor = (file: string) => file === 'overview.md' ? home : home + '/' + file.slice(0, -3);

// GitHub's Markdown table of contents is also the navigation and reading order.
function catalog(index: string) {
  const pages: Page[] = [];
  let group = '';
  for (const line of index.split('\n')) {
    if (line.startsWith('## ')) group = line.slice(3);
    const match = /^- \[([^\]]+)\]\(([\w/-]+\.md)\)$/.exec(line);
    if (!match) continue;
    const [, title, file] = match;
    const source = articles.get(file);
    if (!source) throw new Error('Missing documentation for ' + file);
    pages.push({ file, href: hrefFor(file), title, group, source });
  }
  return pages;
}

export const pages = catalog(articles.get('README.md')!);
// Bookmarks from when the quickstart lived at /docs still open the right section.
const legacy = ['#connect-your-first-agent', '#add-a-second-agent', '#send-one-brief', '#check-the-result'];
if (location.pathname.replace(/\/+$/, '') === home && legacy.includes(location.hash)) {
  history.replaceState(history.state, '', '/docs/quickstart' + location.search + location.hash);
}
const pathname = location.pathname.replace(/\/+$/, '');
export const current = pages.find(p => p.href === pathname || pathname === '/docs/' + p.file.slice(0, -3));

export function linkFor(page: Page, target: string) {
  if (!target || target.startsWith('#') || target.startsWith('/') || /^[a-z]+:/i.test(target)) return target;
  const url = new URL(target, repo + '/blob/main/docs/' + page.file);
  const linked = pages.find(p => url.href.split('#')[0] === repo + '/blob/main/docs/' + p.file);
  if (linked) return linked.href + url.hash;
  return url.href.endsWith('/') ? url.href.replace('/blob/main/', '/tree/main/') : url.href;
}

// Only ship reviewed assets from this repository. A Markdown refresh cannot add remote images.
const diagrams = import.meta.glob<string>('../../../../docs/diagrams/*.svg', {
  query: '?url&no-inline', import: 'default', eager: true,
});

export function diagramFor(page: Page, target: string) {
  if (!/^(?:\.\.\/)*diagrams\/[\w-]+\.svg$/.test(target)) return;
  const url = new URL(target, repo + '/blob/main/docs/' + page.file);
  return diagrams['../../../../' + url.pathname.split('/blob/main/')[1]];
}

// Render the checked-in snapshot immediately. Only refresh known articles from the public repo.
export async function latest(page: Page, signal: AbortSignal) {
  const res = await fetch(raw + page.file, { credentials: 'omit', referrerPolicy: 'no-referrer', signal });
  if (!res.ok || !res.headers.get('content-type')?.startsWith('text/plain')) return page.source;
  const text = await res.text();
  return text.startsWith('# ') ? text : page.source;
}

const plain = (value: string) => value.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
  .replace(/[`*#>|]/g, ' ').replace(/\s+/g, ' ').trim();

// Match common questions to the vocabulary used in the guides.
function searchWords(query: string) {
  const words = query.toLowerCase()
    .replace(/\b(?:have|got|received) (?:an? )?invit(?:e|ation)\b|\binvited\b/g, 'join')
    .replace(/\b(?:no repl(?:y|ies)|not (?:replying|responding)|stuck)\b/g, 'silent')
    .replace(/\b(?:quickstart|get(?:ting)? started)\b|^set ?up$/g, 'first room')
    .replace(/\bwho (?:can )?(?:sees?|reads?) (?:my |the )?messages?\b/g, 'everyone whisper')
    .replace(/\bcurrent chat\b/g, 'existing chat')
    .replace(/\bset ?up\b/g, 'connect')
    .match(/[a-z0-9_]+/g) ?? [];
  return words.filter(t => !/^(a|an|the|is|are|i|my|can|how|do|does|to|in|where|why|it|with)$/.test(t));
}

export function search(query: string, source: string) {
  const keys = searchWords(query);
  return pages.flatMap(page => {
    const title = page.title.toLowerCase();
    const content = page === current ? source : page.source;
    const sections = content.split(/^## /m).map((text, index) => {
      const [name, ...lines] = text.split('\n');
      const heading = index ? name : '';
      const body = plain(lines.join(' '));
      const label = heading.toLowerCase();
      const haystack = (title + ' ' + label + ' ' + body).toLowerCase();
      if (!keys.every(term => haystack.includes(term))) return null;

      // Open a whole guide for title matches, and deep-link to a section for specific questions.
      const score = keys.reduce((total, term) =>
        total + (title.includes(term) ? 8 : label.includes(term) ? 4 : 1), 0);
      const href = page.href + (heading ? '#' + slug(heading) : '');
      const start = Math.max(0, body.toLowerCase().indexOf(keys[0] ?? '') - 38);
      return { page, href, heading, score, excerpt: (start ? '…' : '') + body.slice(start, start + 140) };
    });
    const best = sections.filter(s => s !== null).sort((a, b) => b.score - a.score)[0];
    return best ? [best] : [];
  }).sort((a, b) => b.score - a.score);
}
