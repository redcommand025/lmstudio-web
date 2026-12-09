#!/usr/bin/env node
// Stand-in for powershell.exe in the keep-awake e2e (LMW_KEEPAWAKE_EXE): logs that it was started, says the hold worked,
// and stays alive until it is killed (or FAKE_PS_LOG-less when run by hand).
import fs from "node:fs";
const log = process.env.FAKE_PS_LOG;
if (log) fs.appendFileSync(log, `start ${process.pid} ${process.argv.slice(2).join(" ").slice(0, 120)}\n`);
process.on("SIGTERM", () => { if (log) fs.appendFileSync(log, `stop ${process.pid}\n`); process.exit(0); });
console.log("LMW-KEEPAWAKE ok");
setInterval(() => {}, 1 << 30);
