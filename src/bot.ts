/**
 * bot.ts — Telegram Bot using grammy.
 *
 * Long polling mode. Handles commands, routes messages by topic,
 * manages forum topics, and enforces sender gating.
 */

import { Bot, Context, GrammyError, HttpError } from 'grammy';
import type { Config } from './types';

// ── Types ──────────────────────────────────────────────────────────────────────

export interface BotCallbacks {
  /** Called when user wants a new session */
  onNewSession: (
    chatId: number,
    topicId: number | undefined,
    workingDir: string,
    senderName: string
  ) => Promise<{ topicId: number; displayName: string }>;
  /** Called when a message arrives for an existing session */
  onMessage: (
    topicId: number,
    text: string,
    senderName: string,
    chatId: number
  ) => void;
  /** Called when user wants to close a session */
  onCloseSession: (topicId: number) => void;
  /** Called when user requests session list */
  onListSessions: () => Array<{
    topicId: number;
    displayName: string;
    workingDir: string;
    lastActivity: string;
  }>;
  /** Check if a topic has an active session */
  hasSession: (topicId: number) => boolean;
}

// ── Message chunking ───────────────────────────────────────────────────────────

const TELEGRAM_MAX_LENGTH = 4096;

/**
 * Split a long message into chunks that respect Telegram's 4096 char limit.
 * Tries to split at newlines, then at spaces, and avoids breaking code blocks.
 */
export function chunkMessage(text: string): string[] {
  if (text.length <= TELEGRAM_MAX_LENGTH) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (remaining.length <= TELEGRAM_MAX_LENGTH) {
      chunks.push(remaining);
      break;
    }

    let splitAt = TELEGRAM_MAX_LENGTH;

    // Try to split at a newline
    const lastNewline = remaining.lastIndexOf('\n', TELEGRAM_MAX_LENGTH);
    if (lastNewline > TELEGRAM_MAX_LENGTH * 0.3) {
      splitAt = lastNewline + 1;
    } else {
      // Try to split at a space
      const lastSpace = remaining.lastIndexOf(' ', TELEGRAM_MAX_LENGTH);
      if (lastSpace > TELEGRAM_MAX_LENGTH * 0.3) {
        splitAt = lastSpace + 1;
      }
    }

    // Check if we're inside a code block — if so, close and reopen it
    const chunk = remaining.slice(0, splitAt);
    const codeBlockCount = (chunk.match(/```/g) || []).length;

    if (codeBlockCount % 2 !== 0) {
      // Odd number of ``` means we're inside a code block
      // Find the last ``` and split before the code block line
      const lastCodeBlock = chunk.lastIndexOf('```');
      const lineStart = chunk.lastIndexOf('\n', lastCodeBlock);
      if (lineStart > TELEGRAM_MAX_LENGTH * 0.2) {
        splitAt = lineStart + 1;
      } else {
        // Can't avoid splitting the code block — close it and reopen
        chunks.push(remaining.slice(0, splitAt) + '\n```');
        remaining = '```\n' + remaining.slice(splitAt);
        continue;
      }
    }

    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt);
  }

  return chunks;
}

// ── Escape MarkdownV2 ──────────────────────────────────────────────────────────

/**
 * Escape special characters for Telegram MarkdownV2 parse mode.
 * Only use this for plain text — don't double-escape formatted content.
 */
export function escapeMarkdownV2(text: string): string {
  return text.replace(/([_*\[\]()~`>#+\-=|{}.!\\])/g, '\\$1');
}

// ── Bot creation ───────────────────────────────────────────────────────────────

export function createBot(config: Config, callbacks: BotCallbacks): Bot {
  const bot = new Bot(config.botToken);
  const allowedUsers = new Set(config.allowedUserIds);

  // ── Sender gating middleware ─────────────────────────────────────────────
  bot.use(async (ctx, next) => {
    const userId = ctx.from?.id;
    if (!userId || !allowedUsers.has(userId)) {
      // Silently drop messages from unauthorized users
      return;
    }

    // Auto-detect forum group ID
    if (
      ctx.chat?.type === 'supergroup' &&
      !config.forumChatId &&
      ctx.chat.id
    ) {
      config.forumChatId = ctx.chat.id;
    }

    await next();
  });

  // ── /help command ────────────────────────────────────────────────────────
  bot.command('help', async (ctx) => {
    const helpText = [
      '🤖 *Claude Telegram Sessions*\n',
      'Commands:',
      '`/new <path>` — Start a new Claude session in a directory',
      '`/list` — Show active sessions',
      '`/close` — Close the session in this topic',
      '`/status` — Show bot status',
      '`/help` — Show this help\n',
      'In a forum group, each topic is a separate Claude session\\.',
      'In DMs, you get a single session\\.\n',
      'Examples:',
      '`/new ~/repos/my-api`',
      '`/new /home/user/projects/frontend`',
    ].join('\n');

    await ctx.reply(helpText, { parse_mode: 'MarkdownV2' }).catch(() =>
      ctx.reply(helpText.replace(/[\\*`]/g, ''))
    );
  });

  // ── /new command ─────────────────────────────────────────────────────────
  bot.command('new', async (ctx) => {
    const workingDir =
      ctx.match?.trim() || config.defaultWorkingDir || process.cwd();
    const senderName =
      ctx.from?.first_name || ctx.from?.username || 'User';
    const chatId = ctx.chat.id;
    const currentTopicId = ctx.message?.message_thread_id;

    try {
      const { topicId, displayName } = await callbacks.onNewSession(
        chatId,
        currentTopicId,
        workingDir,
        senderName
      );

      if (topicId !== currentTopicId) {
        // Session was created in a new topic — tell the user
        await ctx.reply(
          `✅ Session started for \`${escapeMarkdownV2(workingDir)}\`\\. Continuing in topic ↓`,
          { parse_mode: 'MarkdownV2' }
        ).catch(() =>
          ctx.reply(`✅ Session started for ${workingDir}. Continuing in topic ↓`)
        );
      } else {
        await ctx.reply(
          `✅ Session started: *${escapeMarkdownV2(displayName)}*\nWorking directory: \`${escapeMarkdownV2(workingDir)}\``,
          { parse_mode: 'MarkdownV2' }
        ).catch(() =>
          ctx.reply(`✅ Session started: ${displayName}\nWorking directory: ${workingDir}`)
        );
      }
    } catch (err: any) {
      await ctx.reply(`❌ Failed to start session: ${err.message}`);
    }
  });

  // ── /list command ────────────────────────────────────────────────────────
  bot.command('list', async (ctx) => {
    const sessions = callbacks.onListSessions();
    if (sessions.length === 0) {
      await ctx.reply('No active sessions.');
      return;
    }

    const lines = sessions.map(
      (s, i) =>
        `${i + 1}\\. *${escapeMarkdownV2(s.displayName)}*\n   📁 \`${escapeMarkdownV2(s.workingDir)}\`\n   🕐 Last active: ${escapeMarkdownV2(s.lastActivity)}`
    );

    const text = `📋 *Active Sessions* \\(${sessions.length}\\)\n\n${lines.join('\n\n')}`;
    await ctx.reply(text, { parse_mode: 'MarkdownV2' }).catch(() =>
      ctx.reply(
        `📋 Active Sessions (${sessions.length})\n\n` +
          sessions
            .map(
              (s, i) =>
                `${i + 1}. ${s.displayName}\n   📁 ${s.workingDir}\n   🕐 Last active: ${s.lastActivity}`
            )
            .join('\n\n')
      )
    );
  });

  // ── /close command ───────────────────────────────────────────────────────
  bot.command('close', async (ctx) => {
    const topicId = ctx.message?.message_thread_id;
    if (!topicId) {
      await ctx.reply(
        '⚠️ Use this command in a session topic to close that session.'
      );
      return;
    }

    if (!callbacks.hasSession(topicId)) {
      await ctx.reply('No active session in this topic.');
      return;
    }

    callbacks.onCloseSession(topicId);
    await ctx.reply('🔴 Session closed.');
  });

  // ── /status command ──────────────────────────────────────────────────────
  bot.command('status', async (ctx) => {
    const sessions = callbacks.onListSessions();
    const uptime = process.uptime();
    const hours = Math.floor(uptime / 3600);
    const minutes = Math.floor((uptime % 3600) / 60);

    await ctx.reply(
      [
        '📊 *Bot Status*\n',
        `Active sessions: ${sessions.length}`,
        `Uptime: ${hours}h ${minutes}m`,
        `Forum group: ${config.forumChatId ? `\`${config.forumChatId}\`` : 'Not detected yet'}`,
        `Idle timeout: ${config.idleTimeoutMinutes}min`,
      ].join('\n'),
      { parse_mode: 'MarkdownV2' }
    ).catch(() =>
      ctx.reply(
        [
          '📊 Bot Status\n',
          `Active sessions: ${sessions.length}`,
          `Uptime: ${hours}h ${minutes}m`,
          `Forum group: ${config.forumChatId || 'Not detected yet'}`,
          `Idle timeout: ${config.idleTimeoutMinutes}min`,
        ].join('\n')
      )
    );
  });

  // ── Regular messages → route to session ──────────────────────────────────
  bot.on('message:text', async (ctx) => {
    const text = ctx.message.text;
    // Skip if it's a command (already handled above)
    if (text.startsWith('/')) return;

    const topicId = ctx.message.message_thread_id;
    const senderName =
      ctx.from?.first_name || ctx.from?.username || 'User';
    const chatId = ctx.chat.id;

    if (topicId && callbacks.hasSession(topicId)) {
      // Route to existing session
      callbacks.onMessage(topicId, text, senderName, chatId);
    } else if (ctx.chat.type === 'private') {
      // DM mode — use topic 0 for the default session
      if (callbacks.hasSession(0)) {
        callbacks.onMessage(0, text, senderName, chatId);
      } else {
        // Auto-create a DM session
        try {
          const workingDir = config.defaultWorkingDir || process.cwd();
          const { topicId: newTopicId } = await callbacks.onNewSession(
            chatId,
            0,
            workingDir,
            senderName
          );
          callbacks.onMessage(newTopicId, text, senderName, chatId);
        } catch (err: any) {
          await ctx.reply(`❌ Failed to start session: ${err.message}`);
        }
      }
    } else if (topicId) {
      // Message in a topic without a session — hint the user
      await ctx.reply(
        '💡 No session in this topic. Use `/new <path>` to start one.',
        { parse_mode: 'MarkdownV2' }
      ).catch(() =>
        ctx.reply('💡 No session in this topic. Use /new <path> to start one.')
      );
    }
  });

  // ── Error handling ───────────────────────────────────────────────────────
  bot.catch((err) => {
    const ctx = err.ctx;
    console.error(`[bot] Error for update ${ctx.update.update_id}:`);
    const e = err.error;
    if (e instanceof GrammyError) {
      console.error(`[bot] Grammy error: ${e.description}`);
    } else if (e instanceof HttpError) {
      console.error(`[bot] HTTP error: ${e}`);
    } else {
      console.error(`[bot] Unknown error:`, e);
    }
  });

  return bot;
}

// ── Send message with chunking and parse mode fallback ─────────────────────────

export async function sendMessage(
  bot: Bot,
  chatId: number,
  topicId: number | undefined,
  text: string
): Promise<void> {
  const chunks = chunkMessage(text);

  for (const chunk of chunks) {
    const options: any = {};
    if (topicId) {
      options.message_thread_id = topicId;
    }

    // Try MarkdownV2 first, fall back to plain text
    try {
      await bot.api.sendMessage(chatId, chunk, {
        ...options,
        parse_mode: 'MarkdownV2',
      });
    } catch {
      try {
        // Try Markdown (legacy)
        await bot.api.sendMessage(chatId, chunk, {
          ...options,
          parse_mode: 'Markdown',
        });
      } catch {
        // Fall back to plain text
        await bot.api.sendMessage(chatId, chunk, options);
      }
    }

    // Small delay between chunks to avoid rate limiting
    if (chunks.length > 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}
