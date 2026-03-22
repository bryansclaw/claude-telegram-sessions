/**
 * types.ts — Shared type definitions for claude-telegram-sessions.
 */

// ── Configuration ──────────────────────────────────────────────────────────────

export interface Config {
  /** Telegram bot token from BotFather */
  botToken: string;
  /** Allowed Telegram user IDs (sender gating) */
  allowedUserIds: number[];
  /** Forum supergroup chat ID (auto-detected or configured) */
  forumChatId?: number;
  /** Default working directory for new sessions */
  defaultWorkingDir?: string;
  /** Idle session timeout in minutes (0 = disabled) */
  idleTimeoutMinutes: number;
}

// ── Session ────────────────────────────────────────────────────────────────────

export interface Session {
  /** Unique session ID */
  sessionId: string;
  /** Telegram forum topic thread ID */
  topicId: number;
  /** Working directory for this Claude session */
  workingDir: string;
  /** The Claude Code child process */
  claudeProcess: import('child_process').ChildProcess;
  /** IPC pipe to the channel server (stdio[3]) */
  ipcStream: import('stream').Writable | null;
  /** When the session was created */
  createdAt: Date;
  /** Last message activity */
  lastActivityAt: Date;
  /** Display name for the topic */
  displayName: string;
}

// ── IPC Messages (daemon ↔ channel) ────────────────────────────────────────────

export interface IPCMessageBase {
  type: string;
}

/** Daemon → Channel: new message from Telegram */
export interface IPCTelegramMessage extends IPCMessageBase {
  type: 'telegram_message';
  text: string;
  senderName: string;
  topicId: number;
  sessionId: string;
}

/** Channel → Daemon: reply from Claude */
export interface IPCReplyMessage extends IPCMessageBase {
  type: 'reply';
  sessionId: string;
  topicId: number;
  text: string;
}

/** Channel → Daemon: channel is ready */
export interface IPCChannelReady extends IPCMessageBase {
  type: 'channel_ready';
  sessionId: string;
}

/** Daemon → Channel: close the session */
export interface IPCCloseMessage extends IPCMessageBase {
  type: 'close';
}

export type IPCMessage =
  | IPCTelegramMessage
  | IPCReplyMessage
  | IPCChannelReady
  | IPCCloseMessage;
