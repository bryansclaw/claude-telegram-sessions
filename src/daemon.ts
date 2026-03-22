/**
 * daemon.ts — Session Manager / Local Daemon.
 *
 * Runs the Telegram bot, manages Claude Code processes,
 * and routes messages between bot ↔ Claude sessions via IPC.
 */

import { spawn, ChildProcess } from 'child_process';
import path from 'path';
import os from 'os';
import fs from 'fs';
import { Bot } from 'grammy';
import { createBot, sendMessage, type BotCallbacks } from './bot';
import {
  loadConfig,
  writeDaemonPid,
  removeDaemonPid,
  getLogFile,
} from './config';
import type { Config, Session } from './types';

// ── State ──────────────────────────────────────────────────────────────────────

let config: Config;
let bot: Bot;
let idleCheckTimer: NodeJS.Timeout | null = null;

/** topicId → Session */
const sessions = new Map<number, Session>();

/** Session counter for unique IDs */
let sessionCounter = 0;

const CHANNEL_SCRIPT = path.join(__dirname, 'channel.js');
// If running via tsx/ts-node, use the .ts source
const CHANNEL_SCRIPT_TS = path.join(__dirname, '..', 'src', 'channel.ts');

function getChannelScript(): string {
  if (fs.existsSync(CHANNEL_SCRIPT)) return CHANNEL_SCRIPT;
  return CHANNEL_SCRIPT_TS;
}

// ── Logging ────────────────────────────────────────────────────────────────────

function log(msg: string, ...args: any[]): void {
  const ts = new Date().toISOString();
  const line = `[${ts}] [daemon] ${msg} ${args.map((a) => JSON.stringify(a)).join(' ')}`;
  console.log(line);
}

// ── Topic name generation ──────────────────────────────────────────────────────

function makeTopicName(workingDir: string): string {
  const expanded = workingDir.replace(/^~/, os.homedir());
  const base = path.basename(expanded);
  // Shorten the path for display
  const short = workingDir.startsWith('~/')
    ? workingDir
    : workingDir.startsWith(os.homedir())
      ? '~/' + path.relative(os.homedir(), workingDir)
      : workingDir;
  return `${base} (${short})`;
}

// ── Expand tilde ───────────────────────────────────────────────────────────────

function expandPath(p: string): string {
  if (p.startsWith('~/')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return path.resolve(p);
}

// ── Session management ─────────────────────────────────────────────────────────

async function openSession(
  chatId: number,
  topicId: number | undefined,
  workingDir: string,
  senderName: string
): Promise<{ topicId: number; displayName: string }> {
  const cwd = expandPath(workingDir);
  const displayName = makeTopicName(workingDir);

  // Validate directory exists
  if (!fs.existsSync(cwd)) {
    throw new Error(`Directory not found: ${cwd}`);
  }

  let finalTopicId = topicId;

  // If we're in a forum group and not already in a topic, create one
  if (config.forumChatId && !topicId) {
    try {
      const result = await bot.api.createForumTopic(config.forumChatId, displayName);
      finalTopicId = result.message_thread_id;
      log(`Created forum topic: ${displayName} (${finalTopicId})`);
    } catch (err: any) {
      log(`Failed to create forum topic: ${err.message}`);
      // Fall back to using the chat without a topic
      finalTopicId = 0;
    }
  }

  if (finalTopicId === undefined) {
    finalTopicId = 0;
  }

  // Check if there's already a session for this topic
  if (sessions.has(finalTopicId)) {
    throw new Error(
      `Session already exists in this topic. Use /close first.`
    );
  }

  const sessionId = `tg-session-${++sessionCounter}-${Date.now()}`;
  log(`Opening session ${sessionId} in ${cwd}`);

  const channelScript = getChannelScript();
  const isTs = channelScript.endsWith('.ts');

  // Spawn Claude Code with our channel as MCP server
  // We write a temporary .mcp.json for Claude to discover the channel
  const mcpConfigDir = path.join(
    os.homedir(),
    '.claude-telegram-sessions',
    'sessions',
    sessionId
  );
  fs.mkdirSync(mcpConfigDir, { recursive: true });

  const mcpConfig = {
    mcpServers: {
      'claude-telegram-session': {
        command: isTs ? 'npx' : 'node',
        args: isTs ? ['tsx', channelScript] : [channelScript],
        env: {
          CLAUDE_TG_SESSION_ID: sessionId,
          CLAUDE_TG_TOPIC_ID: String(finalTopicId),
          CLAUDE_TG_SENDER_NAME: senderName,
          CLAUDE_TG_IPC_FD: '3',
        },
      },
    },
  };

  // Write .mcp.json in the working directory temporarily
  const mcpJsonPath = path.join(mcpConfigDir, '.mcp.json');
  fs.writeFileSync(mcpJsonPath, JSON.stringify(mcpConfig, null, 2));

  // Spawn Claude Code
  const claudeProcess = spawn(
    'claude',
    [
      '--dangerously-load-development-channels',
      'server:claude-telegram-session',
      '--print', // non-interactive mode
      '--mcp-config',
      mcpJsonPath,
    ],
    {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        CLAUDE_TG_SESSION_ID: sessionId,
        CLAUDE_TG_TOPIC_ID: String(finalTopicId),
      },
      detached: false,
    }
  );

  const session: Session = {
    sessionId,
    topicId: finalTopicId,
    workingDir: cwd,
    claudeProcess,
    ipcStream: claudeProcess.stdin,
    createdAt: new Date(),
    lastActivityAt: new Date(),
    displayName,
  };

  sessions.set(finalTopicId, session);

  // Collect Claude stdout — this is where replies come from in --print mode
  let stdoutBuffer = '';
  claudeProcess.stdout?.on('data', (data: Buffer) => {
    stdoutBuffer += data.toString();
    log(`[claude:${sessionId.slice(0, 12)}:stdout] ${data.toString().trim()}`);
  });

  claudeProcess.stdout?.on('end', () => {
    // When Claude finishes, send the accumulated output as a reply
    if (stdoutBuffer.trim()) {
      sendMessage(
        bot,
        chatId,
        finalTopicId || undefined,
        stdoutBuffer.trim()
      ).catch((err) =>
        log(`Failed to send Claude output: ${err.message}`)
      );
    }
    stdoutBuffer = '';
  });

  claudeProcess.stderr?.on('data', (data: Buffer) => {
    log(`[claude:${sessionId.slice(0, 12)}:stderr] ${data.toString().trim()}`);
  });

  // Handle Claude process exit
  claudeProcess.on('exit', (code) => {
    log(`Claude process exited for session ${sessionId} with code ${code}`);

    // Send any remaining output
    if (stdoutBuffer.trim()) {
      sendMessage(
        bot,
        chatId,
        finalTopicId || undefined,
        stdoutBuffer.trim()
      ).catch((err) =>
        log(`Failed to send remaining output: ${err.message}`)
      );
    }

    cleanupSession(finalTopicId!);
  });

  claudeProcess.on('error', (err) => {
    log(`Claude process error for session ${sessionId}: ${err.message}`);
    sendMessage(
      bot,
      chatId,
      finalTopicId || undefined,
      `❌ Claude process error: ${err.message}`
    ).catch(() => {});
  });

  log(`Session ${sessionId} started (topic ${finalTopicId})`);
  return { topicId: finalTopicId, displayName };
}

function sendToSession(
  topicId: number,
  text: string,
  senderName: string,
  chatId: number
): void {
  const session = sessions.get(topicId);
  if (!session) {
    log(`No session for topic ${topicId}`);
    return;
  }

  session.lastActivityAt = new Date();

  // In --print mode, we write to stdin and Claude processes it
  if (session.claudeProcess.stdin && !session.claudeProcess.stdin.destroyed) {
    session.claudeProcess.stdin.write(text + '\n');
  } else {
    // Session's stdin is closed — need to spawn a new Claude process for this message
    log(`Session ${session.sessionId} stdin closed, spawning new process`);
    respawnForMessage(session, text, senderName, chatId);
  }
}

/**
 * Respawn a Claude process for a session when the previous one has exited.
 * This handles the case where Claude Code runs in --print mode (single-shot).
 */
function respawnForMessage(
  session: Session,
  text: string,
  senderName: string,
  chatId: number
): void {
  const channelScript = getChannelScript();
  const isTs = channelScript.endsWith('.ts');

  const mcpConfigDir = path.join(
    os.homedir(),
    '.claude-telegram-sessions',
    'sessions',
    session.sessionId
  );
  const mcpJsonPath = path.join(mcpConfigDir, '.mcp.json');

  const claudeProcess = spawn(
    'claude',
    [
      '--dangerously-load-development-channels',
      'server:claude-telegram-session',
      '--print',
      '--mcp-config',
      mcpJsonPath,
    ],
    {
      cwd: session.workingDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        CLAUDE_TG_SESSION_ID: session.sessionId,
        CLAUDE_TG_TOPIC_ID: String(session.topicId),
      },
      detached: false,
    }
  );

  session.claudeProcess = claudeProcess;
  session.ipcStream = claudeProcess.stdin;

  let stdoutBuffer = '';
  claudeProcess.stdout?.on('data', (data: Buffer) => {
    stdoutBuffer += data.toString();
  });

  claudeProcess.stdout?.on('end', () => {
    if (stdoutBuffer.trim()) {
      sendMessage(
        bot,
        chatId,
        session.topicId || undefined,
        stdoutBuffer.trim()
      ).catch((err) => log(`Failed to send output: ${err.message}`));
    }
  });

  claudeProcess.stderr?.on('data', (data: Buffer) => {
    log(
      `[claude:${session.sessionId.slice(0, 12)}:stderr] ${data.toString().trim()}`
    );
  });

  claudeProcess.on('exit', (code) => {
    log(
      `Claude respawned process exited for session ${session.sessionId} with code ${code}`
    );
    if (stdoutBuffer.trim()) {
      sendMessage(
        bot,
        chatId,
        session.topicId || undefined,
        stdoutBuffer.trim()
      ).catch(() => {});
    }
  });

  claudeProcess.on('error', (err) => {
    log(
      `Claude respawned process error for ${session.sessionId}: ${err.message}`
    );
  });

  // Send the message
  claudeProcess.stdin?.write(text + '\n');
  claudeProcess.stdin?.end();
}

function closeSession(topicId: number): void {
  const session = sessions.get(topicId);
  if (!session) return;

  log(`Closing session ${session.sessionId}`);

  // Kill Claude process
  try {
    session.claudeProcess.kill('SIGTERM');
  } catch {}

  // Force kill after grace period
  setTimeout(() => {
    try {
      session.claudeProcess.kill('SIGKILL');
    } catch {}
  }, 5000);

  cleanupSession(topicId);
}

function cleanupSession(topicId: number): void {
  const session = sessions.get(topicId);
  if (!session) return;

  // Cleanup session config directory
  const mcpConfigDir = path.join(
    os.homedir(),
    '.claude-telegram-sessions',
    'sessions',
    session.sessionId
  );
  try {
    fs.rmSync(mcpConfigDir, { recursive: true, force: true });
  } catch {}

  sessions.delete(topicId);
  log(`Session ${session.sessionId} cleaned up`);
}

function listSessions(): Array<{
  topicId: number;
  displayName: string;
  workingDir: string;
  lastActivity: string;
}> {
  return [...sessions.values()].map((s) => ({
    topicId: s.topicId,
    displayName: s.displayName,
    workingDir: s.workingDir,
    lastActivity: timeSince(s.lastActivityAt),
  }));
}

function timeSince(date: Date): string {
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m ago`;
}

// ── Idle session cleanup ───────────────────────────────────────────────────────

function startIdleChecker(): void {
  if (config.idleTimeoutMinutes <= 0) return;

  idleCheckTimer = setInterval(() => {
    const now = Date.now();
    const timeout = config.idleTimeoutMinutes * 60 * 1000;

    for (const [topicId, session] of sessions) {
      if (now - session.lastActivityAt.getTime() > timeout) {
        log(
          `Session ${session.sessionId} idle for ${config.idleTimeoutMinutes}m, closing`
        );
        closeSession(topicId);

        // Notify in Telegram
        if (config.forumChatId) {
          sendMessage(
            bot,
            config.forumChatId,
            topicId || undefined,
            `⏰ Session closed due to inactivity (${config.idleTimeoutMinutes} min timeout).`
          ).catch(() => {});
        }
      }
    }
  }, 60000); // Check every minute
}

// ── Graceful shutdown ──────────────────────────────────────────────────────────

function shutdown(): void {
  log('Shutting down...');

  // Close all sessions
  for (const [topicId] of sessions) {
    closeSession(topicId);
  }

  // Stop bot polling
  bot?.stop();

  // Cleanup
  if (idleCheckTimer) clearInterval(idleCheckTimer);
  removeDaemonPid();

  // Force exit after grace period
  setTimeout(() => process.exit(0), 3000);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// ── Main ───────────────────────────────────────────────────────────────────────

export function startDaemon(): void {
  const loaded = loadConfig();
  if (!loaded) {
    console.error('No config found. Run: claude-tg setup');
    process.exit(1);
  }
  config = loaded;

  if (!config.botToken) {
    console.error('No bot token configured. Run: claude-tg setup');
    process.exit(1);
  }

  writeDaemonPid(process.pid);
  log(`Daemon started (PID ${process.pid})`);
  log(`Allowed users: ${config.allowedUserIds.join(', ')}`);
  log(`Forum group: ${config.forumChatId || 'auto-detect'}`);
  log(`Idle timeout: ${config.idleTimeoutMinutes} minutes`);

  // Set up bot callbacks
  const callbacks: BotCallbacks = {
    onNewSession: openSession,
    onMessage: sendToSession,
    onCloseSession: closeSession,
    onListSessions: listSessions,
    hasSession: (topicId: number) => sessions.has(topicId),
  };

  // Create and start bot
  bot = createBot(config, callbacks);

  log('Starting Telegram bot (long polling)...');
  bot.start({
    onStart: (botInfo) => {
      log(`Bot started: @${botInfo.username} (${botInfo.id})`);
    },
    allowed_updates: ['message', 'message_reaction'],
  });

  startIdleChecker();
}

// Auto-start if run directly
if (require.main === module) {
  startDaemon();
}
