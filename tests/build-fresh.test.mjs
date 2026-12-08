// min/, index.html and sw.js must match the sources (run `node tools/build.mjs` after editing a site file).
import { spawnSync } from "node:child_process";
const r = spawnSync(process.execPath, ["tools/build.mjs", "--check"], { encoding: "utf8" });
process.stdout.write(r.stdout); process.stderr.write(r.stderr);
console.log(r.status === 0 ? "✓ build is fresh" : "✗ build is stale");
process.exit(r.status);
