// npm run profiles  -> lists Chrome profiles and shows which one YTDLP_COOKIES_BROWSER resolves to.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { resolveSpec } = require("../src/ytcookies");

try {
  process.loadEnvFile(path.join(__dirname, "..", ".env"));
} catch {}

const root = path.join(os.homedir(), "Library/Application Support/Google/Chrome");
let info;
try {
  info = (JSON.parse(fs.readFileSync(path.join(root, "Local State"), "utf8")).profile || {}).info_cache || {};
} catch (e) {
  console.log(`\n  Can't read Chrome's profile list (${e.code || e.message}).`);
  if (e.code === "EPERM") console.log("  macOS is blocking this terminal. System Settings > Privacy & Security > Full Disk Access > turn on Visual Studio Code, then quit and reopen it.\n");
  process.exit(1);
}

const setting = process.env.YTDLP_COOKIES_BROWSER || "";
const resolved = resolveSpec(setting, info);
const dirs = Object.keys(info).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

console.log("\n  Chrome profiles (folder | display name):");
for (const k of dirs) {
  const hasCookies = ["Network/Cookies", "Cookies"].some((f) => fs.existsSync(path.join(root, k, f)));
  const mark = resolved === `chrome:${k}` ? "  <== YTDLP_COOKIES_BROWSER" : "";
  console.log(`    ${k.padEnd(12)} | ${(info[k].name || "").padEnd(24)} ${hasCookies ? "" : "(no cookie file)"}${mark}`);
}
console.log(`\n  YTDLP_COOKIES_BROWSER=${setting || "(not set)"}  ->  ${resolved || "(none)"}`);
if (setting && resolved === setting && !info[setting.replace(/^chrome:/, "")]) console.log("  No single profile matches that. Set it to one of the folder names above, e.g. chrome:Profile 4\n");
else console.log("");
