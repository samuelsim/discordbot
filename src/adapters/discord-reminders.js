'use strict';

const { MessageFlags, PermissionFlagsBits: Permissions, Routes } = require('discord.js');
const { matchesReminder } = require('../reminders');

function createReminderSender(bot, config) {
  return async function send({ roomId, channelId, userId, questionId, text }, signal) {
    const botId = bot.user?.id;
    const allowed = () => !signal?.aborted && bot.isReady() && bot.user?.id === botId &&
      config.channels.has(channelId) && (!config.users || config.users.has(userId));
    const guildId = roomId?.split('/')[1];
    if (![botId, guildId, channelId, userId, questionId].every(id => typeof id === 'string' && /^\d{1,20}$/.test(id)) ||
        roomId !== [botId, guildId, channelId].join('/') || !allowed()) return false;

    try {
      const channel = await bot.channels.fetch(channelId, { force: true });
      if (channel?.id !== channelId || channel.guild?.id !== guildId || !channel.isSendable()) return false;
      const thread = channel.isThread();
      if (thread) {
        if (channel.archived || channel.locked || !channel.parentId) return false;
        // Thread permissions come from the parent. Only fetch its metadata.
        const parent = await bot.channels.fetch(channel.parentId, { force: true });
        if (parent?.id !== channel.parentId || parent.guild?.id !== guildId) return false;
        // Target the single-member endpoint even if Discord.js hasn't cached this user.
        const membership = await bot.rest.get(Routes.threadMembers(channelId, userId));
        if (membership?.id !== channelId || membership.user_id !== userId) return false;
      }

      const guild = channel.guild;
      const [member, self] = await Promise.all([
        guild.members.fetch({ user: userId, force: true, cache: false }),
        guild.members.fetch({ user: botId, force: true, cache: false }),
        guild.roles.fetch(),
      ]);
      const required = Permissions.ViewChannel | Permissions.ReadMessageHistory |
        (thread ? Permissions.SendMessagesInThreads : Permissions.SendMessages);
      if (member?.id !== userId || self?.id !== botId || !allowed() ||
          ![member, self].every(m => m.guild.id === guildId && !m.isCommunicationDisabled() &&
            channel.permissionsFor(m)?.has(required))) return false;

      // An edit or deletion may have happened while Kirara was offline.
      const source = await channel.messages.fetch({ message: questionId, force: true, cache: false });
      if (source?.id !== questionId || source.channelId !== channelId || source.guildId !== guildId ||
          source.author?.id !== userId || source.author.bot || source.webhookId || source.system ||
          source.editedTimestamp || !source.mentions.users.has(botId) || !source.content) return false;
      const content = source.content.replace(/<@!?(\d+)>/g, (token, id) => id === botId ? '' : token);
      if (!matchesReminder(content, text) || !allowed()) return false;
      await source.reply({
        content: '⏰ Reminder · `' + text + '`',
        flags: MessageFlags.SuppressEmbeds,
        allowedMentions: { parse: [], repliedUser: true },
        failIfNotExists: true,
      });
      return true;
    } catch (error) {
      if (error?.status === 403 || error?.status === 404) return false;
      throw error;
    }
  };
}

module.exports = { createReminderSender };
