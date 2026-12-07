// Renders the film: headless Chrome seeks the stage frame by frame (the
// dashboard inside it replays media/session.jsonl), frames go to ffmpeg, then
// narration + synthesised score + sound effects are mixed and muxed.
//
//   node render.mjs                     full film → ../media/vigia-demo.mp4
//   node render.mjs --stills 5,60,124   review frames → stills/
//   node render.mjs --from 80 --to 100  partial render (silent) → stills/partial.mp4
import { spawn, execFileSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";
import puppeteer from "puppeteer-core";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = join(HERE, "..");
const FFMPEG = ffmpegInstaller.path;
const FPS = 30;
const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const stills = opt("--stills");
const OUT = opt("--out") ?? join(ROOT, "media", "vigia-demo.mp4");

// --------------------------------------------------------- static server
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".jsonl": "application/x-ndjson", ".json": "application/json" };
const server = createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  let file;
  if (p.startsWith("/video/")) file = join(HERE, p.slice(7));
  else if (p.startsWith("/fonts/")) file = join(ROOT, "node_modules/@fontsource-variable", p.slice(7).replace(/^([^/]+)\//, "$1/files/"));
  else if (p.startsWith("/replay/")) file = join(ROOT, "media", p.slice(8));
  else file = join(ROOT, "public", p === "/" ? "index.html" : p.slice(1));
  file = normalize(file);
  if (!file.startsWith(ROOT) || !existsSync(file) || statSync(file).isDirectory()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

const chrome = ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(existsSync);
const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ["--window-size=1920,1080", "--disable-gpu-vsync", "--force-device-scale-factor=1"] });
const page = await browser.newPage();
await page.setViewport({ width: 1920, height: 1080 });
page.on("pageerror", (e) => console.error("pageerror:", e.message));
await page.goto(`${base}/video/stage.html`, { waitUntil: "load" });
await page.waitForFunction(() => window.stageReady && window.stageReady(), { timeout: 60_000 });
const DURATION = await page.evaluate(() => window.DURATION);
const seek = (t) => page.evaluate((t) => window.seek(t), t);

if (stills) {
  mkdirSync(join(HERE, "stills"), { recursive: true });
  for (const s of stills.split(",").map(Number)) {
    // walk up to the frame so springs and the replay are in the same state as in the film
    for (let t = Math.max(0, s - 3); t < s; t += 1 / FPS) await seek(t);
    await seek(s);
    await page.screenshot({ path: join(HERE, "stills", `t${String(s).replace(".", "_")}.png`) });
    console.log("still", s);
  }
  await browser.close();
  server.close();
  process.exit(0);
}

const from = Number(opt("--from") ?? 0), to = Number(opt("--to") ?? DURATION);
const partial = opt("--from") !== undefined || opt("--to") !== undefined;
const silent = join(HERE, "stills", "silent.mp4");
mkdirSync(join(HERE, "stills"), { recursive: true });
const videoOut = partial ? join(HERE, "stills", "partial.mp4") : silent;
const ff = args.includes("--mix-only") ? { stdin: { write: () => true, end() {} }, on: (_e, r) => r() } : spawn(FFMPEG, ["-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", String(FPS), "-c:v", "mjpeg", "-i", "-",
  "-c:v", "libx264", "-preset", "slow", "-crf", "19", "-pix_fmt", "yuv420p", "-movflags", "+faststart", videoOut], { stdio: ["pipe", "inherit", "inherit"] });
const mixOnly = args.includes("--mix-only"); // reuse stills/silent.mp4, redo the audio
const frames = mixOnly ? 0 : Math.round((to - from) * FPS);
const t0 = Date.now();
for (let f = 0; f < frames; f++) {
  await seek(from + f / FPS);
  const jpg = await page.screenshot({ type: "jpeg", quality: 92 });
  if (!ff.stdin.write(jpg)) await new Promise((r) => ff.stdin.once("drain", r));
  if (f % 300 === 0) console.log(`frame ${f}/${frames} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
}
ff.stdin.end();
await new Promise((r) => ff.on("close", r));
const cues = await page.evaluate(() => ({ ...window.FILM_CUES, glitches: window.mapRetries() }));
await browser.close();
server.close();
if (partial) { console.log("wrote", videoOut); process.exit(0); }

// ----------------------------------------------------------------- audio
const AUD = join(HERE, "audio", "cache");
const narration = JSON.parse(readFileSync(join(HERE, "narration.json"), "utf8"));
const VO_AT = { s1: 1.0, s2: 12.8, s3: 29.6, s4: 46.8, s5: 66.0, s6: 87.0, s7: 102.0, s8: 115.5, s9: 140.0, s10: 160.6 };
writeFileSync(join(AUD, "timeline.json"), JSON.stringify({ duration: DURATION, cues, sceneStarts: cues.sceneStarts, glitches: cues.glitches, pops: [] }));
execFileSync(process.execPath, [join(HERE, "music.mjs"), join(AUD, "timeline.json"), join(AUD, "music.wav"), join(AUD, "sfx.wav")], { stdio: "inherit" });

const inputs = ["-i", silent, "-i", join(AUD, "music.wav"), "-i", join(AUD, "sfx.wav")];
const voLabels = [];
let filter = "";
narration.forEach((n, i) => {
  inputs.push("-i", join(AUD, `${n.id}.mp3`));
  const ms = Math.round(VO_AT[n.id] * 1000);
  filter += `[${i + 3}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${ms}|${ms},volume=1.0[v${i}];`;
  voLabels.push(`[v${i}]`);
});
filter += `${voLabels.join("")}amix=inputs=${voLabels.length}:dropout_transition=0,volume=${voLabels.length},apad,aformat=sample_fmts=fltp:channel_layouts=stereo[vo];`;
filter += `[vo]asplit=2[vo1][vo2];`;
filter += `[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=0.55[mus];[mus][vo1]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=450[duck];`;
filter += `[2:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=0.5[fx];`;
filter += `[duck][fx][vo2]amix=inputs=3:dropout_transition=0,volume=3,loudnorm=I=-14:TP=-1.5:LRA=11[aout]`;
execFileSync(FFMPEG, ["-y", "-loglevel", "error", ...inputs, "-filter_complex", filter, "-map", "0:v", "-map", "[aout]", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-t", String(DURATION), "-movflags", "+faststart", OUT], { stdio: "inherit" });
console.log(`wrote ${OUT} in ${((Date.now() - t0) / 60000).toFixed(1)} min`);
