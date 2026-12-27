const { spawn } = require("child_process");
const qrcode = require("qrcode-terminal");
const { loadConfig } = require("./src/config");
const { createServer } = require("./src/app");
const { startTunnel, getProvider } = require("./src/tunnel");
const temp = require("./src/media/temp");

const config = loadConfig();
temp.wipeAll();
const { server, manager, cookies } = createServer(config);
const children = [];

function shutdown() {
  manager.stop();
  temp.wipeAll();
  for (const c of children) {
    try {
      c.kill();
    } catch {}
  }
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("uncaughtException", (e) => console.error("Error:", e.message));
server.on("error", (e) => {
  if (e.code === "EADDRINUSE") {
    console.error(`\n  Port ${config.port} is already in use, probably an older Watch Together still running.`);
    console.error(`  Stop it first:  lsof -ti :${config.port} | xargs kill\n  Then run npm start again.\n`);
  } else console.error("Server error:", e.message);
  shutdown();
});

async function main() {
  if (config.cookiesBrowser) console.log("\n  Fetching the latest YouTube login from your browser…");
  await cookies.ready;
  server.listen(config.port, "127.0.0.1", onListening);
}

function onListening() {
  console.log(`\n  Watch Together running on http://localhost:${config.port}`);
  console.log(`  Library folder: ${config.mediaDir}`);
  if (cookies.current()) console.log(`  YouTube: using browser login ${cookies.current()}`);
  else if (!config.cookiesBrowser) console.log("  YouTube: no browser login set (add YTDLP_COOKIES_BROWSER=chrome to .env if YouTube asks you to sign in)");
  console.log(config.generatedPassword ? `  Room password (random, set ROOM_PASSWORD in .env to fix it): ${config.password}` : "  Room password: from ROOM_PASSWORD");

  if (process.platform === "darwin") {
    const c = spawn("caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" });
    c.on("error", () => {});
    children.push(c);
  }

  if (config.noTunnel) return console.log("  Tunnel off (NO_TUNNEL=1)\n");
  const prov = getProvider(config.tunnel);
  console.log(`  Starting secure tunnel (${prov.name})…`);
  children.push(
    startTunnel(config.port, (url) => {
      if (!url) return console.log(`  Couldn't start ${prov.name}. ${prov.install}`);
      console.log(`\n  Open on both phones:  ${url}\n`);
      qrcode.generate(url, { small: true });
      console.log("  Press Ctrl+C to stop. Temp files are deleted on exit.\n");
    }, (msg) => console.log(`  ${msg}`), { provider: config.tunnel })
  );
}

main();
