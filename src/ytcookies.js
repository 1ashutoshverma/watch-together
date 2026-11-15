// Picks which browser login yt-dlp should use. With YTDLP_COOKIES_BROWSER=chrome (no profile),
// it tries each Chrome profile (Default first) at startup and keeps the first one YouTube accepts.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");

const TEST_VIDEO = "https://www.youtube.com/watch?v=jNQXAC9IVRw"; // "Me at the zoo", always available

const CHROME_ROOT = path.join(os.homedir(), "Library/Application Support/Google/Chrome");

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

// "chrome:92" -> "chrome:Default" when 92 is the profile's display name in Chrome.
function resolveSpec(spec, info = profileInfo()) {
  const m = /^chrome:(.+)$/.exec(spec || "");
  if (!m || info[m[1]]) return spec;
  const dir = Object.keys(info).find((k) => (info[k].name || "").trim().toLowerCase() === m[1].trim().toLowerCase());
  return dir ? `chrome:${dir}` : spec;
}

function tryProfile(spec, run) {
  return new Promise((resolve) => {
    run("yt-dlp", ["--cookies-from-browser", spec, "--skip-download", "--no-warnings", "--print", "id", "--", TEST_VIDEO], { timeout: 45000 }, (err, stdout) => {
      resolve(!err && String(stdout).trim().length > 0);
    });
  });
}

function createCookieChoice(setting = "", { profiles = chromeProfiles, run = execFile, log = () => {}, info } = {}) {
  let chosen = setting && setting !== "chrome" ? resolveSpec(setting, info) : "";
  let ready = Promise.resolve(chosen);

  if (setting === "chrome") {
    ready = (async () => {
      for (const p of profiles()) {
        const spec = `chrome:${p}`;
        if (await tryProfile(spec, run)) {
          chosen = spec;
          log(`YouTube: using the login from Chrome profile "${p}"`);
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
    args: () => (chosen ? ["--cookies-from-browser", chosen] : []),
    current: () => chosen,
  };
}

module.exports = { createCookieChoice, chromeProfiles, resolveSpec };
