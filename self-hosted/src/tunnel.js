const { spawn } = require("child_process");

const PROVIDERS = {
  cloudflare: {
    name: "cloudflared",
    install: "brew install cloudflared",
    urlRe: /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i,
    command: (port) => ["cloudflared", ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`]],
  },
  // localhost.run: plain ssh, no install or signup. Its free URL rotates now and then.
  lhr: {
    name: "ssh (localhost.run)",
    install: "ssh must be on your PATH",
    urlRe: /https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.lhr\.life/i,
    command: (port) => [
      "ssh",
      ["-o", "StrictHostKeyChecking=accept-new", "-o", "ServerAliveInterval=30", "-o", "ExitOnForwardFailure=yes", "-R", `80:127.0.0.1:${port}`, "nokey@localhost.run"],
    ],
  },
};

function getProvider(name) {
  return PROVIDERS[name] || PROVIDERS.cloudflare;
}

function parseTunnelUrl(line, provider = "cloudflare") {
  const m = getProvider(provider).urlRe.exec(String(line || ""));
  return m ? m[0] : null;
}

// Quick tunnels are flaky: creation can fail or hang, and the process can die later.
// Retry until a URL appears; if a tunnel dies after working, start a fresh one (new URL).
// onUrl(url) gets each new URL; onUrl(null) means the tunnel program isn't installed.
// onStatus(msg) reports retries. provider: "cloudflare" (default) or "lhr" (localhost.run).
function startTunnel(port, onUrl, onStatus = () => {}, { maxAttempts = 6, startTimeoutMs = 30000, provider = "cloudflare" } = {}) {
  const prov = getProvider(provider);
  let current = null;
  let stopped = false;
  let attempt = 0;

  function launch() {
    if (stopped) return;
    attempt++;
    const [cmd, args] = prov.command(port);
    // stdin stays open: ssh ends the localhost.run session if stdin closes.
    const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    current = p;
    let found = false;
    let lastUrl = null;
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
      const url = parseTunnelUrl(s, provider);
      // localhost.run can rotate to a new URL mid-session: report each new one.
      if (url && url !== lastUrl) {
        found = true;
        lastUrl = url;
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
    p.on("exit", (code) => retry(`${prov.name} exited${code != null ? " with code " + code : ""}`));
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

module.exports = { parseTunnelUrl, startTunnel, getProvider };
