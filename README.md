# Kirara

Kirara is a Discord bot that runs on your PC. Mention her in a configured server channel to chat, ask about an attachment or generate an image. Edit `initialization-prompt.txt` to change her personality.

## Running Kirara on Windows

Double-click **Kirara.cmd** and choose **1 Start**. The bot runs in the background while your PC is awake, connected to the internet and signed in. Start it again after a restart or sign-out.

| Menu | PowerShell command | What it does |
| --- | --- | --- |
| 1 | `.\Kirara.cmd start` | Starts the bot in the background. |
| 2 | `.\Kirara.cmd status` | Shows the process and recent log entries. |
| 3 | `.\Kirara.cmd stop` | Stops the background process. |
| 4 | `.\Kirara.cmd check` | Checks model and Discord channel access without sending messages or generating replies. |
| 5 | `.\Kirara.cmd test` | Runs the offline tests. |

Stop and restart Kirara after changing settings or the prompt. Run only one copy per Discord token to avoid duplicate replies and API charges. The launcher keeps logs and process information in `.runtime`.

## First-time setup

1. Install [Node.js](https://nodejs.org/) 24.17 or newer. Open PowerShell in the project folder and run `npm.cmd ci --ignore-scripts`.
2. Create a bot in the [Discord Developer Portal](https://discord.com/developers/applications) and invite it to your server. Give it **View Channel**, **Read Message History**, **Send Messages** and **Attach Files** in the channels you want to use. Threads also need **Send Messages in Threads**.
3. If you don't already have a `.env` file, copy `.env.example` to `.env`. Fill in the required settings below. Keep `.env` private.
4. Run `.\Kirara.cmd check` and confirm all expected channels are usable. Then run `.\Kirara.cmd start`.

| Setting | Value |
| --- | --- |
| `TOKEN` | Discord bot token. If set, `DISCORD_TOKEN` takes precedence. |
| `OPENAI_API_KEY` | [OpenAI API key](https://platform.openai.com/api-keys) with access to model listing, Responses and image generation. |
| `CHANNEL_IDS` | Comma-separated Discord channel IDs. Enable Developer Mode in Discord to copy IDs. Each thread needs its own ID. |
| `ALLOWED_USER_IDS` | Optional comma-separated Discord user IDs. Leave blank to allow everyone in the selected channels. |
| `DAILY_REQUEST_LIMIT` | Optional positive integer for the whole bot. Includes failed attempts and resets at midnight UTC or on restart. Leave blank for unlimited requests. |

You can also run `npm test`, `npm run check` or `npm start` from a terminal. The last command runs Kirara in the foreground until you press Ctrl+C.

## Using Kirara

- Mention Kirara with a question, such as `@Kirara What causes an eclipse?`
- Attach a PNG, JPEG or WebP image to a mention to ask about it.
- Type `@Kirara $image$ a cat in a spacesuit` to generate a picture. The original `$dall-e$` command also works.

Kirara ignores DMs, other bots and messages that don't mention her. She handles one request at a time per user.

## Conversation context and API costs

People in the same channel share conversation context. For chat, Kirara sends OpenAI the current request, relevant exchanges from the previous ten messages, the first supported image per turn and up to 50 recent speaker names from that channel. Speaker names are kept in memory. The Responses API uses `store: false`. Image generation sends the prompt without chat history. A hashed Discord user ID accompanies requests.

Kirara checks the [available models](https://developers.openai.com/api/reference/resources/models/methods/list) at startup and before each generation. She uses the latest stable numbered Astra version from GPT-6.3 onward with maximum reasoning, and the latest stable Sunburst version from GPT-Image-2.6 onward with maximum image quality. Dated snapshots and specialist variants are skipped. A change in model family names or effort levels may require updating `src/openai.js`. Chat works without image access.

OpenAI API usage can incur charges even when running on your own PC. Maximum effort can increase usage and response time. The daily request limit counts requests regardless of cost. Check [API usage](https://platform.openai.com/usage) to track spending.
