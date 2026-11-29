// Picks which browser login yt-dlp should use.
//
// Chrome note: when given a profile, yt-dlp reads the most recently changed file named "Cookies"
// anywhere inside it. Chrome's built-in assistant keeps its own small "Cookies" file in the profile
// that changes constantly, so yt-dlp would read that one and the YouTube login would never be sent.
// We therefore copy the profile's real Cookies file (still encrypted; only this Mac's keychain can
// read it) into a private temp folder and point yt-dlp at that folder.
//
// With YTDLP_COOKIES_BROWSER=chrome (no profile), every Chrome profile is tried at startup
// (Default first) and the first one YouTube accepts is kept.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const { TEMP_ROOT } = require("./media/temp");

const TEST_VIDEO = "https://www.youtube.com/watch?v=jNQXAC9IVRw"; // "Me at the zoo", always available
const CHROME_ROOT = path.join(os.homedir(), "Library/Application Support/Google/Chrome");
const REFRESH_MS = 60 * 1000;

function profileInfo(root = CHROME_ROOT) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(root, "Local State"), "utf8"));
    return (state.profile && state.profile.info_cache) || {};
  } catch {
    return {};
  }
}

function chromeProfiles(root = CHROME_ROOT) {
  return Object.keys(profileInfo(root)).sort((a, b) => (a === "Default" ? -1 : b === "Default" ? 1 : a.localeCompare(b, undefined, { numeric: true })));
}

// "chrome:92" -> "chrome:Profile 4" when Chrome shows that profile as "92" or "Ashutosh (92)".
// Order: the folder name itself, an exact display name, then a whole-word match in the display name
// ("92" matches "Ashutosh (92)" but never "192"). Only a single match is used; ambiguity resolves to nothing.
function resolveSpec(spec, info = profileInfo()) {
  const m = /^chrome:(.+)$/.exec(spec || "");
  if (!m || info[m[1]]) return spec;
  const want = m[1].trim().toLowerCase();
  const dirs = Object.keys(info);
  const nameOf = (k) => (info[k].name || "").trim().toLowerCase();
  let hits = dirs.filter((k) => nameOf(k) === want);
  if (hits.length !== 1) hits = dirs.filter((k) => nameOf(k).split(/[^a-z0-9]+/).includes(want));
  return hits.length === 1 ? `chrome:${hits[0]}` : spec;
}

function realCookieFile(root, profileDir) {
  for (const p of [path.join(root, profileDir, "Network", "Cookies"), path.join(root, profileDir, "Cookies")]) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function createCookieChoice(setting = "", { profiles, verify = false, run = execFile, log = () => {}, info, chromeRoot = CHROME_ROOT, copyRoot = path.join(TEMP_ROOT, "cookies") } = {}) {
  const profileList = profiles || (() => chromeProfiles(chromeRoot));
  const infoMap = info || profileInfo(chromeRoot);
  const copiedAt = new Map(); // profile dir -> time of last copy

  // Turns "chrome:<profile>" into a spec pointing at a private copy of that profile's real cookies.
  function effective(spec) {
    const m = /^chrome:(.+)$/.exec(spec || "");
    if (!m || m[1].includes("/")) return spec;
    const src = realCookieFile(chromeRoot, m[1]);
    if (!src) return spec;
    const dir = path.join(copyRoot, m[1].replace(/[^A-Za-z0-9_-]/g, "_"));
    const now = Date.now();
    if (!copiedAt.has(m[1]) || now - copiedAt.get(m[1]) > REFRESH_MS || !fs.existsSync(path.join(dir, "Cookies"))) {
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.chmodSync(dir, 0o700);
        fs.copyFileSync(src, path.join(dir, "Cookies"));
        fs.chmodSync(path.join(dir, "Cookies"), 0o600);
        copiedAt.set(m[1], now);
      } catch {
        return spec;
      }
    }
    return `chrome:${dir}`;
  }

  let lastError = "";
  function tryProfile(spec) {
    return new Promise((resolve) => {
      run("yt-dlp", ["--cookies-from-browser", effective(spec), "--skip-download", "--no-warnings", "--print", "id", "--", TEST_VIDEO], { timeout: 45000 }, (err, stdout, stderr) => {
        lastError = err ? String(stderr || err.message || "").trim().split("\n").pop().slice(0, 300) : "";
        resolve(!err && String(stdout).trim().length > 0);
      });
    });
  }

  let chosen = setting && setting !== "chrome" ? resolveSpec(setting, infoMap) : "";
  let ready = Promise.resolve(chosen);

  // A fixed profile (e.g. chrome:92) that yt-dlp can't read would break every search and download,
  // so test it once at startup and fall back to no login if it fails.
  if (chosen && verify) {
    const spec = chosen;
    ready = tryProfile(spec).then((ok) => {
      if (ok) {
        log(`YouTube: using the login from ${spec}`);
        return chosen;
      }
      log(`YouTube: couldn't use "${spec}" (${lastError || "no reason given"}). Continuing without a login. Open that Chrome profile, sign in to YouTube, and restart.`);
      chosen = "";
      return "";
    });
  }

  if (setting === "chrome") {
    ready = (async () => {
      for (const p of profileList()) {
        const spec = `chrome:${p}`;
        if (await tryProfile(spec)) {
          chosen = spec;
          log(`YouTube: using the login from Chrome profile "${(infoMap[p] && infoMap[p].name) || p}"`);
          return chosen;
        }
      }
      log("YouTube: no Chrome profile worked. Sign in to YouTube in Chrome, then restart.");
      return "";
    })();
  }

  return {
    ready,
    // Args to add to yt-dlp; empty until a working login is known.
    args: () => (chosen ? ["--cookies-from-browser", effective(chosen)] : []),
    current: () => chosen,
  };
}

module.exports = { createCookieChoice, chromeProfiles, resolveSpec };
