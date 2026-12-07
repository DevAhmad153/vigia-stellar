import { createState, reduce, dayToDate } from "./state.js";

// ---------------------------------------------------------------- clock
// Every animation is a pure function of `now`. Live, `now` is the wall clock;
// in replay it is the seek position, so a recorded session renders identically
// frame by frame (the demo film is made this way).
const params = new URLSearchParams(location.search);
const replayUrl = params.get("replay");
let state = createState();
let now = Date.now();
let dirty = true;

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const short = (s, a = 4, b = 4) => (s && s.length > a + b + 1 ? `${s.slice(0, a)}…${s.slice(-b)}` : s || "—");
const mm = (dmm) => (dmm === null || dmm === undefined ? "—" : (dmm / 10).toFixed(1));
const stationLabel = (id) => state.stations[id]?.label ?? id;
const ago = (t) => {
  const s = Math.max(0, Math.round((now - t) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : `${Math.floor(s / 3600)}h ago`;
};
const hms = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n) => String(n).padStart(2, "0")).join(":");
};

// ---------------------------------------------------------------- motion
/** Underdamped spring 0 → 1 (slight overshoot), t in seconds. */
function spring(t, freq = 2.1, damp = 0.52) {
  if (t <= 0) return 0;
  const w = 2 * Math.PI * freq;
  const z = damp;
  const wd = w * Math.sqrt(1 - z * z);
  return 1 - Math.exp(-z * w * t) * (Math.cos(wd * t) + ((z * w) / wd) * Math.sin(wd * t));
}
const clamp01 = (x) => Math.max(0, Math.min(1, x));
const easeOut = (x) => 1 - Math.pow(1 - clamp01(x), 3);

const counters = new Map(); // key -> { from, to, t0 }
function count(key, value) {
  const c = counters.get(key);
  if (!c) counters.set(key, { from: value, to: value, t0: 0 });
  else if (c.to !== value) counters.set(key, { from: shown(c), to: value, t0: now });
  return `<span data-count="${key}">${Math.round(shown(counters.get(key)))}</span>`;
}
function shown(c) {
  const p = easeOut((now - c.t0) / 700);
  return c.from + (c.to - c.from) * p;
}

/** Runs every frame: positions everything whose look depends on age. */
function animate() {
  for (const el of document.querySelectorAll("[data-born]")) {
    const age = (now - Number(el.dataset.born)) / 1000;
    const kind = el.dataset.anim || "rise";
    if (age > 2.5) { el.style.transform = ""; el.style.opacity = ""; continue; }
    const s = spring(age);
    if (kind === "rise") { el.style.transform = `translateY(${(1 - s) * 18}px) scale(${0.97 + 0.03 * s})`; el.style.opacity = String(clamp01(age * 5)); }
    else if (kind === "grow") { el.style.transform = `scaleY(${Math.max(0, s)})`; }
    else if (kind === "pop") { el.style.transform = `scale(${0.6 + 0.4 * s})`; el.style.opacity = String(clamp01(age * 6)); }
  }
  for (const el of document.querySelectorAll("[data-flash]")) {
    const age = (now - Number(el.dataset.flash)) / 1000;
    el.style.opacity = age < 0 ? "0" : String(Math.max(0, 0.32 * (1 - age / 1.1)));
  }
  for (const el of document.querySelectorAll("[data-count]")) {
    const c = counters.get(el.dataset.count);
    if (c) el.textContent = Math.round(shown(c)).toLocaleString("en-US");
  }
  // Masked headline reveal, staggered per word, from the first boot.
  const t0 = state.process.bootAt || now;
  document.querySelectorAll("#title .w").forEach((w, i) => {
    const s = spring((now - t0) / 1000 - 0.15 - i * 0.07, 1.6, 0.6);
    w.style.transform = `translateY(${(1 - s) * 105}%)`;
  });
  // Ticker scrolls at a fixed speed in clock time.
  const track = $("ticker");
  const half = track.scrollWidth / 2 || 1;
  track.style.transform = `translateX(${-((now / 1000) * 70) % half}px)`;
  // Brand pulse.
  const ph = ((now / 1000) % 1.6) / 1.6;
  $("pulse").style.boxShadow = `0 0 0 ${ph * 10}px rgba(212,255,61,${0.45 * (1 - ph)})`;
}

// --------------------------------------------------------------- render
let lastSig = {};
function panel(id, sig, html) {
  if (lastSig[id] === sig) return;
  lastSig[id] = sig;
  $(id).innerHTML = html();
}

function render() {
  const s = state;
  const c = s.contract;
  const uptime = s.process.bootAt ? hms(now - s.process.bootAt) : "—";
  const syncCls = c.sync === "in-sync" ? "" : c.sync === "drift" ? "warn" : "warn";
  const brk = s.breaker === "open" ? "bad" : s.breaker === "half-open" ? "warn" : "";
  $("chips").innerHTML = `
    <span class="chip"><span class="lamp"></span><b>${esc(c.network || "testnet")}</b></span>
    <span class="chip">${esc(c.name || "oracle")} <b>${esc(short(c.contractId, 6, 4))}</b></span>
    <span class="chip release" data-born="${releaseChangedAt}" data-anim="pop">release <b>${c.release || "—"}</b></span>
    <span class="chip ${syncCls}"><span class="lamp"></span>artifact ⇄ chain <b>${esc(c.sync)}</b></span>`;
  $("chips-right").innerHTML = `
    <span class="chip ${brk}"><span class="lamp"></span>breaker <b>${esc(s.breaker)}</b></span>
    <span class="chip">uptime <b>${uptime}</b></span>
    <span class="chip">ledger <b>${c.ledger ? c.ledger.toLocaleString("en-US") : "—"}</b></span>`;

  const m = s.metrics;
  panel("stats", JSON.stringify([m.confirmed, m.retries, m.deadLetters, m.eventsIndexed, m.duplicates]), () => `
    <div class="stat good"><div class="n">${count("confirmed", m.confirmed)}</div><div class="l mono">readings<br>written on-chain</div></div>
    <div class="stat warn"><div class="n">${count("retries", m.retries)}</div><div class="l mono">failures<br>absorbed by retries</div></div>
    <div class="stat ${m.deadLetters ? "bad" : ""}"><div class="n">${count("dead", m.deadLetters)}</div><div class="l mono">dead letters<br>(refused on merit)</div></div>
    <div class="stat"><div class="n">${count("events", m.eventsIndexed)}</div><div class="l mono">events<br>indexed</div></div>`);

  const tick = s.events.slice(0, 14);
  panel("ticker", JSON.stringify(tick.map((e) => e.id)), () => {
    const items = tick.length
      ? tick.map((e) => e.type === "reading"
          ? `<span class="ticker-item">${esc(stationLabel(e.station).toUpperCase())} ${mm(e.rain_dmm)} MM · ${dayToDate(e.day)} · LEDGER ${e.ledger}</span>`
          : `<span class="ticker-item">${esc(e.type.toUpperCase())} · LEDGER ${e.ledger}</span>`).join("")
      : `<span class="ticker-item">WAITING FOR THE FIRST READING</span><span class="ticker-item">RESOLVING CONTRACT FROM CAATINGA ARTIFACTS</span>`;
    return items + items + items + items;
  });

  // [01] stations
  const days = lastDays(14);
  panel("stations", JSON.stringify([s.stationOrder.map((id) => [s.stations[id].latestDay, s.stations[id].dryStreak, s.stations[id].drought, Object.keys(s.stations[id].series).length]), c.release]), () =>
    s.stationOrder.map((id) => {
      const st = s.stations[id];
      const bars = days.map((d) => {
        const v = st.series[d];
        if (v === undefined) return `<div class="bar empty"></div>`;
        if (v < 10) return `<div class="bar dry" title="${dayToDate(d)}: ${mm(v)} mm"></div>`;
        const h = Math.max(6, Math.min(54, Math.sqrt(v / 400) * 54));
        return `<div class="bar" style="height:${h}px" data-born="${seriesBorn(id, d)}" data-anim="grow" title="${dayToDate(d)}: ${mm(v)} mm"></div>`;
      }).join("");
      const streak = c.release >= 2
        ? `<span>dry streak</span><span class="v">${st.dryStreak ?? 0} day${st.dryStreak === 1 ? "" : "s"}</span>`
        : `<span>dry streak</span><span class="needs">needs release 2</span>`;
      return `<div class="st ${st.drought ? "drought" : ""}">
        ${st.drought ? `<span class="badge mono" data-born="${st.droughtAt}" data-anim="pop">DROUGHT</span>` : ""}
        <div class="top"><span class="name">${esc(st.label)}</span><span class="uf mono">${esc(st.state)}</span></div>
        <div class="mm">${mm(st.latestRain)}<small>mm</small></div>
        <div class="when mono">${st.latestDay ? dayToDate(st.latestDay) : "no reading yet"}</div>
        <div class="bars">${bars}</div>
        <div class="streak mono">${streak}</div>
      </div>`;
    }).join(""));
  $("stations-sub").textContent = `${s.stationOrder.length} stations · 14 days · Open-Meteo`;

  // [02] queue
  const counts = { queued: 0, submitted: 0, confirmed: 0, retry_wait: 0, dead: 0 };
  for (const k of s.jobOrder) counts[s.jobs[k].state] = (counts[s.jobs[k].state] || 0) + 1;
  const recent = [...s.jobOrder].map((k) => s.jobs[k]).sort((a, b) => b.changedAt - a.changedAt).slice(0, 16);
  panel("queue", JSON.stringify([counts, recent.map((j) => [j.key, j.state, j.attempts, j.changedAt])]), () => `
    <div class="pipe mono">
      <div class="p"><div class="k">queued</div><div class="v">${counts.queued}</div></div>
      <div class="p"><div class="k">in flight</div><div class="v">${counts.submitted}</div></div>
      <div class="p ok"><div class="k">confirmed</div><div class="v">${counts.confirmed}</div></div>
      <div class="p retry"><div class="k">retrying</div><div class="v">${counts.retry_wait}</div></div>
      <div class="p dead"><div class="k">dead</div><div class="v">${counts.dead}</div></div>
    </div>
    <div class="rows">${recent.map(jobRow).join("") || `<div class="empty-note mono">queue is empty</div>`}</div>`);

  // [03] lifecycle
  const life = s.lifecycle.slice(-8).reverse();
  panel("lifecycle", JSON.stringify(life.map((e) => e.at + e.title)), () =>
    life.map((e) => `<div class="ev ${esc(e.kind)}" data-born="${e.at}">
      <div class="t">${esc(e.title)}</div>
      <div class="d mono">${esc(e.detail || "")}${e.detail ? " · " : ""}${new Date(e.at).toISOString().slice(11, 19)}Z</div>
    </div>`).join(""));

  // [04] failure handling
  const r = s.retries.slice(0, 3);
  panel("failure", JSON.stringify([s.chaos, s.breaker, r.map((x) => x.at), m.reconciled, m.rpcErrors]), () => `
    <div class="fail-top">
      <div class="meter"><div class="k mono">injected RPC failure rate</div><div class="v">${Math.round(s.chaos.rpcFailRate * 100)}%</div><div class="track"><div class="fill" style="transform:scaleX(${s.chaos.rpcFailRate})"></div></div></div>
      <div class="meter breaker-${esc(s.breaker)}"><div class="k mono">circuit breaker · reconciled after crash</div><div class="v">${esc(s.breaker)} · ${m.reconciled}</div><div class="track"><div class="fill" style="transform:scaleX(${s.breaker === "open" ? 1 : 0});background:var(--coral)"></div></div></div>
    </div>
    <div class="rows">${r.map((x) => `<div class="row retry mono" data-born="${x.at}">
      <div class="main"><span class="what">${esc(x.code || x.kind)}</span><span class="meta">${esc(x.scope)} · attempt ${x.attempt}</span></div>
      <span class="delay">${x.delayMs ? `retry in ${(x.delayMs / 1000).toFixed(1)}s` : "retry now"}</span>
      <div class="flash" data-flash="${x.at}" style="background:var(--amber)"></div></div>`).join("") || `<div class="empty-note mono">no failures yet</div>`}</div>`);

  // [05] events
  const feed = s.events.slice(0, 9);
  panel("feed", JSON.stringify(feed.map((e) => e.id)), () =>
    feed.map((e) => `<div class="row mono" data-born="${e.at}">
      <span class="ty ${esc(e.type)}">${esc(e.type)}</span>
      <span class="meta">${e.station ? `${esc(stationLabel(e.station))} · ${dayToDate(e.day)}` : `ledger ${e.ledger}`}${e.type === "reading" ? ` · ${mm(e.rain_dmm)} mm` : ""}${e.dry_streak !== null && e.dry_streak !== undefined ? ` · dry ${e.dry_streak}d` : ""}</span>
      <span class="schema ${e.schema === 2 ? "v2" : ""}">v${e.schema || "?"}</span>
      <div class="flash" data-flash="${e.at}"></div></div>`).join("") || `<div class="empty-note mono">waiting for contract events</div>`);
  $("feed-sub").textContent = `${m.eventsIndexed} total · lag ${m.lagLedgers} ledgers`;
}

function jobRow(j) {
  const label = j.state === "confirmed" && j.outcome === "duplicate" ? "already on-chain" : j.state === "retry_wait" ? `retry · ${j.attempts}` : j.state === "submitted" ? "in flight" : j.state;
  const cls = j.state === "confirmed" && j.outcome === "duplicate" ? "duplicate" : j.state;
  const meta = j.state === "dead" ? esc(j.error || j.outcome) : j.ledger ? `ledger ${j.ledger}` : j.txHash ? `tx ${short(j.txHash, 6, 4)}` : esc(j.error || "");
  return `<div class="row mono" data-born="${j.firstAt}">
    <div class="main"><span class="what">${esc(stationLabel(j.station))} · ${dayToDate(j.day)} · ${mm(j.rain_dmm)} mm</span><span class="meta">${meta}</span></div>
    <span class="pill ${cls}">${esc(label)}</span>
    <div class="flash" data-flash="${j.changedAt}" style="background:${j.state === "dead" ? "var(--coral)" : j.state === "retry_wait" ? "var(--amber)" : "var(--signal)"}"></div></div>`;
}

function lastDays(n) {
  let max = 0;
  for (const id of state.stationOrder) max = Math.max(max, ...Object.keys(state.stations[id].series).map(Number), 0);
  const end = max || Math.floor(now / 86_400_000) - 1;
  return Array.from({ length: n }, (_, i) => end - (n - 1) + i);
}

// When each bar first appeared (so it grows in once).
const barBorn = new Map();
function seriesBorn(id, d) {
  const k = `${id}:${d}`;
  if (!barBorn.has(k)) barBorn.set(k, now);
  return barBorn.get(k);
}
let releaseChangedAt = 0;
let lastRelease = 0;

function apply(sig) {
  reduce(state, sig);
  if (state.contract.release !== lastRelease) { if (lastRelease) releaseChangedAt = sig.at; lastRelease = state.contract.release; }
  dirty = true;
}

// ----------------------------------------------------------------- live
function frame() {
  now = Date.now();
  if (dirty) { render(); dirty = false; }
  else renderClockOnly();
  animate();
  requestAnimationFrame(frame);
}
let lastClock = 0;
function renderClockOnly() {
  if (now - lastClock > 500) { lastClock = now; render(); }
}

if (!replayUrl) {
  const es = new EventSource("/api/stream");
  es.addEventListener("snapshot", (e) => { state = JSON.parse(e.data); lastRelease = state.contract.release; lastSig = {}; dirty = true; });
  es.addEventListener("signal", (e) => apply(JSON.parse(e.data)));
  requestAnimationFrame(frame);
} else {
  // ------------------------------------------------------------- replay
  const text = await (await fetch(replayUrl)).text();
  const signals = text.trim().split("\n").map((l) => JSON.parse(l));
  const t0 = signals[0].at;
  let applied = 0;
  window.sessionStart = t0;
  window.sessionEnd = signals.at(-1).at;
  window.signals = signals;
  /** Seek to absolute session time `t` (ms epoch) and draw that exact frame. */
  window.seekAbs = (t) => {
    if (applied > 0 && signals[applied - 1].at > t) {
      state = createState(); applied = 0; lastSig = {}; counters.clear(); barBorn.clear(); lastRelease = 0; releaseChangedAt = 0;
    }
    while (applied < signals.length && signals[applied].at <= t) {
      now = signals[applied].at;
      apply(signals[applied++]);
      if (signals[applied]?.at !== now) render(); // settle counters/bars at their own time
    }
    now = t;
    render();
    animate();
  };
  window.replayReady = true;
  if (params.get("tag") !== "0") document.body.insertAdjacentHTML("beforeend", `<div class="replay-tag mono">replay of a recorded session</div>`);
  window.seekAbs(t0 + Number(params.get("t") || 0));
}
