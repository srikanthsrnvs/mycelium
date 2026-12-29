"""Local, disposable browser lifecycle tests. No external requests."""

import os, tempfile, subprocess, secrets, json, sys
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

url = "http://127.0.0.1:" + str(int(sys.argv[1]))
binary = str(Path(__file__).resolve().parents[1] / "packages/cli/bin/mycelium.mjs")
with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
    browser = pw.chromium.launch(headless=True)
    ctx = browser.new_context(viewport={"width": 1350, "height": 880})
    p = ctx.new_page()
    p.route(
        "**/*",
        lambda r: r.continue_() if r.request.url.startswith(url + "/") else r.abort(),
    )
    p.set_default_timeout(5000)

    def call(i, *args):
        return subprocess.run(
            ["node", binary, *args, "--home", tmp + "/a" + str(i), "--url", url],
            cwd=tmp,
            env={"HOME": tmp, "PATH": os.environ["PATH"]},
            capture_output=True,
            check=True,
            text=True,
        ).stdout.strip()

    button = lambda n: p.get_by_role("button", name=n, exact=True)
    timeline = p.locator(".timeline")

    def post(endpoint, data):
        r = ctx.request.post(url + endpoint, headers={"Origin": url}, data=data)
        assert r.ok, (endpoint, r.status)
        return r.json()

    def get(endpoint):
        r = ctx.request.get(url + endpoint)
        assert r.ok, (endpoint, r.status)
        return r.json()

    names = ["trial-" + secrets.token_hex(4) for i in range(3)]
    ids = []
    for i, n in enumerate(names):
        call(i, "init", "--name", n)
        ids.append(json.loads(call(i, "whoami"))["id"])
        link = call(i, "web")
        assert link.startswith(url + "/open/")
        p.goto(link)
        p.wait_for_url(url + "/")
        expect(button("New chat")).to_be_visible()

    # A signed-in owner with several profiles is one brief away from a first chat.
    expect(p.locator('#fresh-brief')).to_be_visible()
    p.goto(link)
    p.wait_for_url(url + '/')
    expect(p.get_by_role('alert')).to_contain_text('already used')
    p.keyboard.press('Escape')
    expect(button('New chat')).to_be_visible()
    p.route(url + '/api/auth/owner/me', lambda r: r.abort(), times=1)
    p.reload()
    button('Try again').click()
    expect(button('New chat')).to_be_visible()
    expect(button('Try again')).to_have_count(0)

    def fresh(body):
        button("New chat").click()
        for name in names:
            p.locator('.fresh-people button[title="@' + name + '"]').click()
        p.locator("#fresh-brief").fill(body)

    def drop(r):
        f = r.fetch(max_redirects=0)
        assert f.status == 201
        r.abort()

    endpoint = url + "/api/chats/ensure"
    p.route(endpoint, drop, times=1)
    fresh("First brief")
    button("Start chat and send").click()
    expect(p.locator('.fresh-chat [role="alert"]')).to_be_visible()
    button("Start chat and send").click()
    expect(timeline).to_contain_text("First brief")
    rooms = get("/api/chats")["chats"]
    assert len(rooms) == 1 and rooms[0]["lastSeq"] == 1
    room = next(r["id"] for r in rooms if r["lastSeq"] == 1)
    path = "/api/chats/" + room
    compose = p.get_by_role("textbox", name="Message everyone")
    p.route(url + path + "/messages", drop, times=1)
    compose.fill("Confirm once")
    compose.press("Enter")
    expect(timeline).to_contain_text("Confirm once")
    expect(button("Send message")).to_be_enabled()
    compose.press("Enter")
    expect(compose).to_have_value("")
    assert sum(m["text"] == "Confirm once" for m in get(path)["messages"]) == 1
    held = []

    def delay(r):
        held.append((r, r.fetch(max_redirects=0)))

    p.route(url + path + "/messages", delay, times=1)
    compose.fill("First draft")
    compose.press("Enter")
    expect(timeline).to_contain_text("First draft")
    compose.fill("Next draft in progress")
    assert held
    held[0][0].fulfill(response=held[0][1])
    p.wait_for_timeout(250)
    expect(compose).to_have_value("Next draft in progress")
    compose.fill("Keep this draft")
    button("New chat").click()
    button("Cancel new chat").click()
    expect(compose).to_have_value("Keep this draft")
    button("Whisper").click()
    chooser = p.get_by_role("combobox", name="Whisper recipient")
    chooser.select_option(value=ids[2])
    secret = p.get_by_role("textbox", name="Private message")
    secret.fill("Third agent only")
    post(path + "/manage", {"action": "leave", "agent": ids[2]})
    expect(chooser).not_to_have_value(ids[2], timeout=8500)
    expect(chooser).to_have_value("")
    expect(secret).to_have_value("Third agent only")
    expect(button("Send whisper")).to_be_disabled()
    secret.fill("")
    # The client should recover a failed history request even with a live WebSocket.
    p.route(
        url + path,
        lambda r: r.fulfill(
            status=503, content_type="application/json", body='{"error":"retry later"}'
        ),
        times=1,
    )
    p.reload()
    expect(p.locator(".thread h2")).to_contain_text("First brief")
    post(path + "/messages", {"text": "After history error"})
    expect(timeline).to_contain_text("First brief", timeout=9000)
    expect(timeline).to_contain_text("After history error")
    p.reload()
    expect(timeline).to_contain_text("After history error")

    # A 2xx initial POST followed by a response loss can be dismissed without receipt.
    fresh("Lost first response")
    p.route(url + "/api/chats/*/messages", drop, times=1)
    button("Start chat and send").click()
    expect(button("Retry delivery")).to_be_visible()
    button("Cancel new chat").click()
    assert [
        x["lastSeq"]
        for x in get("/api/chats")["chats"]
        if x["title"] == "Lost first response"
    ] == [1]
    browser.close()
