'use strict';

const { once } = require('node:events');
const { Client, Events, GatewayIntentBits, PermissionFlagsBits, ApplicationFlags, Partials, MessageFlags } = require('discord.js');
const { ConfigError } = require('../config');
const { reportError } = require('../errors');
const { createReminderSender } = require('./discord-reminders');
const { RETENTION } = require('../memory');

function isRequest(message, botId, config) {
  return Boolean(message.guildId && !message.author.bot && !message.webhookId &&
    !message.system && config.channels.has(message.channelId) &&
    (!config.users || config.users.has(message.author.id)) && message.mentions.users.has(botId));
}

function plainText(message, botId) {
  return message.content.replace(/<@!?(\d+)>/g, (_, id) => {
    if (id === botId) return '';
    return '@' + (message.mentions.users.get(id)?.username || 'user');
  }).trim();
}

function readRequest(message, botId) {
  const text = plainText(message, botId);
  const image = message.attachments.find(file =>
    /^image\/(png|jpeg|webp)$/i.test(file.contentType) && file.url.startsWith('https://'));
  return { text, imageUrl: image?.url };
}

// Only the requesting channel is reachable. The model cannot choose a channel,
// a user or a message ID. Ordinary chat is never written to the memory database.
async function readChannelContext(message, config) {
  const botId = message.client.user.id;
  const messages = await message.channel.messages.fetch({ before: message.id, limit: 50, cache: false });
  const target = message.reference?.messageId;
  const cutoff = Date.now() - RETENTION;
  const result = [];
  for (const item of [...messages.values()].reverse()) {
    if (item.guildId !== message.guildId || item.channelId !== message.channelId ||
        item.createdTimestamp <= cutoff || item.author.bot || item.webhookId || item.system ||
        item.mentions.users.has(botId) || !item.content?.trim() ||
        (config.users && !config.users.has(item.author.id))) continue;
    result.push({
      author: item.author.username, text: plainText(item, botId),
      ...(item.id === target ? { repliedTo: true } : {}),
    });
  }
  return result;
}

const rsvpOptions = new Map([
  ['join', ['Going', 'join the plan', 3]],
  ['maybe', ['Maybe', 'maybe for the plan', 2]],
  ['leave', ['Count me out', 'leave the plan', 2]],
]);

function planButtons() {
  return [{ type: 1, components: [...rsvpOptions].map(([action, [label, , style]]) =>
    ({ type: 2, label, style, custom_id: 'kirara:plan:' + action })) }];
}

function identity(message) {
  const { id, channelId, guildId, client } = message;
  // This is also the key in pre-adapter databases. Keep old Discord rows usable.
  return { id, channelId, roomId: [client.user.id, guildId, channelId].join('/'), platform: 'discord',
    editBoard: (boardId, content, interactive) => message.channel.messages.edit(boardId, {
      content, components: interactive ? planButtons() : [],
    }),
  };
}

function discordHandler(config, handle) {
  async function receive(message) {
    const botId = message.client.user.id;
    if (!message.guildId || !config.channels.has(message.channelId) || !message.author) return;
    const direct = isRequest(message, botId, config);
    if (!direct && !handle.observe) return;
    const chat = identity(message);
    if (message.system || message.webhookId || message.author.bot ||
        (config.users && !config.users.has(message.author.id))) {
      return handle.clear?.(chat.roomId);
    }
    const normalized = {
      ...chat, createdTimestamp: message.createdTimestamp,
      author: { id: message.author.id, username: message.author.username },
      reference: message.reference && { messageId: message.reference.messageId },
      canRead: () => Boolean(message.member?.permissionsIn(message.channel).has(PermissionFlagsBits.ReadMessageHistory)),
      canManage: () => Boolean(message.member?.permissionsIn(message.channel).has(PermissionFlagsBits.ManageChannels)),
      readChannel: config.channelContext ? () => readChannelContext(message, config) : undefined,
      async reply({ board, ...payload }) {
        if (board) payload.components = planButtons();
        const sent = await message.reply(payload);
        return {
          id: sent.id, edit: update => sent.edit(update),
          isGone: error => error?.code === 10008 || error?.code === 10003,
        };
      },
    };
    if (direct) {
      const { text, imageUrl } = readRequest(message, botId);
      return handle({ ...normalized, content: text, imageUrl });
    }
    return handle.observe({
      ...normalized,
      async readText() {
        const item = await message.channel.messages.fetch({ message: message.id, cache: false, force: true });
        if (item?.id !== message.id || item.author?.id !== message.author.id || item.channelId !== message.channelId ||
            item.editedTimestamp || item.system || item.webhookId || item.mentions?.users.has(botId)) return null;
        return item.content;
      },
    });
  }

  receive.button = async interaction => {
    if (!handle.rsvp || !interaction.isButton() || !interaction.inGuild() ||
        !config.channels.has(interaction.channelId) ||
        interaction.message.author?.id !== interaction.client.user.id) return;
    handle.clear?.(identity(interaction).roomId);
    const code = interaction.customId.match(/^kirara:plan:(join|maybe|leave)$/)?.[1];
    if (!code) return;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const canRead = () => Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.ReadMessageHistory));
    const user = interaction.user;
    if (!canRead() || user.bot || (config.users && !config.users.has(user.id))) {
      return interaction.editReply('You don’t have access to this plan.');
    }
    const done = await handle.rsvp({
      ...identity(interaction), canRead,
      author: { id: user.id, username: user.username },
      reference: { messageId: interaction.message.id }, content: rsvpOptions.get(code)[1],
    });
    await interaction.editReply(done ? 'RSVP updated.' : 'I couldn’t update that board. Ask me to show the plan.');
  };
  receive.remove = message => {
    if (config.channels.has(message.channelId)) handle.remove(identity(message));
  };
  receive.edited = (before, after) => {
    if (!config.channels.has(after.channelId) || !after.editedTimestamp) return;
    if (before.content === after.content && before.attachments?.equals?.(after.attachments) !== false) return;
    if ((after.author?.id ?? before.author?.id) === after.client.user.id) return;
    handle.edited(identity(after));
  };
  return receive;
}

async function checkChannels(bot, channels) {
  let usable = 0;
  for (const [i, id] of [...channels].entries()) {
    const label = 'CHANNEL_IDS entry ' + (i + 1);
    try {
      const channel = await bot.channels.fetch(id);
      if (!channel?.guild || !channel.isSendable()) {
        console.warn(label + ' is not a server chat channel.');
        continue;
      }
      const permissions = channel.permissionsFor(bot.user);
      const send = channel.isThread() ? 'SendMessagesInThreads' : 'SendMessages';
      const missing = ['ViewChannel', send, 'ReadMessageHistory', 'AttachFiles']
        .filter(name => !permissions?.has(PermissionFlagsBits[name]));
      if (missing.length) console.warn(label + ' needs ' + missing.join(', ') + '.');
      if (missing.every(name => name === 'AttachFiles')) usable++;
    } catch (error) {
      reportError('Unable to read ' + label, error);
    }
  }
  console.log('Usable chat channels: ' + usable + '/' + channels.size);
  if (!usable) throw new ConfigError('Check CHANNEL_IDS and the bot’s Discord server permissions.');
  return usable;
}

function createDiscord(config) {
  // Discord includes message content for direct mentions and the bot's own messages.
  const bot = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
    partials: [Partials.Message],
    allowedMentions: { parse: [], repliedUser: false },
  });
  bot.on(Events.Error, error => reportError('Discord error', error));
  bot.on(Events.ShardError, error => reportError('Discord gateway error', error));
  bot.on(Events.ShardDisconnect, event => console.warn(new Date().toISOString(), 'Discord disconnected', event.code));
  bot.on(Events.ShardResume, () => console.log(new Date().toISOString(), 'Discord connection resumed.'));

  return {
    allowedUsers: config.users,
    sendReminder: createReminderSender(bot, config),
    async check() {
      await Promise.all([
        once(bot, Events.ClientReady, { signal: AbortSignal.timeout(60_000) }),
        bot.login(config.token),
      ]);
      const usable = await checkChannels(bot, config.channels);
      // REST message access is determined by the application flags. We don't
      // subscribe to a feed of ordinary message content through the Gateway.
      config.channelContext = bot.application.flags.any(
        ApplicationFlags.GatewayMessageContent | ApplicationFlags.GatewayMessageContentLimited);
      console.log('On-demand channel context: ' + (config.channelContext ? 'available' : 'disabled'));
      return { channels: usable };
    },
    start(handle) {
      const receive = discordHandler(config, handle);
      bot.on(Events.InteractionCreate, interaction => {
        receive.button(interaction).catch(error => reportError('Plan button failed', error));
      });
      bot.on(Events.MessageDelete, receive.remove);
      bot.on(Events.MessageBulkDelete, messages => messages.forEach(receive.remove));
      bot.on(Events.MessageUpdate, receive.edited);
      bot.on(Events.MessageCreate, message => {
        receive(message).catch(error => reportError('Discord reply failed', error));
      });
    },
    stop: () => bot.destroy(),
  };
}

module.exports = { createDiscord, discordHandler };
