# Kirara

Kirara runs on your PC and supports Discord, Telegram or both. Mention her in a configured server channel to chat, ask about an attachment or generate an image. Edit `initialization-prompt.txt` to change her personality.

Try `@Kirara help` or `@Kirara what can you do?` for a short guide to the features available in your chat. The guide works even when the API is unavailable.

## Running Kirara on Windows

Double-click **Kirara.cmd** and choose **1 Start**. The bot runs in the background while your PC is awake, connected to the internet and signed in. Start it again after a restart or sign-out.

| Menu | PowerShell command | What it does |
| --- | --- | --- |
| 1 | `.\Kirara.cmd start` | Starts the bot in the background. |
| 2 | `.\Kirara.cmd status` | Shows the process and recent log entries. |
| 3 | `.\Kirara.cmd stop` | Stops the background process. |
| 4 | `.\Kirara.cmd check` | Checks model access and all configured chats without sending messages or generating replies. |
| 5 | `.\Kirara.cmd test` | Runs the offline tests. |
| 6 | `.\Kirara.cmd usage` | Prints the local API usage report without connecting to either service. |

Stop and restart Kirara after changing settings or the prompt. Run only one copy per bot token and storage directory to avoid duplicate replies and API charges. The launcher keeps logs and process information in `.runtime`.

## First-time setup for Discord

1. Install [Node.js](https://nodejs.org/) 24.17 or newer. Open PowerShell in the project folder and run `npm.cmd ci --ignore-scripts`.
2. Create a bot in the [Discord Developer Portal](https://discord.com/developers/applications) and invite it to your server. Give it **View Channel**, **Read Message History**, **Send Messages** and **Attach Files** in the channels you want to use. Threads also need **Send Messages in Threads**.
3. If you don't already have a `.env` file, copy `.env.example` to `.env`. Set the OpenAI key and configure the platforms you use. Keep `.env` private.
4. Run `.\Kirara.cmd check` and confirm all expected channels are usable. Then run `.\Kirara.cmd start`.

| Setting | Value |
| --- | --- |
| `TOKEN` | Discord bot token. If set, `DISCORD_TOKEN` takes precedence. |
| `OPENAI_API_KEY` | [OpenAI API key](https://platform.openai.com/api-keys) with access to model listing, Responses and image generation. |
| `CHANNEL_IDS` | Comma-separated Discord channel IDs. Enable Developer Mode in Discord to copy IDs. Each thread needs its own ID. |
| `ALLOWED_USER_IDS` | Optional comma-separated Discord user IDs. Leave blank to allow everyone in the selected channels. |

You can also run `npm test`, `npm run check` or `npm start` from a terminal. The last command runs Kirara in the foreground until you press Ctrl+C.

## How the bot fits together

The launcher connects the chat adapter to `createKirara` in `src/core.js`. The adapter checks chat permissions and converts mentions, replies, attachments, edits and deletions into simple events. The core handles conversation, memory, generation, progress and cancellation without importing a platform SDK. The Discord adapter keeps existing room keys so upgrades can read your saved conversations.

### Adding a chat adapter

Each configured adapter provides `check()`, `start(handle)`, `stop()`, and `allowedUsers`. Check access before starting listeners. Deliver only authorized requests to the handler, with an isolated room ID, platform name, stable message ID, timestamp, author, cleaned text and optional image and reply reference. Message IDs must include any scope where the platform could reuse the same ID.

Each request provides `canRead()` and `reply(payload)`. A reply returns its ID and an edit function so the core can update progress and deliver the final answer. Adapters can also offer ordinary chat lookups, board edits, moderation permissions and reminder delivery. Pass changes and deletions back to `handle.edited` and `handle.remove`. Use `handle.revoke` when consent ends. Keep API credentials, SDK objects and raw account IDs out of model inputs.

## Optional Telegram groups

Telegram stays off while `TELEGRAM_BOT_TOKEN` is blank. Use Node.js 24.24 or newer for encrypted storage. A Telegram-only setup can omit Discord settings. Only run one instance per Telegram bot and storage file.

1. Create a bot with [BotFather](https://t.me/BotFather). Keep group privacy enabled, invite the bot as a regular member and allow it to send text and documents. Use a dedicated bot with no webhook.
2. In `.env`, set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_IDS` (comma-separated negative group IDs). Optionally restrict users with `TELEGRAM_USER_IDS` (positive numeric IDs). For a private supergroup [message link](https://core.telegram.org/api/links#message-links) containing `t.me/c/N/`, its [Bot API group ID](https://core.telegram.org/api/bots/ids) is `-(1000000000000 + N)`.
3. Generate 32 random bytes with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"`. Save the result in `TELEGRAM_STORAGE_KEY` in `.env` and keep it private, separate from the encrypted file. Losing this key makes saved Telegram data inaccessible.
4. Review the [Telegram developer terms](https://telegram.org/tos/bot-developers) and provide your users with an accessible privacy policy through BotFather covering the data use below, the operator and how to contact you. Run `.\Kirara.cmd check`, then restart. [Long polling](https://core.telegram.org/bots/api#getupdates) works from your PC without a public server.

Use `/ask@YourBotName hello` or reply to the bot. The first request shows a local privacy notice. Send `/consent@YourBotName` within five minutes of the notice and repeat the request. Consent is per account and group topic. Use `/privacy@YourBotName` to review it and `/revoke@YourBotName` to withdraw and clear your local exchanges and RSVP. Revoking as organizer closes the plan. The bot still accepts withdrawals from a person removed from the user list in an enabled group. Telegram keeps its own chat history.

After consent the bot sends the name, question, attached photo and relevant saved context to OpenAI for processing. People in the topic can ask about shared memory. Telegram has no ordinary chat lookup. It supports text RSVPs, image requests, web citations, status edits and cancellation. Standard messages sent while the PC is off are skipped. Telegram does not provide general deletion notifications to bots.

Telegram conversations and plans expire within 30 days, subject to the same offline cleanup as Discord. Opt-ins last until revoked. The bot uses an in-memory SQLite database and writes encrypted AES-256-GCM snapshots to `.runtime/telegram.sqlite.enc`. Chat IDs, people, topics and consent stay separate from Discord. No image files are persisted.

## Using Kirara

- Mention Kirara with a question, such as `@Kirara What causes an eclipse?`
- Attach a PNG, JPEG or WebP image to a mention to ask about it.
- Try `@Kirara Draw a black cat in a yellow raincoat`. Kirara uses the [image generation tool](https://developers.openai.com/api/docs/guides/image-generation) when the request calls for a new picture or an edit. Attach the image again for an edit. Asking how to draw something normally gets a written answer.
- Ask a question that needs current information, such as `@Kirara What changed in the latest Node.js release?` Kirara can use [web search](https://developers.openai.com/api/docs/guides/tools-web-search) and include clickable sources.

On Discord, Kirara replies to mentions in configured server channels. She handles one request at a time per user.

For a picture based on a conversation, try “make a meme about our dinner debate”. Kirara can draw on recent permitted context and is instructed to avoid names, direct quotations and private details. Review the result before sharing it elsewhere. Ask for caption ideas for a text response. She can pick up recurring jokes and adapt her tone from available exchanges without rewriting her personality file.

### Progress on longer requests

After eight seconds Kirara starts updating her original reply about every eight seconds. It shows elapsed time and the current activity, such as **Searching the web…** or **Creating your image…**. Brief web searches and channel lookups can appear below the current activity. The final answer replaces the status.

Say `@Kirara cancel this request` or `@Kirara stop generating` in the same channel to stop your own pending request. After a minute the status includes a reminder. Cancelling closes the response stream and leaves earlier memory intact. Work already performed can still incur API charges.

Kirara uses [OpenAI streaming events](https://developers.openai.com/api/docs/guides/streaming-responses) for the activity labels. She keeps drafts, search queries and intermediate reasoning out of Discord. Progress updates require no separate model calls.

## Optional proactive replies on Discord

Proactive replies are disabled by default in every room. With on-demand message access available, a moderator with Manage Channels can mention Kirara with “enable proactive replies”. Each participant must separately mention her with “opt in to proactive replies”. Use “proactive status” or “opt out of proactive replies” for yourself. A moderator can say “disable proactive replies”. Disabling or restarting clears enrollment.

The bot considers a conversation after two enrolled people speak and the room goes quiet for 20 seconds. It uses up to eight of their messages from the last three minutes. It fetches only eligible message IDs, checks permissions again and sends the text and names to OpenAI for one decision, without search, images or saved history. Another speaker who has not opted in interrupts the sequence. Edits, deletions and new messages can cancel a pending decision. There is a 15-minute cooldown per room even when Kirara stays silent. A decision uses the API even if she posts nothing. The enrollment applies only to spontaneous replies. Explicit questions about recent chat follow the separate on-demand access rules below.

## Group plans

Mention Kirara with “start a plan for dinner on Friday at 7”. The organizer starts on the going list. Discord members can use the **Going**, **Maybe** and **Count me out** buttons or mention her with “count me in”, “mark me as maybe” or “count me out”. The original board updates in place. Anyone with access can ask “show the plan”. Only the organizer can say “edit the plan to dinner on Saturday at 7” or “close the plan”.

These direct requests work offline from OpenAI. If Kirara interprets other wording using the model, she asks for “confirm plan” or “cancel plan” within two minutes before a change. Room members can see the organizer and RSVP names. A plan holds its details, organizer and RSVPs locally for up to 30 days from creation. There is one plan per room. Closing it clears the roster. A Discord deletion of the original question or the board while online can also end it. Previously posted chat messages may still be visible.

## Channel memory

Each configured channel or thread has its own shared memory. Kirara handles these requests locally, even when the API spending limit is reached. She may use OpenAI to interpret other wording.

- Tell her `@Kirara remember that my nickname is Jo` or `@Kirara remember that I prefer tea`. Short, explicit first-person preferences get a local acknowledgement and priority in future answers. Up to four recent preferences for the speaker in this chat are brought back even after summarization. The latest nickname, favorite or correction takes precedence. Ordinary phrasing can still become part of conversation history. Preferences share the same 30-day expiry, chat visibility and deletion controls as other exchanges.
- Ask `@Kirara How long do you remember our conversations?` for the retention policy or `@Kirara What do you remember about me?` to see up to five of your saved questions or notes in the channel.
- Reply to your question or Kirara’s answer with `@Kirara forget this` to erase that exchange immediately. Use `@Kirara forget my last message` to erase your latest exchange or cancel your current request.
- Say `@Kirara forget what I told you about hiking` or `@Kirara forget everything about me`. Kirara asks for confirmation before deleting matching exchanges. Within two minutes, say `@Kirara yes, forget it` to confirm or `@Kirara no, keep it` to cancel.

Forgetting removes your selected exchanges and notes from Kirara’s memory in this channel. Original chat messages, separate RSVPs and reminders, and other people’s records stay in place. Use the plan and reminder controls for those features.

Kirara keeps **up to 30 days** of successful exchanges on this PC. It uses the speaker's platform account and message references to distinguish people and link replies. Requests from Discord members without Read Message History omit prior context. Replies remain visible in the channel.

- Recent Discord exchanges are cached in memory and saved in `.runtime/memory.sqlite` across restarts. This is a local, unencrypted SQLite file. Git ignores it. A question is stored up to 4,000 characters and an answer up to 8,000. Image files are never saved in the database.
- At 32 detailed exchanges in a channel, one extra OpenAI request summarizes the oldest eight. Kirara keeps the newest 24 in detail. Each older exchange becomes a searchable note of up to 320 characters or is dropped as small talk. If summarization fails, a short question excerpt replaces the original. Recall combines recent turns, relevant notes, notes from the current speaker and the message being answered. Summaries can miss details.
- Each record expires 30 days after the original question, even after summarization. Cleanup runs on startup, before recall and periodically while online. During PC downtime, expired rows remain on disk until restart. Discord edits to the question and deletions of the question or first reply can invalidate a record while the bot is online. It cannot observe changes made while offline.

### Estimated local storage

A synthetic 30-day benchmark used four channels and five saved exchanges per active user per day across those channels. Questions averaged 135 bytes, replies 478 bytes and retained notes 125 bytes. The mock summarizer kept 75% of older exchanges. These estimates include the SQLite indexes. Actual use varies with message length and how many notes are retained.

| Daily active users | Exchanges in 30 days | Approximate database size |
| ---: | ---: | ---: |
| 1 | 150 | 0.2 MB |
| 10 | 1,500 | 1.5 MB |
| 50 | 7,500 | 7.3 MB |
| 100 | 15,000 | 14.5 MB |

## Catching up

Mention Kirara with “catch me up” or “what did I miss?” to summarize recent discussion, decisions, open questions and follow-ups. She uses eligible ordinary Discord messages when available, otherwise up to 24 recent saved exchanges in the same room. The recap identifies the sample. Kirara cannot see your last read position. Recaps use no search or image tools and are excluded from saved conversations.

## Personal reminders on Discord

Try `@Kirara remind me in 20 minutes to check the oven`. Use a whole number of minutes, hours, days or weeks from one minute to 30 days. The task can contain up to 400 characters without links or mentions. Say “show my reminders” to see your IDs and times here, “cancel reminder 2” to remove one, or “cancel my reminders” to remove all your reminders here.

The request and the reminder are visible in the channel. Kirara stores the task and due time locally until delivery, cancellation or expiry. She replies to your original message and can notify you. She checks the original, membership and permissions again before sending. Editing or deleting the original prevents delivery. When the PC is off, reminders can catch up within one hour of the due time, subject to 30-day expiry. Delivery is best effort. Failed sends are never replayed.

## Number game

Say `@Kirara start a number game` and let friends join with `@Kirara guess 42`. You share ten guesses to find a number from 1 to 100. Kirara gives higher/lower and warmer/colder hints. Ask for “number game status”, “leave the number game” or, as starter, “stop the number game”. The room can see guesses and the current leader. The game uses no OpenAI calls and stays in RAM for up to ten minutes or until a restart. Earlier chat posts may remain.

## Group Wrapped

Try `@Kirara show us our Group Wrapped` for a local 30-day snapshot of saved exchanges, unique participants, active UTC days, shared days, replies and condensed notes. Counts reflect only entries still in memory. No usernames, rankings, message excerpts, ordinary chat logs or extra model calls are involved.

## Reading surrounding conversation

Try `@Kirara What did we just decide about dinner?` When the answer depends on surrounding chat, Kirara can request text from the **last 50 messages in the same channel** before the mention. This requires [Message Content Intent](https://docs.discord.com/developers/events/gateway#message-content-intent) for the application in the Discord Developer Portal and Read Message History for both the bot and the requester. The startup check reports the application setting. Kirara checks the member’s permissions at request time.

Kirara filters out messages over 30 days old, bot messages, webhooks, system messages, exchanges with Kirara and authors excluded by `ALLOWED_USER_IDS`. It sends the remaining usernames and text to OpenAI for that reply. It leaves both the ordinary chat and the answer based on it out of local memory. The follow-up request has no web search tool. Let channel members know about this behavior before using it with private discussions.

## API usage report

Run `.\Kirara.cmd usage` to see UTC month-to-date totals, estimated costs, and a 30-day projection based on recorded days. It starts at installation. `.runtime/usage.sqlite` holds daily counts by model and request type without message text, IDs, prompts or response data. The chat average includes only initial chat responses. Memory batches and context requests count separately. Reasoning is already part of output tokens.

Estimates use [standard API pricing](https://developers.openai.com/api/docs/pricing) for GPT-6.3 Astra and GPT-Image-2.6 Sunburst. Missing cache or tool details and unknown prices make the estimate partial. Interrupted streams may never return usage. The $200 comparison is illustrative. The report cannot see your credit grant, billing cycle, account balance or spending elsewhere. It never blocks a request.

## OpenAI access and costs

Kirara checks [available models](https://developers.openai.com/api/reference/resources/models/methods/list) at startup and before each generation. Concurrent requests share a lookup. Kirara chooses the latest stable numbered Astra model from GPT-6.3 onward at maximum reasoning and the latest stable Sunburst model from GPT-Image-2.6 onward at maximum quality. Dated snapshots and specialist variants are skipped. If the model family names or supported settings change, update `src/openai.js`. Chat still works without image access.

Local hosting still uses the OpenAI API. Check [API usage](https://platform.openai.com/usage) and the [pricing page](https://developers.openai.com/api/docs/pricing) for costs. Kirara relies on the limits configured in OpenAI. If the key, project or organization hits its monthly spending limit, Kirara explains when replies can resume. Depleted credits, other quota failures and temporary rate limits get distinct notices. Failed requests are never automatically retried. The bot stays online.

The Responses API uses `store: false`. Requests for a user include a hashed platform and account ID as a safety identifier. The launcher avoids logging conversation text, image URLs and keys. Keep your `.env` and `.runtime` folder private.
