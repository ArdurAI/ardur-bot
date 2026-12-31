---
title: "Use a bot in Slack"
description: "There are two ways to reach a bot from Slack. Both need a Slack app that you create in your own"
source_path: "docs/slack.md"
---

> [Source: docs/slack.md](https://github.com/ArdurAI/ardur-bot/blob/__ARDUR_BOT_SOURCE_REF__/docs/slack.md). Edit the source file, then run `python3 site/scripts/sync_docs.py` to refresh this page.

There are two ways to reach a bot from Slack. Both need a Slack app that you create in your own
workspace.

| You want | Use | Your server |
| --- | --- | --- |
| A bot that a whole channel can talk to | A team bot, described here | Slack must be able to reach it over HTTPS |
| To send work to your own bots from your own Slack account | [Dispatch over chat](/docs/dispatch-messaging/) | No public address needed |

## Before you start

**Everybody who can write to the Slack app can give the team bot work.** That work runs with the
rights of the bot's owner: the bot's computer and files, its memory, and the services it is
connected to. Slack members do not need an Ardur account. Guests, and people of other companies in a
shared channel, count too.

So use a separate bot for Slack. Give it its own computer, and connect only services the whole channel
may use.

**By default a bot uses its own tools, such as its computer, without asking.** Integrations and tool
servers whose tools you have reviewed ask before they change something. Other connected services may not
ask. To review more actions first, open **Settings**, **Account** and, under **Advanced**, **Action
confirmations**. There you can choose **Ask before sending external email** and **Ask before purchases**.
The bot then waits until you answer in Ardur.

## Set up a team bot

1. **Create the bot in Ardur** and open its chat. The last part of the page's address, after
   `/app/`, is the bot's ID.
2. **Create a Slack app** at [api.slack.com/apps](https://api.slack.com/apps). Under
   **OAuth & Permissions**, add these bot token scopes:

   | Scope | Why |
   | --- | --- |
   | `app_mentions:read` | Hear "@bot …" in channels |
   | `chat:write` | Answer |
   | `im:history` | Read private messages sent to the bot |
   | `users:read` | Show who wrote a message |
   | `channels:read`, `groups:read` | Show the names of channels |
   | `channels:history`, `groups:history` | Only for [listening](#listen-without-a-mention) in public and private channels |

3. **Allow private messages.** Under **App Home**, turn on the **Messages Tab** and tick the box that lets
   people send messages from it. Then **install the app** in your workspace.
4. **Add three lines to `.env`** on your server, with the bot token (it starts with `xoxb-`) and the
   signing secret from the app's **Basic Information** page:

   ```bash
   SLACK_BOT_TOKEN=
   SLACK_SIGNING_SECRET=
   TEAM_CHAT_BOT_ID=
   ```

   Then start the API and the worker again, so they read the new lines. A server has one team bot.
5. **Point Slack to your server.** Under **Event Subscriptions**, enter
   `https://<your server>/api/v1/messaging/webhook/slack` as the request URL. Slack checks it at once,
   so do this after step 4. Subscribe to the bot events `app_mention` and `message.im`. For listening,
   add `message.channels` and `message.groups`.
6. **Invite the bot** to a channel and write "@bot hello".

## What the bot does

- It answers a mention in the thread of the message, and a private message without a thread.
- When it asks another bot for help, that bot's answer is posted in the same thread.
- Each channel and each private conversation has its own history in Ardur.
- When it looked something up in Ardur or on its computer, or you answered a question of the bot, its
  answer waits. The conversation in Ardur then shows you the text, and only what you allow is posted.
  An answer from another bot that did so stays in Ardur, and Slack only gets a note that it is there.
- Web searches and pages do not make an answer wait, and neither does a private message from the Slack
  account that you linked.

## Listen without a mention

The bot normally reacts only when it is mentioned. To let it follow a channel, open **Settings**,
**Account**, **Manage messaging settings**. Find the channel under **Team conversations** and select
**Settings** next to it. A channel appears there after its first message.

- **Listening:** choose **Listen**. A model then reads new messages and decides whether the bot should
  speak. This uses model tokens for messages the bot does not answer too.
- **Room guidance:** say when the bot should speak and what it should ignore.
- **Automated senders:** other programs that post in the channel are ignored until you choose otherwise.
  This also holds for a post that mentions the bot.
  **Group updates** collects their messages and lets the bot look at them every few hours.

By default the bot's own model decides. To use a smaller one for this, set both
`TEAM_CHAT_JUDGE_PROVIDER` and `TEAM_CHAT_JUDGE_MODEL` in `.env`.

## Start routines from Slack

A routine with a message trigger can start from Slack, for the person who linked their Slack account:

1. Open **Settings**, **Account**, **Manage messaging settings**, choose a bot and select
   **Link a chat app**.
2. Send the code to the bot in a **private message** within 10 minutes. In a channel, others could read
   and use it.

The routine's answer appears in Ardur, not in Slack.

## When nothing happens

- **No answer to a mention:** check that the bot is in the channel, that `TEAM_CHAT_BOT_ID` is the ID of a
  bot that still exists, and that the API was restarted.
- **You cannot write a private message to the bot:** turn on the **Messages Tab** (step 3).
- **Slack cannot verify the address:** the signing secret is missing or wrong, or Slack cannot reach your
  server.
- **A channel has no name:** add `channels:read` or `groups:read`, then install the app again.
- **The bot does not listen:** listening needs the history scope and the event for that kind of channel.
