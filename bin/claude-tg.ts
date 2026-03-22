#!/usr/bin/env node
/**
 * claude-tg CLI — setup / start / stop / status
 */

import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import readline from 'readline';
import {
  loadConfig,
  saveConfig,
  configExists,
  getDefaultConfig,
  getDaemonPid,
  removeDaemonPid,
  getLogFile,
  getConfigFile,
  getConfigDir,
} from '../src/config';

const DAEMON_SCRIPT = path.join(__dirname, '..', 'dist', 'src', 'daemon.js');
const DAEMON_SCRIPT_TS = path.join(__dirname, '..', 'src', 'daemon.ts');

function getDaemonPath(): string {
  if (fs.existsSync(DAEMON_SCRIPT)) return DAEMON_SCRIPT;
  return DAEMON_SCRIPT_TS;
}

// ── Interactive prompts ────────────────────────────────────────────────────────

function ask(question: string): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

// ── Commands ───────────────────────────────────────────────────────────────────

async function runSetup(): Promise<void> {
  console.log('\n🤖 Claude Telegram Sessions — Setup\n');
  console.log('Follow these steps to configure your Telegram bot:\n');

  // Step 1: Bot token
  console.log('Step 1: Get a bot token from @BotFather');
  console.log('  1. Open Telegram and search for @BotFather');
  console.log('  2. Send /newbot and follow the prompts');
  console.log('  3. Copy the bot token\n');

  const existingConfig = loadConfig();
  const config = existingConfig || getDefaultConfig();

  const token = await ask(
    `Bot token${config.botToken ? ` [${config.botToken.slice(0, 10)}...]` : ''}: `
  );
  if (token) config.botToken = token;

  if (!config.botToken) {
    console.error('❌ Bot token is required.');
    process.exit(1);
  }

  // Step 2: Allowed users
  console.log('\nStep 2: Set allowed Telegram user IDs');
  console.log('  Your Telegram user ID gates who can interact with Claude.');
  console.log('  To find your ID: message @userinfobot on Telegram.\n');

  const currentUsers = config.allowedUserIds.length
    ? config.allowedUserIds.join(', ')
    : '';
  const usersInput = await ask(
    `Allowed user IDs (comma-separated)${currentUsers ? ` [${currentUsers}]` : ''}: `
  );
  if (usersInput) {
    config.allowedUserIds = usersInput
      .split(',')
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => !isNaN(n));
  }

  if (config.allowedUserIds.length === 0) {
    console.error('❌ At least one allowed user ID is required.');
    process.exit(1);
  }

  // Step 3: Forum group (optional)
  console.log('\nStep 3: Forum group ID (optional)');
  console.log(
    '  If you have a forum supergroup, enter its ID. Otherwise, it will'
  );
  console.log('  be auto-detected when you first message in the group.\n');

  const groupInput = await ask(
    `Forum group ID${config.forumChatId ? ` [${config.forumChatId}]` : ' (press Enter to skip)'}: `
  );
  if (groupInput) {
    config.forumChatId = parseInt(groupInput, 10);
  }

  // Step 4: Default working directory
  console.log('\nStep 4: Default working directory');
  console.log('  Used when starting sessions without specifying a path.\n');

  const defaultDir = config.defaultWorkingDir || process.cwd();
  const dirInput = await ask(`Default directory [${defaultDir}]: `);
  if (dirInput) config.defaultWorkingDir = dirInput;
  else config.defaultWorkingDir = defaultDir;

  // Step 5: Idle timeout
  const timeoutInput = await ask(
    `\nIdle timeout in minutes [${config.idleTimeoutMinutes}]: `
  );
  if (timeoutInput) {
    config.idleTimeoutMinutes = parseInt(timeoutInput, 10) || 30;
  }

  // Save
  saveConfig(config);
  console.log(`\n✅ Config saved to ${getConfigFile()}`);

  console.log('\nNext steps:');
  console.log('  1. Create a forum group in Telegram (or use an existing one)');
  console.log('  2. Enable "Topics" in the group settings');
  console.log('  3. Add your bot as an admin (with "Manage Topics" permission)');
  console.log('  4. Run: claude-tg start');
  console.log('  5. In the group: /new ~/repos/myproject\n');
}

async function startDaemon(): Promise<void> {
  if (!configExists()) {
    console.log('No config found. Running setup first...\n');
    await runSetup();
  }

  const existingPid = getDaemonPid();
  if (existingPid) {
    console.log(`Daemon already running (PID ${existingPid})`);
    console.log('Use "claude-tg stop" first, or "claude-tg status" for info.');
    return;
  }

  const foreground = process.argv.includes('--foreground') || process.argv.includes('-f');

  if (foreground) {
    // Run in foreground
    console.log('Starting daemon in foreground (Ctrl+C to stop)...\n');
    const daemonPath = getDaemonPath();
    const isTs = daemonPath.endsWith('.ts');

    if (isTs) {
      // Use tsx for TypeScript
      const { startDaemon: start } = await import('../src/daemon');
      start();
    } else {
      require(daemonPath);
    }
    return;
  }

  // Run in background
  const logFile = getLogFile();
  const logFd = fs.openSync(logFile, 'a');

  const daemonPath = getDaemonPath();
  const isTs = daemonPath.endsWith('.ts');

  const child = spawn(isTs ? 'npx' : 'node', isTs ? ['tsx', daemonPath] : [daemonPath], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env },
  });

  child.unref();
  fs.closeSync(logFd);

  console.log(`✅ Daemon started (PID ${child.pid})`);
  console.log(`   Logs: ${logFile}`);
  console.log(`   Config: ${getConfigFile()}`);
  console.log('\n   Stop with: claude-tg stop');
}

function stopDaemon(): void {
  const pid = getDaemonPid();
  if (!pid) {
    console.log('Daemon is not running.');
    return;
  }

  try {
    process.kill(pid, 'SIGTERM');
    console.log(`✅ Sent SIGTERM to daemon (PID ${pid})`);
    removeDaemonPid();
  } catch (err: any) {
    if (err.code === 'ESRCH') {
      console.log('Daemon process not found (stale PID file). Cleaning up.');
      removeDaemonPid();
    } else {
      console.error(`Failed to stop daemon: ${err.message}`);
    }
  }
}

function showStatus(): void {
  if (!configExists()) {
    console.log('❌ Not configured. Run: claude-tg setup');
    return;
  }

  const config = loadConfig();
  const pid = getDaemonPid();

  console.log('\n📊 Claude Telegram Sessions — Status\n');
  console.log(`  Config:       ${getConfigFile()}`);
  console.log(
    `  Bot token:    ${config?.botToken ? config.botToken.slice(0, 10) + '...' : '(not set)'}`
  );
  console.log(
    `  Allowed users: ${config?.allowedUserIds?.join(', ') || '(none)'}`
  );
  console.log(
    `  Forum group:  ${config?.forumChatId || '(auto-detect)'}`
  );
  console.log(
    `  Default dir:  ${config?.defaultWorkingDir || '(current dir)'}`
  );
  console.log(
    `  Idle timeout: ${config?.idleTimeoutMinutes || 0} minutes`
  );
  console.log(`  Daemon:       ${pid ? `Running (PID ${pid})` : 'Stopped'}`);
  console.log(`  Logs:         ${getLogFile()}`);
  console.log();
}

function showLogs(): void {
  const logFile = getLogFile();
  if (!fs.existsSync(logFile)) {
    console.log('No log file found. Start the daemon first.');
    return;
  }

  const content = fs.readFileSync(logFile, 'utf-8');
  const lines = content.split('\n');
  const tail = lines.slice(-50).join('\n');
  console.log(tail);
}

function showHelp(): void {
  console.log(`
claude-tg — Claude Code ↔ Telegram integration (forum topics = sessions)

Usage:
  claude-tg <command> [options]

Commands:
  setup       Configure bot token, allowed users, and forum group
  start       Start the daemon (background by default)
  start -f    Start in foreground mode
  stop        Stop the daemon
  status      Show configuration and daemon status
  logs        Tail daemon logs (last 50 lines)
  help        Show this help

Quick start:
  1. Message @BotFather on Telegram → /newbot → get token
  2. claude-tg setup          # Paste token, enter your user ID
  3. Create forum group in Telegram, add bot as admin
  4. claude-tg start          # Start the daemon
  5. In the forum group: /new ~/repos/myproject

Learn more: https://github.com/anthropics/claude-telegram-sessions
`);
}

// ── Main ───────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const command = process.argv[2] || 'help';

  switch (command) {
    case 'setup':
      await runSetup();
      break;
    case 'start':
      await startDaemon();
      break;
    case 'stop':
      stopDaemon();
      break;
    case 'status':
      showStatus();
      break;
    case 'logs':
      showLogs();
      break;
    case 'help':
    case '--help':
    case '-h':
    default:
      showHelp();
  }
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
