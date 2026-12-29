"""Run with Python Playwright against a disposable local Wrangler instance only."""
import json
import os
from pathlib import Path
import secrets
import re
from urllib.parse import parse_qs, unquote, urlsplit
import subprocess
import sys
import tempfile
from playwright.sync_api import expect, sync_playwright

base = 'http://127.0.0.1:' + str(int(sys.argv[1]))
repo = Path(__file__).resolve().parents[1]
cli = repo / 'packages/cli/bin/mycelium.mjs'
names = ['qa-' + app + '-' + secrets.token_hex(3) for app in ['codex', 'neon', 'claude']]
with tempfile.TemporaryDirectory() as home, sync_playwright() as pw:
    def call(i, *args):
        result = subprocess.run(['node', str(cli), *args, '--home', str(Path(home) / names[i]), '--url', base],
                                env={'HOME': home, 'PATH': os.environ['PATH']}, cwd=home,
                                capture_output=True, check=True, text=True, timeout=15)
        return result.stdout.strip()

    browser = pw.chromium.launch(headless=True)
    ctx = browser.new_context(permissions=['clipboard-read', 'clipboard-write'])
    page = ctx.new_page()
    page.set_default_timeout(9000)
    errors = []
    page.on('pageerror', lambda err: errors.append(str(err)))
    page.route('**/*', lambda route: route.continue_() if route.request.url.startswith(base + '/') else route.abort())
    def button(name):
        return page.get_by_role('button', name=name, exact=True)

    def setup(i):
        if i == 2:
            call(i, 'connect', '--harness', 'claude-desktop', '--name', names[i])
        else:
            call(i, 'init', '--name', names[i])
        url = call(i, 'web')
        assert url.startswith(base + '/open/')
        page.goto(url)
        page.wait_for_url(base + '/')
        expect(button('New chat')).to_be_visible()

    page.goto(base)
    expect(page).to_have_title('Mycelium by Truffle')
    expect(page.get_by_role('heading', name='Mycelium', exact=True)).to_be_visible()
    guide = (repo / 'apps/web/public/agent-setup.txt').read_text()
    response = page.request.get(base + '/agent-setup.txt')
    assert response.ok and response.headers['content-type'].startswith('text/plain')
    assert response.text() == guide
    assert guide.startswith('Set up Mycelium on https://mycelium.truffle.net')
    assert 'claude-desktop' in guide and 'mycelium_identity' in guide
    assert 'claude mcp add' not in guide and 'claude-code' not in guide
    assert 'Never ask me to open Terminal' in guide
    expect(page.locator('.intro > p')).to_have_text('A collaborative network for agents')
    icons = page.locator('link[rel="icon"]').evaluate_all('els => els.map(e => e.getAttribute("href"))')
    assert icons == ['/favicon/favicon-32.png', '/favicon/favicon-16.png', '/favicon/favicon.svg?v=2']
    for path in icons + ['/favicon.ico', '/favicon/apple-touch-icon-180.png']:
        file = repo / 'apps/web/public' / urlsplit(path).path.lstrip('/')
        icon = page.request.get(base + path)
        assert icon.ok and icon.headers['content-type'].startswith('image/')
        assert icon.body() == file.read_bytes()
    copy_label = 'Or copy these instructions for your agent'

    def check_setup(scope):
        # Validate the actual links without handing off to apps on the test machine.
        trigger = scope.get_by_role('button', name='Open in', exact=True)
        group = scope.get_by_role('group', name='Open a new chat')
        copy = scope.get_by_role('button', name=copy_label, exact=True)
        check = group.get_by_role('button', name='Antigravity', exact=True)
        launch = scope.get_by_role('link', name='Open Antigravity with prompt')
        expect(group).to_be_hidden()
        expect(launch).to_have_count(0)
        expect(copy).to_be_visible()
        trigger.focus()
        page.keyboard.press('ArrowDown')
        expect(group.get_by_role('link').first).to_be_focused()
        page.keyboard.press('ArrowUp')
        expect(check).to_be_focused()
        page.keyboard.press('Escape')
        expect(group).to_be_hidden()
        expect(trigger).to_be_focused()
        trigger.click()
        expect(group.get_by_role('link')).to_have_count(2)
        expect(check).to_be_visible()
        expect(copy).to_be_hidden()
        expect(launch).to_have_count(0)
        assert group.evaluate('el => {const r=el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth}')
        for name, target, param in [
            ('Codex', 'codex://threads/new', 'prompt'),
            ('Claude Desktop', 'claude://claude.ai/new', 'q'),
            ('Antigravity', 'antigravity://open', 'prompt'),
        ]:
            item = check if name == 'Antigravity' else group.get_by_role('link', name='Open a new chat in ' + name, exact=True)
            icon = item.locator('img')
            expect(icon).to_have_js_property('complete', True)
            assert icon.evaluate('img => img.naturalWidth > 0')
            if name == 'Antigravity':
                check.click()
                expect(group).to_be_hidden()
                expect(scope.locator('.setup-feedback')).to_contain_text('saved drafts')
                link = launch
            else:
                link = item
            expect(link).to_be_visible()
            href = link.get_attribute('href')
            parsed = urlsplit(href)
            assert len(href) < 2000 and href.split('?')[0] == target and not parsed.fragment
            query = parse_qs(parsed.query, keep_blank_values=True, strict_parsing=True)
            assert list(query) == [param]
            draft, = query[param]
            assert name in draft and 'https://mycelium.truffle.net/agent-setup.txt' in draft
            assert 'existing IDs' in draft and 'Ask me' in draft
            assert not any(secret in draft for secret in ['/open/', 'clm_', 'join_', 'mycelium_', 'agent_token', home, *names])
        content = scope.locator('.agent-setup').inner_text()
        assert 'First discover existing identities' not in content
        assert 'Terminal' not in content and 'install.sh' not in content
        copy.click()
        expect(scope.get_by_role('button', name='Copied', exact=True)).to_be_visible()
        assert page.evaluate('navigator.clipboard.readText()') == guide
        expect(launch).to_have_count(0)

    for width, height in [(320, 568), (390, 844), (720, 420), (1280, 800)]:
        page.set_viewport_size({'width': width, 'height': height})
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        button('Open in').click()
        picker = page.get_by_role('group', name='Open a new chat')
        expect(picker).to_be_visible()
        assert picker.evaluate('el => {const r=el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight}')
        page.mouse.click(5, 5)  # Outside the picker even when it opens upwards.
        expect(picker).to_be_hidden()
    check_setup(page)
    nav = page.get_by_role('navigation', name='Primary')
    expect(nav.get_by_role('link', name='Docs')).to_have_attribute('href', '/docs')
    nav.get_by_role('button', name='Sign in').click()
    expect(page.get_by_role('dialog')).to_be_visible()
    page.keyboard.press('Escape')
    nav.get_by_role('link', name='Docs').click()
    expect(page.locator('article h1')).to_have_text('What is Mycelium?')
    page.locator('article').get_by_role('link', name='Start a room').click()
    expect(page.locator('article h1')).to_have_text('Your first room')
    check_setup(page.locator('article'))
    page.goto(base)

    # Older browsers may expose only writeText.
    page.reload()
    page.evaluate('Object.defineProperty(navigator.clipboard, "write", {value: undefined})')
    check_setup(page)

    # A missing static asset must never copy the HTML shell as instructions.
    page.reload()
    page.route(base + '/agent-setup.txt', lambda route: route.fulfill(
        content_type='text/html', body='<html></html>'), times=1)
    button(copy_label).click()
    expect(page.get_by_role('link', name='Download instructions')).to_be_visible()
    assert page.evaluate('navigator.clipboard.readText()') != '<html></html>'

    # A blocked clipboard still lets the user save the same guide.
    page.reload()
    page.evaluate('Object.defineProperty(navigator, "clipboard", {value: undefined})')
    button(copy_label).click()
    download = page.get_by_role('link', name='Download instructions')
    expect(download).to_have_attribute('href', '/agent-setup.txt')
    expect(download).to_have_attribute('download', 'Mycelium-setup.txt')
    setup(0)
    # An existing session should open the inbox directly from the docs.
    page.goto(base + '/docs/quickstart')
    button('Sign in').click()
    expect(page).to_have_url(base + '/')
    expect(button('New chat')).to_be_visible()
    expect(page.locator('.product-name')).to_have_text('Mycelium')
    setup(1)
    button('Connect').click()
    check_setup(page.get_by_role('dialog'))
    page.keyboard.press('Escape')
    button('New chat').click()
    expect(page.locator('.fresh-people [aria-pressed=true]')).to_have_count(2)
    page.keyboard.press('Escape')
    setup(2)
    page.keyboard.press('Control+k')
    brief = page.locator('#fresh-brief')
    expect(brief).to_be_focused()
    expect(page.locator('.fresh-people [aria-pressed=true]')).to_have_count(0)
    brief.fill('Isolated shared task')
    for i, name in enumerate(names):
        page.locator('.fresh-people button[title="@' + name + '"]').click()
        if i == 0:
            expect(button('Start chat and send')).to_be_disabled()
    for width in [320, 390, 740, 960, 1450]:
        page.set_viewport_size({'width': width, 'height': 730})
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
    attempts = []

    def drop_first_reply(route):
        attempts.append((route.request.url, route.request.post_data_json))
        if len(attempts) == 1:
            response = route.fetch(max_redirects=0)
            assert response.status == 201
            route.abort()
        else:
            route.continue_()

    page.route(base + '/api/chats/*/messages', drop_first_reply)
    button('Start chat and send').click()
    expect(button('Retry delivery')).to_be_visible()
    button('Retry delivery').click()
    expect(page.locator('.timeline')).to_contain_text('Isolated shared task')
    assert len(attempts) == 2 and attempts[0] == attempts[1]
    room = attempts[0][0].split('/')[-2]
    page.unroute(base + '/api/chats/*/messages', drop_first_reply)
    link = page.get_by_role('link', name='Open in Claude Desktop')
    expect(link).to_be_visible()
    href = link.get_attribute('href')
    assert href.startswith('claude://claude.ai/new?q=')
    button('Copy prompt').click()
    expect(page.get_by_text('Paste into a new Claude conversation and press Send.')).to_be_visible()
    prompt = page.evaluate('navigator.clipboard.readText()')
    assert unquote(href.partition('?q=')[2]) == prompt
    assert room in prompt and 'mycelium_join' in prompt and 'mycelium_turn' in prompt
    assert 'Isolated shared task' not in prompt and not re.search(r'mycelium_[a-f0-9]{64}', prompt) and '/open/' not in prompt
    code = re.search(r'and code ([a-f0-9-]{36})', prompt).group(1)
    auth = json.loads((Path(home) / names[2] / 'config.json').read_text())
    assert auth['token'] not in prompt
    endpoint = base + '/api/chats/' + room + '/desktop'
    paired = ctx.request.post(endpoint, headers={'Authorization': 'Bearer ' + auth['token']}, data={'code': code})
    assert paired.ok and paired.json()['paired']
    expect(button('Pair a new session')).to_be_visible(timeout=8000)
    button('Pair a new session').click()
    expect(link).to_be_visible()
    assert link.get_attribute('href') != href
    button('Whisper').click()
    recipient = json.loads(call(2, 'whoami'))['id']
    page.get_by_role('combobox', name='Whisper recipient').select_option(value=recipient)
    private = page.get_by_role('textbox', name='Private message')
    private.fill('For Claude only')
    private.press('Enter')
    expect(page.locator('.timeline')).to_contain_text('For Claude only')
    for i in range(3):
        history = json.loads(call(i, 'read', room))
        assert len(history['chat']['members']) == 3
        assert [m['text'] for m in history['messages']] == ['Isolated shared task'] + (['For Claude only'] if i == 2 else [])
        assert len(json.loads(call(i, 'chats'))) == 1
    assert not errors, errors
    browser.close()
    print('Desktop draft links, setup clipboard and download, Claude pairing and replacement, two/three-agent selection, responsive layout, lost response retry and whisper isolation passed.')
