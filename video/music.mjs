// Original soundtrack, synthesised from scratch (no samples, no licences):
// pads, sub bass, kick, hats and a pluck arpeggio at 104 BPM in A minor, with an
// arrangement that follows the film. Also renders a separate sound-effects track.
// usage: node music.mjs <timeline.json> <music.wav> <sfx.wav>
import { readFileSync, writeFileSync } from "node:fs";

const [timelinePath, musicOut, sfxOut] = process.argv.slice(2);
const T = JSON.parse(readFileSync(timelinePath, "utf8")); // { duration, cues: { name: seconds } }
const SR = 48_000;
const N = Math.ceil(T.duration * SR);
const L = new Float32Array(N), R = new Float32Array(N);
const FL = new Float32Array(N), FR = new Float32Array(N);
const BPM = 104, BEAT = 60 / BPM, BAR = 4 * BEAT;
const midi = (m) => 440 * 2 ** ((m - 69) / 12);
let seed = 7;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;

// Am - F - C - G, two bars each (voiced around A3)
const CHORDS = [[57, 60, 64, 69], [53, 57, 60, 65], [48, 55, 60, 64], [55, 59, 62, 67]];
const ROOTS = [45, 41, 48, 43];
const chordAt = (t) => Math.floor(t / (2 * BAR)) % 4;

const c = T.cues;
// energy 0..1 per layer as a function of time
const env = {
  pad: (t) => fade(t, 0, 2.5) * (1 - 0.65 * dip(t, c.crash, 3.5)) * fadeOut(t),
  bass: (t) => ramp(t, c.s2 - 1, 2) * (1 - dip(t, c.crash, 3.5)) * fadeOut(t),
  kick: (t) => ramp(t, c.s2, 0.1) * (1 - dip(t, c.crash, 3.6)) * (t < c.upgradeHit - 4 || t > c.upgradeHit ? 1 : 0) * fadeOut(t, 4),
  hats: (t) => ramp(t, c.s3, 0.1) * (1 - dip(t, c.crash, 3.6)) * fadeOut(t, 4),
  arp: (t) => ramp(t, c.s4, 3) * (1 - dip(t, c.crash, 3.6)) * (t > c.s9 ? 0.6 : 1) * fadeOut(t, 5),
};
function fade(t, a, d) { return Math.max(0, Math.min(1, (t - a) / d)); }
function ramp(t, a, d) { return t < a ? 0 : Math.min(1, (t - a) / d); }
function dip(t, at, len) { return t >= at && t < at + len ? 1 - Math.max(0, (t - at - len + 1)) : 0; }
function fadeOut(t, len = 6) { return Math.max(0, Math.min(1, (T.duration - t) / len)); }

function add(buf1, buf2, i, v, pan = 0) {
  if (i < 0 || i >= N) return;
  buf1[i] += v * (1 - Math.max(0, pan));
  buf2[i] += v * (1 + Math.min(0, pan));
}

// ---------------------------------------------------------------- pads
{
  const lp = [0, 0];
  for (let i = 0; i < N; i++) {
    const t = i / SR;
    const e = env.pad(t);
    if (e <= 0) continue;
    const ch = CHORDS[chordAt(t)];
    let s = 0;
    for (const n of ch) {
      const f = midi(n);
      for (const det of [-0.11, 0.09]) {
        const ph = (t * f * (1 + det / 100) * 1) % 1;
        s += (2 * ph - 1) * 0.5 + Math.sin(2 * Math.PI * f * t) * 0.5;
      }
    }
    // breathing low-pass
    const cut = 0.035 + 0.02 * Math.sin(t * 0.21) + (t > c.upgradeHit ? 0.03 : 0);
    lp[0] += cut * (s - lp[0]);
    lp[1] += cut * (lp[0] - lp[1]);
    const v = lp[1] * 0.035 * e;
    add(L, R, i, v * (1 + 0.15 * Math.sin(t * 0.7)), 0);
    add(L, R, i, v * (1 - 0.15 * Math.sin(t * 0.7)) * 0.0, 0);
  }
}

// ----------------------------------------------------------- note voices
function kick(at, gain) {
  const len = 0.42 * SR, i0 = Math.round(at * SR);
  for (let k = 0; k < len; k++) {
    const t = k / SR;
    const f = 45 + 95 * Math.exp(-t * 28);
    const ph = 2 * Math.PI * (45 * t + (95 / 28) * (1 - Math.exp(-t * 28)));
    const v = Math.sin(ph) * Math.exp(-t * 7.5) * gain + (k < 90 ? rnd() * 0.08 * gain : 0);
    add(L, R, i0 + k, v);
    void f;
  }
}
function hat(at, gain, open = false) {
  const len = (open ? 0.18 : 0.05) * SR, i0 = Math.round(at * SR);
  let hp = 0, prev = 0;
  for (let k = 0; k < len; k++) {
    const x = rnd();
    hp = 0.92 * (hp + x - prev);
    prev = x;
    const v = hp * Math.exp((-k / SR) * (open ? 22 : 70)) * gain;
    add(L, R, i0 + k, v, 0.25);
  }
}
function pluck(at, note, gain, pan) {
  const f = midi(note), len = 0.5 * SR, i0 = Math.round(at * SR);
  for (let k = 0; k < len; k++) {
    const t = k / SR;
    const tri = 2 * Math.abs(2 * ((t * f) % 1) - 1) - 1;
    const v = (tri * 0.7 + Math.sin(2 * Math.PI * 2 * f * t) * 0.3) * Math.exp(-t * 9) * gain;
    add(L, R, i0 + k, v, pan);
  }
}
function bassNote(at, note, dur, gain) {
  const f = midi(note), len = dur * SR, i0 = Math.round(at * SR);
  for (let k = 0; k < len; k++) {
    const t = k / SR;
    const a = Math.min(1, t * 80) * Math.min(1, (dur - t) * 30);
    const v = (Math.sin(2 * Math.PI * f * t) + 0.25 * Math.sin(2 * Math.PI * 2 * f * t)) * a * gain;
    add(L, R, i0 + k, v);
  }
}

const ARP = [0, 2, 1, 3, 2, 1, 3, 2];
for (let b = 0; b * BEAT < T.duration; b++) {
  const t = b * BEAT;
  const ci = chordAt(t);
  const k = env.kick(t);
  if (k > 0) kick(t, 0.55 * k);
  const bs = env.bass(t);
  if (bs > 0) {
    bassNote(t, ROOTS[ci] - 12, BEAT * 0.45, 0.16 * bs);
    bassNote(t + BEAT / 2, ROOTS[ci] - 12, BEAT * 0.4, 0.13 * bs);
  }
  const h = env.hats(t);
  if (h > 0) {
    hat(t + BEAT / 2, 0.09 * h, b % 4 === 3);
    hat(t + BEAT / 4 * 3, 0.035 * h);
  }
  const a = env.arp(t);
  if (a > 0) {
    for (let s = 0; s < 4; s++) {
      const step = (b * 4 + s) % 8;
      pluck(t + (s * BEAT) / 4, CHORDS[ci][ARP[step]] + 12, 0.05 * a, s % 2 ? 0.35 : -0.35);
    }
  }
}

// ----------------------------------------------------------------- sfx
function whoosh(at, len = 0.9, gain = 0.22, up = true) {
  const i0 = Math.round((at - len * 0.7) * SR);
  let bp1 = 0, bp2 = 0;
  for (let k = 0; k < len * SR; k++) {
    const p = k / (len * SR);
    const fc = up ? 0.02 + 0.25 * p * p : 0.27 - 0.25 * p;
    const x = rnd();
    bp1 += fc * (x - bp1);
    bp2 += fc * (bp1 - bp2);
    const e = Math.sin(Math.PI * p) ** 2;
    add(FL, FR, i0 + k, (bp1 - bp2) * 3 * e * gain, Math.sin(p * Math.PI * 2) * 0.6);
  }
}
function thud(at, gain = 0.8) {
  const i0 = Math.round(at * SR);
  for (let k = 0; k < 0.9 * SR; k++) {
    const t = k / SR;
    const v = Math.sin(2 * Math.PI * (38 * t + 3 * (1 - Math.exp(-t * 20)))) * Math.exp(-t * 4) * gain + (k < 400 ? rnd() * 0.3 : 0) * Math.exp(-t * 60);
    add(FL, FR, i0 + k, v);
  }
}
function glitch(at, gain = 0.12) {
  const i0 = Math.round(at * SR);
  const f = 300 + Math.abs(rnd()) * 1400;
  for (let k = 0; k < 0.07 * SR; k++) {
    const t = k / SR;
    const v = Math.sign(Math.sin(2 * Math.PI * f * t)) * gain * (k % 400 < 200 ? 1 : 0.3);
    add(FL, FR, i0 + k, v, rnd() * 0.8);
  }
}
function rise(from, to, gain = 0.25) {
  const i0 = Math.round(from * SR), len = (to - from) * SR;
  let lp = 0;
  for (let k = 0; k < len; k++) {
    const p = k / len;
    lp += (0.01 + 0.3 * p * p) * (rnd() - lp);
    add(FL, FR, i0 + k, lp * gain * p * p * 2.5);
  }
}
function chime(at, gain = 0.18) {
  for (const [n, d] of [[81, 0], [88, 0.09], [93, 0.18]]) {
    const i0 = Math.round((at + d) * SR), f = midi(n);
    for (let k = 0; k < 1.6 * SR; k++) {
      const t = k / SR;
      add(FL, FR, i0 + k, (Math.sin(2 * Math.PI * f * t) + 0.3 * Math.sin(2 * Math.PI * 3 * f * t)) * Math.exp(-t * 3) * gain * 0.5);
    }
  }
}

for (const s of T.sceneStarts) if (s > 0.5) whoosh(s);
for (const g of T.glitches ?? []) glitch(g);
thud(c.crash);
rise(c.upgradeHit - 5, c.upgradeHit, 0.3);
chime(c.upgradeHit, 0.22);
for (const p of T.pops ?? []) chime(p, 0.06);

// --------------------------------------------------------------- write
function normalise(a, b, peak) {
  let m = 0;
  for (let i = 0; i < N; i++) m = Math.max(m, Math.abs(a[i]), Math.abs(b[i]));
  const g = m ? peak / m : 1;
  for (let i = 0; i < N; i++) { a[i] = Math.tanh(a[i] * g * 1.1); b[i] = Math.tanh(b[i] * g * 1.1); }
}
function wav(path, a, b) {
  const buf = Buffer.alloc(44 + N * 4);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + N * 4, 4); buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(2, 22); buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34); buf.write("data", 36); buf.writeUInt32LE(N * 4, 40);
  for (let i = 0; i < N; i++) {
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, a[i])) * 32767), 44 + i * 4);
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, b[i])) * 32767), 46 + i * 4);
  }
  writeFileSync(path, buf);
}
normalise(L, R, 0.8);
normalise(FL, FR, 0.85);
wav(musicOut, L, R);
wav(sfxOut, FL, FR);
console.log(`music ${T.duration}s → ${musicOut}; sfx → ${sfxOut}`);
