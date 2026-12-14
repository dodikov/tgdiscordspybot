const { spawn } = require("child_process");

const tracker = require('./steam');
const { log } = require('./monitoring');

// 2. Start Discord Presence & Voice Tracker (Python / discord.py-self)
let pythonProcess = null;
let isShuttingDown = false;
let pythonStatus = 'disabled';

function startDiscordBot() {
  if (isShuttingDown) return;

  pythonProcess = spawn("python3", ["-u", "discord_bot.py"], {
    stdio: "inherit",
    env: process.env
  });

  pythonProcess.once('spawn', () => { pythonStatus = 'running'; });
  pythonProcess.once('error', err => log('python-error', { code: err.code }));
  pythonProcess.once("close", (code, signal) => {
    pythonProcess = null;
    pythonStatus = 'error';
    if (isShuttingDown) return;
    log('python-exit', { code, signal });
    setTimeout(startDiscordBot, 5000);
  });
}

async function stop(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  log('shutdown', { signal });
  setTimeout(() => process.exit(1), 24000).unref();
  pythonProcess?.kill(signal);
  try {
    await tracker.stop();
    process.exit(0);
  } catch (error) {
    log('shutdown-failed', { error: error.name });
    process.exit(1);
  }
}

process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));

if (process.env.TELEGRAM_BOT_TOKEN?.trim() === process.env.TELEGRAM_TOKEN.trim()) {
  pythonStatus = 'error';
  log('configuration-error', { reason: 'Duplicate Telegram polling token, second poller disabled' });
} else if (process.env.DISCORD_USER_TOKEN && process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) {
  startDiscordBot();
}
tracker.start(() => pythonStatus).catch(error => {
  log('startup-failed', { error: error.name });
  process.exit(1);
});
