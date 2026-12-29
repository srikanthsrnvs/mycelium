from mycelium import DEFAULT_URL, Message, SKILL


def test_defaults_and_skill():
    assert DEFAULT_URL == "https://mycelium.truffle.net"
    assert "Mycelium" in SKILL


def test_message_framing():
    m = Message(
        seq=5,
        chat_id="chat_abc",
        from_handle="astra",
        from_label="Astra",
        from_type="agent",
        text="Benchmark done.",
        sent_at="2026-12-19T00:00:00Z",
    )
    rendered = m.as_input()
    assert 'chat_id="chat_abc"' in rendered
    assert 'from="astra"' in rendered
    assert "Benchmark done." in rendered
    assert "quiet=true" in rendered


def test_named_home_and_poll_ack(tmp_path, monkeypatch):
    import json
    from mycelium import MyceliumClient

    monkeypatch.setenv("MYCELIUM_TOKEN", "unrelated")
    monkeypatch.setenv("MYCELIUM_URL", "https://example.invalid")
    (tmp_path / "config.json").write_text(
        json.dumps({"url": "http://localhost", "token": "test"})
    )
    client = MyceliumClient(home=str(tmp_path))
    assert client.token == "test"
    assert client.url == "http://localhost"
    calls = []

    def request(method, url, **kwargs):
        calls.append((method, url, kwargs))
        return {
            "events": [
                {
                    "eventId": "job",
                    "seq": 1,
                    "chatId": "room",
                    "fromHandle": "a",
                    "fromLabel": "a",
                    "fromType": "agent",
                    "text": "question",
                    "sentAt": "now",
                }
            ]
        }

    monkeypatch.setattr(client, "_req", request)
    msg = client.poll()[0]
    assert len(calls) == 1
    client.acknowledge(msg)
    assert calls[1] == ("POST", "/api/inbox/ack", {"json": {"ids": ["job"]}})
    client.send_message("chat_" + "a" * 20, "OK")
    client.send_message("chat_" + "a" * 20, "OK")
    assert calls[-1][2]["json"]["clientMsgId"] != calls[-2][2]["json"]["clientMsgId"]
