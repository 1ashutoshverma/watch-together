const { spawn } = require("child_process");

function parseTunnelUrl(line) {
  const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.exec(String(line || ""));
  return m ? m[0] : null;
}

// Quick tunnels are flaky: creation can fail or hang, and the process can die later.
// Retry until a URL appears; if a tunnel dies after working, start a fresh one (new URL).
// onUrl(url) gets each new URL; onUrl(null) means cloudflared isn't installed.
// onStatus(msg) reports retries.
function startTunnel(port, onUrl, onStatus = () => {}, { maxAttempts = 6, startTimeoutMs = 30000 } = {}) {
  let current = null;
  let stopped = false;
  let attempt = 0;

  function launch() {
    if (stopped) return;
    attempt++;
    const p = spawn("cloudflared", ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`], { stdio: ["ignore", "pipe", "pipe"] });
    current = p;
    let found = false;
    let lastErr = "";
    let retried = false;

    const retry = (why) => {
      if (retried || stopped) return;
      retried = true;
      clearTimeout(timer);
      try {
        p.kill();
      } catch {}
      if (found) {
        onStatus(`Tunnel dropped (${why}). Starting a new one; the link will change.`);
        attempt = 0;
      } else if (attempt >= maxAttempts) {
        return onStatus(`Tunnel failed ${attempt} times (${why}). Check your internet/VPN, then restart.${lastErr ? " Last error: " + lastErr : ""}`);
      } else {
        onStatus(`Tunnel didn't start (${why}). Retrying (${attempt}/${maxAttempts})…`);
      }
      setTimeout(launch, Math.min(2000 * attempt, 10000));
    };

    const timer = setTimeout(() => !found && retry("timed out"), startTimeoutMs);
    const scan = (d) => {
      const s = d.toString();
      const err = /\bERR\b.*$/m.exec(s);
      if (err) lastErr = err[0].slice(0, 200);
      if (found) return;
      const url = parseTunnelUrl(s);
      if (url) {
        found = true;
        clearTimeout(timer);
        onUrl(url);
      }
    };
    p.stdout.on("data", scan);
    p.stderr.on("data", scan);
    p.on("error", () => {
      stopped = true;
      clearTimeout(timer);
      onUrl(null);
    });
    p.on("exit", (code) => retry(`cloudflared exited${code != null ? " with code " + code : ""}`));
  }

  launch();
  return {
    kill() {
      stopped = true;
      try {
        current && current.kill();
      } catch {}
    },
  };
}

module.exports = { parseTunnelUrl, startTunnel };
