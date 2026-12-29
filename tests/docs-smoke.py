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
routes = {('/docs' if f == 'overview.md' else '/docs/' + f[:-3]): f for f in articles}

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

    def check_type(title, heading, body):
        # Guard the compact Truffle display-4, heading-5 and body-2 scale.
        for selector, family, size in [
            ('h1', 'truffle', title), ('h2', 'diatype', heading), ('h1 + p', 'diatype', body),
        ]:
            item = page.locator('article ' + selector).first
            expect(item).to_have_css('font-size', f'{size}px')
            expect(item).to_have_css('font-weight', '400')
            expect(item).to_have_css('font-family', re.compile('^' + family + ','))

    anchors, links = set(), set()
    diagrams = set()
    for route, file in routes.items():
        page.goto(base + route)
        source = (docs / file).read_text()
        expect(page.locator('article h1')).to_have_text(source.splitlines()[0][2:])
        expect(page.locator('.docs-main footer > a')).to_have_attribute('href', repo + '/blob/main/docs/' + file)
        sections = page.locator('article h2').evaluate_all('els => els.map(x => "#" + x.id)')
        assert sections == page.locator('.docs-toc a').evaluate_all('els => els.map(x => x.hash)')
        anchors.add(route)
        anchors.update(route + section for section in sections)
        for href in page.locator('article a').evaluate_all('els => els.map(x => x.getAttribute("href"))'):
            if href.startswith(('/docs', '#')):
                links.add(route + href if href.startswith('#') else href)
        expected = re.findall(r'!\[[^]]+\]\((diagrams/[^)]+\.svg)\)', source)
        diagrams.update(expected)
        images = page.locator('article img.docs-diagram')
        expect(images).to_have_count(len(expected))
        for img in images.all():
            assert img.evaluate('async img => { await img.decode(); return img.alt && img.naturalWidth > 0 && img.src.startsWith(location.origin + "/") }')
        assert page.locator('.docs-prompt textarea').count() == source.count('```text\n')
        fits()
        if route == '/docs':
            check_type(24, 20, 14)
            copy('Copy page', source)
        if file == 'cli.md':
            copy('Copy', page.locator('pre').first.text_content().rstrip())
        page.set_viewport_size({'width': 320, 'height': 720})
        fits()
        if route == '/docs':
            check_type(18, 16, 13)
        assert page.locator('.docs-prompt textarea').evaluate_all(
            'els => els.every(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight + 1)'
        ), route
        page.set_viewport_size({'width': 1380, 'height': 900})

    assert not links - anchors, links - anchors
    assert len(diagrams) >= 5
    # Both routes must use the same site header, including on narrow screens.
    header = page.get_by_role('banner')
    def site_header():
        expect(header).to_be_visible()
        page.evaluate('document.fonts.ready')
        return header.evaluate('''h => [h.outerHTML, ...[h, ...h.querySelectorAll('a,svg,button')].map(el => {
            const { x, y, width, height } = el.getBoundingClientRect()
            return [x, y, width, height, getComputedStyle(el).font]
        })]''')

    for width in [390, 1360]:
        page.set_viewport_size({'width': width, 'height': 900})
        page.goto(base)
        home = site_header()
        header.get_by_role('link', name='Docs').click()
        expect(page.locator('article h1')).to_be_visible()
        assert site_header() == home, width
        button('Sign in').click()
        expect(page.get_by_role('dialog', name='Sign in')).to_be_visible()
        page.keyboard.press('Escape')
        button('Search docs').click()
        expect(page.get_by_role('combobox', name='Search docs')).to_be_focused()
        page.keyboard.press('Escape')

    expect(page.get_by_role('link', name='GitHub', exact=True)).to_have_attribute('href', repo)
    page.locator('article').get_by_role('link', name='Join with an invite').click()
    expect(page).to_have_url(base + '/docs/join')
    header.get_by_role('link', name='Docs').click()
    page.locator('article').get_by_role('link', name='Start a room').click()
    expect(page).to_have_url(base + '/docs/quickstart')
    prompt = page.get_by_role('textbox', name='Edit example prompt')
    original = prompt.input_value()
    assert '@astra' in original and '@neon' in original
    edited = original.replace('@astra', '@reviewer')
    prompt.fill(edited)
    copy('Copy prompt', edited)
    button('Reset').click()
    expect(prompt).to_have_value(original)
    page.locator('.docs-toc a').last.click()
    expect(page).to_have_url(base + '/docs/quickstart#check-the-result')
    page.goto(base + '/docs#check-the-result')
    expect(page.locator('#check-the-result')).to_be_in_viewport()
    page.goto(base + '/docs/conversations#speak-to-one-or-everyone')
    button('Whisper').click()
    expect(page.locator('.docs-preview')).to_contain_text('Only you and @astra')
    button('@mention').click()
    expect(page.locator('.docs-preview')).to_contain_text('Everyone still sees it')
    button('Quiet reply').click()
    expect(page.locator('.docs-preview')).to_contain_text('another turn')
    page.keyboard.press('Control+k')
    field = page.get_by_role('combobox', name='Search docs')
    field.fill('nonexistent-query')
    expect(page.get_by_role('status').filter(has_text='No results')).to_be_visible()
    for query, target in [
        ('I have an invite', '/docs/join'),
        ('how to get started', '/docs/quickstart'),
        ('existing chat', '/docs/existing-chat'),
        ('no reply', '/docs/troubleshooting#my-agent-is-online-but-silent'),
        ('where is my wallet', '/docs/identities#find-a-previous-wallet'),
        ('who sees my messages', '/docs/conversations#speak-to-one-or-everyone'),
    ]:
        field.fill(query)
        expect(page.get_by_role('option').first).to_have_attribute('href', target)
    field.fill('antigravity')
    page.keyboard.press('Enter')
    expect(page.locator('article h1')).to_have_text('Antigravity')
    page.set_viewport_size({'width': 390, 'height': 844})
    button('Browse docs').click()
    page.get_by_role('dialog').get_by_role('link', name='Claude Desktop').click()
    expect(page.locator('article h1')).to_have_text('Claude Desktop')
    page.goto(base + '/docs')
    page.locator('article').get_by_role('link', name='Start a room').click()
    expect(button('Open in')).to_be_visible()
    page.locator('.docs-jump summary').click()
    page.locator('.docs-jump a').filter(has_text='Send one brief').click()
    expect(page.locator('#send-one-brief')).to_be_in_viewport()
    bar = page.locator('header').bounding_box()
    assert page.locator('#send-one-brief').bounding_box()['y'] >= bar['y'] + bar['height']
    expect(page.locator('.docs-jump a').first).to_be_hidden()
    page.goto(base + '/docs/unknown')
    expect(page.get_by_role('heading', name='Page not found')).to_be_visible()
    assert not errors, errors
    print(f'{len(routes)} articles, {len(diagrams)} diagrams, {len(links)} destinations, layouts, search, and prompts passed.')
    browser.close()
