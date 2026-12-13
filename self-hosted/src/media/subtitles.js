// Subtitles: built-in text tracks of library files, .srt/.vtt files next to them, and the captions
// yt-dlp reports for links. Each becomes a WebVTT file made on first request, so unused tracks cost nothing.
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");

const SIDE_EXT = new Set([".srt", ".vtt", ".ass", ".ssa"]);
// Picture-based formats (PGS, VobSub, DVB) can't become WebVTT text; skip them.
const TEXT_CODECS = new Set(["subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"]);
const MAX_TRACKS = 16;

let displayNames = null;
try {
  displayNames = new Intl.DisplayNames(["en"], { type: "language" });
} catch {}

function langName(code) {
  if (!code || code === "und") return "";
  const base = String(code).replace(/-orig$/, "");
  try {
    const n = displayNames && displayNames.of(base);
    if (n && n !== base) return n;
  } catch {}
  return base;
}

function uniqueLabels(tracks) {
  const seen = new Map();
  for (const t of tracks) {
    const n = (seen.get(t.label) || 0) + 1;
    seen.set(t.label, n);
    if (n > 1) t.label = `${t.label} (${n})`;
  }
  return tracks;
}

// Text subtitle streams inside the file (from ffprobe's stream list).
function embeddedTracks(abs, streams) {
  return (streams || [])
    .filter((s) => s.codec_type === "subtitle" && TEXT_CODECS.has(String(s.codec_name).toLowerCase()))
    .map((s) => {
      const tags = s.tags || {};
      const lang = tags.language && tags.language !== "und" ? tags.language : "";
      const name = langName(lang);
      const title = tags.title && tags.title !== name ? tags.title : "";
      const forced = s.disposition && s.disposition.forced ? "Forced" : "";
      const label = [name, title, forced].filter(Boolean).join(" · ") || `Track ${s.index}`;
      return { type: "stream", file: abs, stream: s.index, lang, label, isDefault: !!(s.disposition && s.disposition.default) };
    });
}

// movie.srt, movie.en.srt, movie.English.forced.srt … next to movie.mkv.
function sidecarTracks(abs) {
  const dir = path.dirname(abs);
  const base = path.basename(abs, path.extname(abs));
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => SIDE_EXT.has(path.extname(n).toLowerCase()) && (n.startsWith(base + ".") || n === base + path.extname(n)))
    .sort()
    .map((n) => {
      const mid = n.slice(base.length, -path.extname(n).length).replace(/^\./, "");
      const parts = mid.split(".").filter(Boolean);
      const lang = parts.find((p) => /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(p)) || "";
      const label = parts.map((p) => (p === lang ? langName(p) : p)).join(" · ") || "Subtitles";
      return { type: "sidecar", file: path.join(dir, n), lang, label };
    });
}

function localTracks(abs, streams) {
  return uniqueLabels([...sidecarTracks(abs), ...embeddedTracks(abs, streams)].slice(0, MAX_TRACKS));
}

// Captions yt-dlp found for a link. Uploaded subtitles first; auto-generated only in the video's own
// language and English, since sites list a machine translation for every language.
function linkTracks(info) {
  const out = [];
  const pick = (formats) => (formats || []).find((f) => f.ext === "vtt" && f.url) || null;
  for (const [lang, formats] of Object.entries(info.subtitles || {})) {
    if (lang === "live_chat") continue;
    const f = pick(formats);
    if (f) out.push({ type: "url", url: f.url, headers: f.http_headers || info.http_headers || {}, lang, label: f.name || langName(lang) || lang });
  }
  const auto = info.automatic_captions || {};
  const orig = Object.keys(auto).find((k) => k.endsWith("-orig")) || info.language;
  for (const lang of [orig, "en"]) {
    if (!lang || !auto[lang] || out.some((t) => t.lang === lang.replace(/-orig$/, ""))) continue;
    const f = pick(auto[lang]);
    if (f) out.push({ type: "url", url: f.url, headers: f.http_headers || info.http_headers || {}, lang: lang.replace(/-orig$/, ""), label: `${langName(lang) || lang} (auto)` });
  }
  return uniqueLabels(out.slice(0, MAX_TRACKS));
}

// What the browser gets: no file paths or source URLs.
function publicList(id, tracks) {
  return tracks.map((t, i) => ({ src: `/media/${id}/sub${i}.vtt`, lang: (t.lang || "").replace(/-orig$/, ""), label: t.label, ...(t.isDefault ? { isDefault: true } : {}) }));
}

function ffmpegToVtt(args, out) {
  return new Promise((resolve, reject) => {
    execFile("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args, "-f", "webvtt", out], { timeout: 180000 }, (err, _o, stderr) =>
      err ? reject(Object.assign(err, { stderr })) : resolve(out),
    );
  });
}

async function makeVtt(track, out, fetchImpl = globalThis.fetch) {
  if (track.type === "stream") return ffmpegToVtt(["-i", track.file, "-map", `0:${track.stream}`], out);
  if (track.type === "sidecar") {
    if (path.extname(track.file).toLowerCase() === ".vtt") {
      fs.copyFileSync(track.file, out);
      return out;
    }
    return ffmpegToVtt(["-i", track.file], out);
  }
  if (track.type === "url") {
    const r = await fetchImpl(track.url, { headers: track.headers || {} });
    if (!r.ok) throw new Error(`subtitle fetch ${r.status}`);
    fs.writeFileSync(out, Buffer.from(await r.arrayBuffer()));
    return out;
  }
  throw new Error("unknown subtitle track");
}

module.exports = { localTracks, linkTracks, publicList, makeVtt, sidecarTracks, embeddedTracks, TEXT_CODECS };
