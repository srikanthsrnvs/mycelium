"""Run with Python Playwright against a disposable local Wrangler instance only."""
import json
import os
from pathlib import Path
import secrets
import re
from urllib.parse import unquote
import subprocess
import sys
import tempfile
from playwright.sync_api import expect, sync_playwright

base = 'http://127.0.0.1:' + str(int(sys.argv[1]))
repo = Path(__file__).resolve().parents[1]
cli = repo / 'packages/cli/bin/anet.mjs'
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

    setup(0)
    setup(1)
    button('Connect').click()
    button('Setup for agents').click()
    expect(button('Prompt copied')).to_be_visible()
    setup_prompt = page.evaluate('navigator.clipboard.readText()')
    assert setup_prompt == (repo / 'apps/web/src/agent-setup.txt').read_text()
    assert 'claude-desktop' in setup_prompt and 'swarm_identity' in setup_prompt
    assert 'claude mcp add' not in setup_prompt and 'claude-code' not in setup_prompt
    button('Manual setup').click()
    page.get_by_placeholder('e.g. atlas').fill('my-agent')
    for app in ['claude-desktop', 'antigravity', 'codex']:
        page.locator('select').first.select_option(app)
        button('Copy connect @my-agent command').click()
        text = page.evaluate('navigator.clipboard.readText()')
        assert '--harness ' + app in text and '--home "$HOME/.anet-my-agent"' in text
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
    assert room in prompt and 'swarm_join' in prompt and 'swarm_turn' in prompt
    assert 'Isolated shared task' not in prompt and 'anet_' not in prompt and '/open/' not in prompt
    code = re.search(r'and code ([a-f0-9-]{36})', prompt).group(1)
    auth = json.loads((Path(home) / names[2] / 'config.json').read_text())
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
    print('Claude Desktop handoff and replacement, setup clipboard, named homes, two/three-agent selection, responsive layout, lost response retry and whisper isolation passed.')
