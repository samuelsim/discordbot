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

You can also run `npm test`, `npm run check` or `npm start` from a terminal. The last command runs Kirara in the foreground until you press Ctrl+C.

## Using Kirara

- Mention Kirara with a question, such as `@Kirara What causes an eclipse?`
- Attach a PNG, JPEG or WebP image to a mention to ask about it.
- Try `@Kirara Draw a black cat in a yellow raincoat`. Kirara uses the [image generation tool](https://developers.openai.com/api/docs/guides/image-generation) when the request calls for a new picture or an edit. Attach the image again for an edit. Asking how to draw something normally gets a written answer.
- Ask a question that needs current information, such as `@Kirara What changed in the latest Node.js release?` Kirara can use [web search](https://developers.openai.com/api/docs/guides/tools-web-search) and include clickable sources.

Kirara replies only to mentions from people in configured server channels. She handles one request at a time per user.

For each chat request, Kirara includes relevant exchanges from the previous ten channel messages, the first supported image per turn and up to 50 recent speaker names. The speaker list is held in memory.

## OpenAI access and costs

Kirara checks [available models](https://developers.openai.com/api/reference/resources/models/methods/list) at startup and before each generation. Concurrent requests share a lookup. Kirara chooses the latest stable numbered Astra model from GPT-6.3 onward at maximum reasoning and the latest stable Sunburst model from GPT-Image-2.6 onward at maximum quality. Dated snapshots and specialist variants are skipped. If the model family names or supported settings change, update `src/openai.js`. Chat still works without image access.

Local hosting still uses the OpenAI API. Check [API usage](https://platform.openai.com/usage) and the [pricing page](https://developers.openai.com/api/docs/pricing) for costs. Kirara relies on the limits configured in OpenAI. If the key, project or organization hits its monthly spending limit, Kirara explains when replies can resume. Depleted credits, other quota failures and temporary rate limits get distinct notices. Failed requests are never automatically retried. The bot stays online.

The Responses API uses `store: false`. Requests for a user include a hashed Discord ID as a safety identifier. The launcher avoids logging conversation text, image URLs and keys. Keep your `.env` and `.runtime` folder private.
