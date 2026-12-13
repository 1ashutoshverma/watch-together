const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { localTracks, linkTracks, publicList, makeVtt } = require("../src/media/subtitles");

const SRT = "1\n00:00:00,500 --> 00:00:01,500\nHello there\n";

function hasFfmpeg() {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

test("linkTracks keeps uploaded subtitles and only original/English auto captions", () => {
  const info = {
    subtitles: { hi: [{ ext: "json3", url: "x" }, { ext: "vtt", url: "https://s/hi.vtt", name: "Hindi" }], live_chat: [{ ext: "vtt", url: "y" }] },
    automatic_captions: {
      "en-orig": [{ ext: "vtt", url: "https://s/en-orig.vtt" }],
      en: [{ ext: "vtt", url: "https://s/en.vtt" }],
      fr: [{ ext: "vtt", url: "https://s/fr.vtt" }],
    },
  };
  const t = linkTracks(info);
  assert.deepStrictEqual(
    t.map((x) => [x.lang, x.url]),
    [
      ["hi", "https://s/hi.vtt"],
      ["en", "https://s/en-orig.vtt"],
    ],
  );
  assert.match(t[1].label, /auto/);
  const pub = publicList("abc", t);
  assert.strictEqual(pub[0].src, "/media/abc/sub0.vtt");
  assert.ok(!("url" in pub[0]));
});

test("local file: embedded text subtitles and sidecar files become WebVTT", { skip: !hasFfmpeg() }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wt-subs-"));
  try {
    const srt = path.join(dir, "in.srt");
    fs.writeFileSync(srt, SRT);
    const movie = path.join(dir, "Movie.mkv");
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=black:s=64x64:d=2", "-i", srt, "-map", "0", "-map", "1", "-c:v", "libx264", "-c:s", "srt", "-metadata:s:s:0", "language=spa", movie]);
    fs.writeFileSync(path.join(dir, "Movie.en.srt"), SRT);
    fs.writeFileSync(path.join(dir, "Other.srt"), SRT);
    const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-of", "json", "-show_streams", movie], { encoding: "utf8" }));
    const tracks = localTracks(movie, probe.streams);
    assert.deepStrictEqual(
      tracks.map((t) => [t.type, t.lang, t.label]),
      [
        ["sidecar", "en", "English"],
        ["stream", "spa", "Spanish"],
      ],
    );
    for (const [i, t] of tracks.entries()) {
      const out = path.join(dir, `sub${i}.vtt`);
      await makeVtt(t, out);
      const vtt = fs.readFileSync(out, "utf8");
      assert.match(vtt, /^WEBVTT/);
      assert.match(vtt, /Hello there/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
