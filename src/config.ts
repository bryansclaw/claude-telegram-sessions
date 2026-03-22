/**
 * config.ts — Configuration management.
 *
 * Stores config in ~/.claude-telegram-sessions/config.json.
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import type { Config } from './types';

// ── Paths ──────────────────────────────────────────────────────────────────────

const CONFIG_DIR = path.join(os.homedir(), '.claude-telegram-sessions');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const PID_FILE = path.join(CONFIG_DIR, 'daemon.pid');
const LOG_FILE = path.join(CONFIG_DIR, 'daemon.log');

export function getConfigDir(): string {
  return CONFIG_DIR;
}
export function getConfigFile(): string {
  return CONFIG_FILE;
}
export function getPidFile(): string {
  return PID_FILE;
}
export function getLogFile(): string {
  return LOG_FILE;
}

// ── Config operations ──────────────────────────────────────────────────────────

function ensureConfigDir(): void {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
  }
}

export function loadConfig(): Config | null {
  try {
    const raw = fs.readFileSync(CONFIG_FILE, 'utf-8');
    return JSON.parse(raw) as Config;
  } catch {
    return null;
  }
}

export function saveConfig(config: Config): void {
  ensureConfigDir();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

export function configExists(): boolean {
  return fs.existsSync(CONFIG_FILE);
}

// ── PID management ─────────────────────────────────────────────────────────────

export function getDaemonPid(): number | null {
  try {
    const pid = parseInt(fs.readFileSync(PID_FILE, 'utf-8').trim(), 10);
    // Check if process is alive
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

export function writeDaemonPid(pid: number): void {
  ensureConfigDir();
  fs.writeFileSync(PID_FILE, String(pid));
}

export function removeDaemonPid(): void {
  try {
    fs.unlinkSync(PID_FILE);
  } catch {}
}

// ── Defaults ───────────────────────────────────────────────────────────────────

export function getDefaultConfig(): Config {
  return {
    botToken: '',
    allowedUserIds: [],
    idleTimeoutMinutes: 30,
    defaultWorkingDir: process.cwd(),
  };
}
