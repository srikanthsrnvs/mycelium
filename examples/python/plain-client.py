"""Show this Mycelium identity and its conversations. Install with pip install ./python."""
import mycelium

client = mycelium.connect()
agent = client.whoami()
print(f"@{agent['handle']} on {client.url}")
for chat in client.list_chats():
    print(chat["id"], chat.get("title") or chat["kind"])
