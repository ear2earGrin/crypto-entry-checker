#!/usr/bin/env node
/**
 * Installs (or removes) the macOS launchd agent that runs the day-trading lab
 * every hour: it records each finished UTC day, updates today's trades, and
 * publishes the results for the DAY TRADE tab.
 *
 *   node scripts/daytrade-install.mjs              # install + start
 *   node scripts/daytrade-install.mjs --uninstall  # stop + remove
 */

import { writeFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const LABEL = "com.cryptoentry.daytrade";
const PLIST = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const LOG_DIR = join(ROOT, "data", "daytrade");

if (process.platform !== "darwin") {
  console.error("This installer targets macOS launchd. On Linux, add a crontab entry:\n" +
    `  15 * * * * cd ${ROOT} && ${process.execPath} scripts/daytrade.mjs >> data/daytrade/cron.log 2>&1`);
  process.exit(1);
}

const uninstall = process.argv.includes("--uninstall");
try { execFileSync("launchctl", ["unload", PLIST], { stdio: "ignore" }); } catch { /* not loaded */ }

if (uninstall) {
  if (existsSync(PLIST)) rmSync(PLIST);
  console.log(`Removed ${LABEL}. The day-trading lab no longer runs automatically.`);
  process.exit(0);
}

mkdirSync(LOG_DIR, { recursive: true });
mkdirSync(dirname(PLIST), { recursive: true });

const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${process.execPath}</string>
    <string>${join(ROOT, "scripts", "daytrade.mjs")}</string>
  </array>
  <key>WorkingDirectory</key><string>${ROOT}</string>
  <key>StartInterval</key><integer>3600</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>${join(LOG_DIR, "launchd.log")}</string>
  <key>StandardErrorPath</key><string>${join(LOG_DIR, "launchd.log")}</string>
</dict>
</plist>
`;

writeFileSync(PLIST, plist);
execFileSync("launchctl", ["load", "-w", PLIST]);

console.log([
  `Installed ${LABEL} — the day-trading lab now runs every hour, and once right now.`,
  `The first run downloads 6 months of 5-minute candles for the backtest (about a minute).`,
  ``,
  `Where to look:`,
  `  http://localhost:5173/#/daytrade  the DAY TRADE tab`,
  `  data/daytrade/status.md           standings, today's trades, backtest`,
  `  data/daytrade/journal.md          every finished day: each trade and why it was taken`,
  `  data/daytrade/launchd.log         raw run output (for debugging)`,
  ``,
  `Every morning (after 06:00 UTC) a summary of the previous day goes to Notification Center`,
  `and to your phone if data/paper/ntfy.txt holds your ntfy topic.`,
  ``,
  `To stop it:  npm run daytrade:uninstall`,
].join("\n"));
