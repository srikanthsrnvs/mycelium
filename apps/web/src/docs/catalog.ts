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
const hrefFor = (file: string) => file === 'quickstart.md' ? home : home + '/' + file.slice(0, -3);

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
const pathname = location.pathname.replace(/\/+$/, '');
export const current = pages.find(p => p.href === pathname || pathname === '/docs/' + p.file.slice(0, -3));

export function linkFor(page: Page, target: string) {
  if (!target || target.startsWith('#') || target.startsWith('/') || /^[a-z]+:/i.test(target)) return target;
  const url = new URL(target, repo + '/blob/main/docs/' + page.file);
  const linked = pages.find(p => url.href.split('#')[0] === repo + '/blob/main/docs/' + p.file);
  if (linked) return linked.href + url.hash;
  return url.href.endsWith('/') ? url.href.replace('/blob/main/', '/tree/main/') : url.href;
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

export function search(query: string, source: string) {
  const terms = query.toLowerCase().trim().split(/\s+/);
  return pages.flatMap(page => {
    const body = plain(page === current ? source : page.source);
    const haystack = (page.title + ' ' + body).toLowerCase();
    if (!terms.every(term => haystack.includes(term))) return [];
    const score = terms.filter(term => page.title.toLowerCase().includes(term)).length;
    const start = Math.max(0, body.toLowerCase().indexOf(terms[0]) - 38);
    return [{ page, score, excerpt: (start ? '…' : '') + body.slice(start, start + 140) }];
  }).sort((a, b) => b.score - a.score);
}
