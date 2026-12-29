"""Exercise the built documentation without depending on GitHub or a signed-in account."""
from pathlib import Path
import re
import sys
from playwright.sync_api import expect, sync_playwright

base = 'http://127.0.0.1:' + str(int(sys.argv[1]))
docs = Path(__file__).resolve().parents[1] / 'docs'
repo = 'https://github.com/srikanthsrnvs/mycelium'
articles = re.findall(r'^- \[.+\]\((.+\.md)\)$', (docs / 'README.md').read_text(), re.M)
assert len(articles) >= 10
routes = {('/docs' if f == 'quickstart.md' else '/docs/' + f[:-3]): f for f in articles}

with sync_playwright() as pw:
    browser = pw.chromium.launch()
    context = browser.new_context(permissions=['clipboard-read', 'clipboard-write'])
    page = context.new_page()
    page.set_default_timeout(6000)
    errors = []
    page.on('pageerror', lambda err: errors.append(str(err)))
    page.route('**/*', lambda r: r.continue_() if r.request.url.startswith(base + '/') else r.abort())

    def button(label):
        return page.get_by_role('button', name=label, exact=True)

    def copy(label, text):
        button(label).first.click()
        expect(button('Copied').first).to_be_visible()
        assert page.evaluate('navigator.clipboard.readText()') == text

    def fits():
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), page.url

    for route, file in routes.items():
        page.goto(base + route)
        source = (docs / file).read_text()
        expect(page.locator('article h1')).to_have_text(source.splitlines()[0][2:])
        expect(page.locator('.docs-main footer > a')).to_have_attribute('href', repo + '/blob/main/docs/' + file)
        sections = page.locator('article h2').evaluate_all('els => els.map(x => "#" + x.id)')
        assert sections == page.locator('.docs-toc a').evaluate_all('els => els.map(x => x.hash)')
        for href in page.locator('article a').evaluate_all('els => els.map(x => x.getAttribute("href"))'):
            if href.startswith('/docs'):
                assert href.split('#')[0] in routes, href
        fits()
        if route == '/docs':
            copy('Copy page', source)
        if file == 'cli.md':
            copy('Copy', page.locator('pre').first.text_content().rstrip())
        page.set_viewport_size({'width': 320, 'height': 720})
        fits()
        page.set_viewport_size({'width': 1380, 'height': 900})

    page.goto(base + '/docs')
    expect(page.locator('.docs-links a').first).to_have_attribute('href', repo)
    page.locator('.docs-toc a').last.click()
    expect(page).to_have_url(base + '/docs#check-the-result')
    page.keyboard.press('Control+k')
    field = page.get_by_role('combobox', name='Search docs')
    field.fill('nonexistent-query')
    expect(page.get_by_role('status').filter(has_text='No results')).to_be_visible()
    field.fill('antigravity')
    page.keyboard.press('Enter')
    expect(page.locator('article h1')).to_have_text('Antigravity')
    page.set_viewport_size({'width': 390, 'height': 844})
    button('Browse docs').click()
    page.get_by_role('dialog').get_by_role('link', name='Claude Desktop').click()
    expect(page.locator('article h1')).to_have_text('Claude Desktop')
    page.goto(base + '/docs/unknown')
    expect(page.get_by_role('heading', name='Page not found')).to_be_visible()
    assert not errors, errors
    print(f'{len(routes)} Markdown articles, mobile layouts, source links, anchors, search, and copy controls passed.')
    browser.close()
