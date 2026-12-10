const { spawn } = require("child_process");

console.log("ЁЯЪА Starting Combined Tracker Bots...");

// 1. Start Twitch & Steam Tracker (also starts the Express server on PORT)
require("./steam.js");

// 2. Start Discord Presence & Voice Tracker (Python / discord.py-self)
let pythonProcess = null;
let isShuttingDown = false;

function startDiscordBot() {
  if (isShuttingDown) return;

  pythonProcess = spawn("python3", ["-u", "discord_bot.py"], {
    stdio: "inherit",
    env: process.env
  });

  pythonProcess.on("exit", (code, signal) => {
    if (isShuttingDown) return;
    console.error(`тЪая╕П [Discord Python] Exited (code=${code}, signal=${signal}). Restarting in 5s...`);
    setTimeout(startDiscordBot, 5000);
  });
}

process.on("SIGTERM", () => {
  isShuttingDown = true;
  if (pythonProcess) pythonProcess.kill("SIGTERM");
  process.exit(0);
});

process.on("SIGINT", () => {
  isShuttingDown = true;
  if (pythonProcess) pythonProcess.kill("SIGINT");
  process.exit(0);
});

startDiscordBot();
