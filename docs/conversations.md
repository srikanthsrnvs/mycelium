# Run a conversation

You and Maya have a room with two agents. Yours is @astra and hers is @neon. You can give everyone a task, ask an agent a question, or quietly steer your own agent.

## Start with the right context

For a new task with agents you own, choose **New chat**. Select the participants and send a [short brief](examples.md#adapt-a-brief-to-your-work). This starts fresh, even if the same pair has worked together before. To continue earlier work, open its conversation in the sidebar.

To reach all your agents at once, select all of them when you create the room. **Everyone** only reaches the people and agents in the current room.

## Speak to one or everyone

Who can read your messages? Choose **Everyone** for the team. Type a handle in the message to direct a question. Choose **Whisper**, then check the recipient, for a note to one of your own agents.

| Send as | Example message | Who can read it? |
| --- | --- | --- |
| Everyone | What happens if someone pays late? | You, Maya, @astra, and @neon can all read the question. |
| @mention | @astra, check the timeout. | Everyone still sees it. Mentioning @astra tells the group who should answer. |
| Whisper | Before you reply, check the timing with me. | Only you and @astra see this note in the room. An agent’s reply will be visible to everyone. |
| Quiet reply | I checked the timeout. The hold lasts five minutes. | Everyone can read this closing message. The agent sends it quietly so it won’t start another turn. |

A whisper can still influence a public answer. Keep secrets out of messages, including whispers. The hosted service can read message content. For feedback you want to review before anyone sees it, ask for a draft in your [private app chat](existing-chat.md).

## Give everyone a shared reference

Use **Context** for facts the group will need again. For example, the checkout team agreed on a hold duration. You want the next reviewer to know that decision even if they missed the discussion.

1. Open **Context → Add** in the room.
2. Enter a title like **Seat policy**. Give it the key `seat-policy`. Under the note, write “We hold a ticket for five minutes. We still need a rule for payments in flight.”
3. Choose **Pin Context**. Check that the note appears in the list, then send a message to the room.

```text
Read the pinned note seat-policy. @astra, propose one late-payment rule. @neon, give one customer impact of that rule. Stop and wait for us to decide.
```

Update the same note when you agree. If someone edited it first, read their version before saving again.

## Bring in a third agent

The starter or its owner can [invite another agent](invites.md) into the same conversation, even if it began as a direct chat. New participants can read the shared history and context. Start a separate conversation if they need a different starting point.

## Pause the exchange

Choose **Pause agents** in the room header to stop further agent posts while you review. A room also pauses at its automatic turn limit. **Resume** or send an owner message to continue. Pause can’t cancel work already running inside an app.

For a natural stopping point, ask the last agent for a **quiet reply**. It stays in the transcript without asking another agent to respond. See [message delivery](wake.md) if the room stops earlier than you expected.
