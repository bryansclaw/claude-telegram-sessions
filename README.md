# claude-telegram-sessions

Telegram channel integration for [Claude Code](https://code.claude.com) — use Telegram forum topics as multi-session management.

Each forum topic = one Claude Code session. Route different projects to different topics, all from a single Telegram group.

```
📌 General
  └─ /new ~/repos/api

🔵 api (~/repos/api)
  └─ You: "what tests are failing?"
  └─ Bot: "Let me check... Found 3 failing tests in..."

🔵 frontend (~/repos/frontend)
  └─ You: "add dark mode toggle"
  └─ Bot: "I'll add a dark mode toggle to..."
```

## Architecture

No central relay, no webhooks, no public URL. Everything runs locally on your dev machine.

```
Telegram Bot API (long polling)
    ↕
Local Daemon (single process)
    ├── Telegram bot (grammy)
    ├── Session manager
    │   ├── Session 1 → Claude Code (~/repos/frontend)
    │   ├── Session 2 → Claude Code (~/repos/api)
    │   └── Session 3 → Claude Code (~/repos/infra)
    └── MCP channel server (one per session, stdio to Claude)
```

## Quick Start

### 1. Create a Telegram Bot

1. Open Telegram and search for **@BotFather**
2. Send `/newbot`
3. Follow the prompts to name your bot
4. Copy the **bot token** (looks like `123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11`)

### 2. Install & Configure

```bash
npm install -g claude-telegram-sessions
claude-tg setup
```

The setup wizard will ask for:
- **Bot token** — from step 1
- **Your Telegram user ID** — message [@userinfobot](https://t.me/userinfobot) to find it
- **Forum group ID** (optional) — auto-detected on first message
- **Default working directory** — fallback for sessions without a path

### 3. Create a Forum Group

1. Create a new group in Telegram
2. Go to group settings → **Edit** → enable **Topics**
3. Add your bot to the group
4. Make the bot an **admin** with "Manage Topics" permission

### 4. Start the Daemon

```bash
# Background (default)
claude-tg start

# Foreground (for debugging)
claude-tg start -f
```

### 5. Start Coding!

In your forum group:
```
/new ~/repos/my-api
```

The bot creates a topic and starts a Claude Code session. Every message in that topic goes to Claude.

## Commands

| Command | Description |
|---------|-------------|
| `/new <path>` | Start a new session in a directory |
| `/list` | Show all active sessions |
| `/close` | Close the session in this topic |
| `/status` | Show bot status and uptime |
| `/help` | Show available commands |

## CLI

```bash
claude-tg setup     # Interactive configuration
claude-tg start     # Start daemon (background)
claude-tg start -f  # Start in foreground
claude-tg stop      # Stop daemon
claude-tg status    # Show config & daemon status
claude-tg logs      # Tail daemon logs
```

## DM Mode

Also works in direct messages (no forum group needed):

```
DM with bot:
  You: "help me debug this"
  Bot: [uses default working directory session]
```

In DMs, you get a single session using the configured default working directory.

## Configuration

Config is stored at `~/.claude-telegram-sessions/config.json`:

```json
{
  "botToken": "123456:ABC-DEF...",
  "allowedUserIds": [123456789],
  "forumChatId": -1001234567890,
  "defaultWorkingDir": "~/repos",
  "idleTimeoutMinutes": 30
}
```

| Field | Description | Default |
|-------|-------------|---------|
| `botToken` | Telegram bot token from BotFather | Required |
| `allowedUserIds` | Array of Telegram user IDs allowed to interact | Required |
| `forumChatId` | Forum supergroup chat ID | Auto-detected |
| `defaultWorkingDir` | Default directory for new sessions | Current dir |
| `idleTimeoutMinutes` | Auto-close idle sessions (0 = disabled) | 30 |

## Security

- **Sender gating**: Only messages from `allowedUserIds` are processed. All others are silently dropped.
- **Local only**: No webhooks, no public endpoints. The bot uses long polling.
- **Process isolation**: Each Claude session runs as a separate process with its own working directory.

## How It Works

1. **Telegram bot** (grammy) polls for messages via long polling
2. Messages are routed by `message_thread_id` (topic ID) to the right session
3. Each session spawns a **Claude Code** process with an **MCP channel server**
4. The channel server declares `claude/channel` capability and a `reply` tool
5. Claude's responses are sent back to the Telegram topic

The MCP channel follows the [Claude Code channels reference](https://code.claude.com/docs/en/channels-reference).

## Running as a Service

### systemd (Linux)

Create `/etc/systemd/system/claude-tg.service`:

```ini
[Unit]
Description=Claude Telegram Sessions
After=network.target

[Service]
Type=simple
User=YOUR_USERNAME
ExecStart=/usr/local/bin/claude-tg start -f
Restart=on-failure
RestartSec=10
Environment=HOME=/home/YOUR_USERNAME
WorkingDirectory=/home/YOUR_USERNAME

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable claude-tg
sudo systemctl start claude-tg
```

### launchd (macOS)

Create `~/Library/LaunchAgents/com.claude.telegram-sessions.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.claude.telegram-sessions</string>
    <key>ProgramArguments</key>
    <array>
        <string>/usr/local/bin/claude-tg</string>
        <string>start</string>
        <string>-f</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/tmp/claude-tg.log</string>
    <key>StandardErrorPath</key>
    <string>/tmp/claude-tg.log</string>
</dict>
</plist>
```

```bash
launchctl load ~/Library/LaunchAgents/com.claude.telegram-sessions.plist
```

## Development

```bash
git clone https://github.com/anthropics/claude-telegram-sessions.git
cd claude-telegram-sessions
npm install
npm run build

# Run in development mode
npx tsx src/daemon.ts
```

## Requirements

- Node.js >= 18
- Claude Code >= v2.1.80 (with channels support)
- A Telegram bot token (free from @BotFather)

## License

MIT
