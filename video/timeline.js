// Deterministic film timeline: every frame is a pure function of t (seconds).
// render.mjs calls window.seek(t) for each frame and screenshots the result.
(() => {
  const F = window.FILM;
  const DURATION = 168;
  const SC = { s1: [0, 12], s2: [12, 29], s3: [29, 46], dash: [46, 139], s9: [139, 157], s10: [157, 168] };
  const $ = (id) => document.getElementById(id);
  const clamp01 = (x) => Math.max(0, Math.min(1, x));
  const lerp = (a, b, p) => a + (b - a) * p;
  const easeOut = (x) => 1 - Math.pow(1 - clamp01(x), 3);
  const easeInOut = (x) => { x = clamp01(x); return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2; };
  function spring(t, freq = 1.9, damp = 0.5) {
    if (t <= 0) return 0;
    const w = 2 * Math.PI * freq, z = damp, wd = w * Math.sqrt(1 - z * z);
    return 1 - Math.exp(-z * w * t) * (Math.cos(wd * t) + ((z * w) / wd) * Math.sin(wd * t));
  }
  const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);

  // ------------------------------------------------------------ scenes
  function sceneVis(id, t) {
    const [a, b] = SC[id];
    const el = $(id);
    if (t < a - 0.01 || t > b + 0.6) { el.style.opacity = 0; el.style.visibility = "hidden"; return null; }
    el.style.visibility = "visible";
    const enter = a === 0 ? 1 : spring(t - a, 1.4, 0.62);
    const exit = clamp01((t - (b - 0.1)) / 0.5);
    el.style.opacity = String(clamp01((a === 0 ? 1 : clamp01((t - a) / 0.35))) * (1 - exit));
    el.style.transform = `translateY(${(1 - enter) * 60 - exit * 30}px) scale(${1 - exit * 0.03})`;
    return t - a;
  }
  const rise = (el, lt, at, dist = 110) => { const s = spring(lt - at, 1.6, 0.58); el.style.transform = `translateY(${(1 - s) * dist}%)`; };
  const pop = (el, lt, at) => { const s = spring(lt - at, 2.2, 0.45); el.style.opacity = String(clamp01((lt - at) * 6)); el.style.transform = `scale(${0.4 + 0.6 * s})`; };
  const slideIn = (el, lt, at, dx = 0, dy = 40) => { const s = spring(lt - at, 1.8, 0.55); el.style.opacity = String(clamp01((lt - at) * 4)); el.style.transform = `translate(${(1 - s) * dx}px, ${(1 - s) * dy}px)`; };

  // s1 --------------------------------------------------------------
  function s1(t) {
    const lt = sceneVis("s1", t); if (lt === null) return;
    const masks = document.querySelectorAll("#s1 .big .mask > span");
    masks.forEach((m, i) => rise(m, lt, 0.5 + i * 0.12));
    const out1 = clamp01((lt - 7.6) / 0.5);
    document.querySelector("#s1 .big").style.opacity = String(1 - out1);
    document.querySelectorAll("#s1 .stamp").forEach((s, i) => {
      const at = 2.2 + i * 0.55;
      const sp = spring(lt - at, 2.4, 0.38);
      s.style.opacity = String(clamp01((lt - at) * 8) * (1 - out1));
      s.style.transform = `scale(${lerp(2.2, 1, sp)}) rotate(${(1 - sp) * (i % 2 ? 8 : -8)}deg)`;
    });
    rise(document.querySelector("#s1 .line2 .mask > span"), lt, 4.6);
    document.querySelector("#s1 .line2").style.opacity = String(1 - out1);
    const mk = document.querySelector("#s1 .mark");
    const ms = spring(lt - 8.0, 1.5, 0.55);
    mk.style.opacity = String(clamp01((lt - 8.0) * 3));
    mk.style.transform = `scale(${lerp(0.7, 1, ms)})`;
    const dot = document.querySelector("#s1 .mark .dot");
    const ds = spring(lt - 8.5, 2.6, 0.3);
    dot.style.transform = `translateY(${(1 - ds) * -260}px) scale(${0.3 + 0.7 * ds})`;
    document.querySelector("#s1 .mark .tag").style.opacity = String(clamp01((lt - 9.4) * 2));
  }

  // s2 --------------------------------------------------------------
  const STATIONS = [
    { id: "petrolina", label: "Petrolina", lat: -9.389, lon: -40.503 },
    { id: "juazeiro_norte", label: "Juazeiro do Norte", lat: -7.213, lon: -39.315, dx: -24, dy: -16, a: "end" },
    { id: "campina_grande", label: "Campina Grande", lat: -7.231, lon: -35.881, dx: 0, dy: 54, a: "middle" },
    { id: "mossoro", label: "Mossoró", lat: -5.188, lon: -37.344, dx: 22, dy: -18 },
    { id: "quixada", label: "Quixadá", lat: -4.971, lon: -39.015, dx: -22, dy: -18, a: "end" },
    { id: "paulo_afonso", label: "Paulo Afonso", lat: -9.406, lon: -38.214 },
  ];
  // Rough outline of north-east Brazil (coast from São Luís to Salvador, cut inland).
  const OUTLINE = [[-2.5, -44.3], [-2.9, -41.7], [-3.7, -38.5], [-4.8, -37.2], [-5.1, -36.2], [-5.8, -35.2], [-7.1, -34.8], [-8.05, -34.9], [-9.7, -35.7], [-10.9, -37.05], [-12.0, -37.7], [-12.97, -38.5], [-14.0, -39.0], [-14.6, -42.5], [-12.5, -45.5], [-9.0, -46.2], [-5.5, -45.8], [-3.0, -45.0]];
  const proj = (lat, lon) => [((lon + 46.6) / 12.4) * 880 + 40, ((-2.0 - lat) / 13.2) * 860 + 40];
  const inside = (x, y, poly) => { let c = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const [xi, yi] = poly[i], [xj, yj] = poly[j]; if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c; } return c; };
  let mapBuilt = false;
  function buildMap() {
    const poly = OUTLINE.map(([la, lo]) => proj(la, lo));
    let dots = "";
    for (let y = 30; y < 920; y += 17) for (let x = 30; x < 940; x += 17) if (inside(x, y, poly)) dots += `<circle class="d" cx="${x}" cy="${y}" r="2.6" fill="#f3f2ed" opacity="0.16" data-x="${x}" data-y="${y}"/>`;
    const st = STATIONS.map((s, i) => { const [x, y] = proj(s.lat, s.lon); return `<g class="stn" data-i="${i}" transform="translate(${x},${y})"><circle class="ring" r="20" fill="none" stroke="#d4ff3d" stroke-width="2"/><circle r="11" fill="#d4ff3d"/><text x="${s.dx ?? 22}" y="${s.dy ?? -18}" text-anchor="${s.a ?? "start"}" fill="#f3f2ed" font-family="Bricolage" font-weight="600" font-size="26" letter-spacing="-0.5">${s.label}</text></g>`; }).join("");
    let rain = "";
    for (let i = 0; i < 70; i++) rain += `<line class="drop" data-i="${i}" x1="0" y1="0" x2="-6" y2="22" stroke="#f3f2ed" stroke-width="2" stroke-linecap="round" opacity="0"/>`;
    $("map").innerHTML = `<g id="dots">${dots}</g><g id="rain">${rain}</g>${st}<text x="40" y="905" fill="rgba(243,242,237,.38)" font-family="JetBrains" font-size="18">semi-arid north-east Brazil · stations are real coordinates</text>`;
    mapBuilt = true;
  }
  function s2(t) {
    const lt = sceneVis("s2", t); if (lt === null) return;
    if (!mapBuilt) buildMap();
    document.querySelectorAll("#dots .d").forEach((d) => {
      const x = Number(d.dataset.x), y = Number(d.dataset.y);
      const at = 0.1 + (x + y) / 2400;
      const p = clamp01((lt - at) * 2.5);
      d.setAttribute("r", String(2.6 * p));
      d.setAttribute("opacity", String(0.16 + 0.12 * Math.max(0, Math.sin(lt * 1.4 - (x - y) / 140))));
    });
    document.querySelectorAll("#s2 .stn").forEach((g) => {
      const i = Number(g.dataset.i), at = 0.9 + i * 0.22;
      const s = spring(lt - at, 2.3, 0.42);
      const [x, y] = proj(STATIONS[i].lat, STATIONS[i].lon);
      g.setAttribute("transform", `translate(${x},${y}) scale(${Math.max(0, s)})`);
      const ring = g.querySelector(".ring");
      const ph = ((lt - at) % 1.8) / 1.8;
      ring.setAttribute("r", String(14 + ph * 34));
      ring.setAttribute("opacity", String(lt > at ? 0.8 * (1 - ph) : 0));
    });
    document.querySelectorAll("#rain .drop").forEach((l) => {
      const i = Number(l.dataset.i);
      const s = STATIONS[i % 6];
      const [sx, sy] = proj(s.lat, s.lon);
      const period = 1.1 + (i % 7) * 0.13;
      const ph = ((lt + i * 0.37) % period) / period;
      const ox = ((i * 37) % 120) - 60, x = sx + ox + 30 * (1 - ph), y = sy - 160 + ph * 160;
      l.setAttribute("transform", `translate(${x},${y})`);
      l.setAttribute("opacity", String(lt > 3.5 ? 0.45 * Math.sin(Math.PI * ph) * clamp01((lt - 3.5) / 2) : 0));
    });
    const masks = document.querySelectorAll("#s2 .copy .kick, #s2 h2");
    masks.forEach((m, i) => slideIn(m, lt, 0.3 + i * 0.15, 0, 50));
    document.querySelectorAll("#s2 .step").forEach((s, i) => slideIn(s, lt, [3.6, 7.0, 10.0][i], 80, 0));
  }

  // s3 --------------------------------------------------------------
  const JSON_LINES = [
    ['{', 0], ['  <span class="k">"networks"</span>: { <span class="k">"testnet"</span>: { <span class="k">"contracts"</span>: {', 0],
    ['    <span class="k">"oracle"</span>: {', 0],
    ['      <span class="k">"contractId"</span>: <span class="hl">"CA3JFL65…DYRM"</span>,', 1],
    ['      <span class="k">"wasmHash"</span>: <span class="hl">"a9dd478d…d646"</span>,', 2],
    ['      <span class="k">"resolvedDeployArgs"</span>: { admin, reporter },', 0],
    ['      <span class="k">"history"</span>: [ upgrades · rollbacks ]', 0],
    ['    }', 0], ['  } } }', 0], ['}', 0],
  ];
  function s3(t) {
    const lt = sceneVis("s3", t); if (lt === null) return;
    document.querySelectorAll("#s3 .head > *").forEach((m, i) => slideIn(m, lt, 0.2 + i * 0.15, 0, 40));
    const shown = Math.floor(clamp01((lt - 2.6) / 2.4) * JSON_LINES.length);
    $("json").innerHTML = `<span class="file">caatinga.artifacts.json</span>` + JSON_LINES.map(([l], i) => `<div style="opacity:${i < shown ? 1 : 0.0};transform:translateX(${i < shown ? 0 : -12}px)">${l}</div>`).join("");
    slideIn($("json"), lt, 2.3, 0, 40);
    slideIn(document.querySelector("#s3 .code"), lt, 4.6, 0, 30);
    document.querySelectorAll("#s3 .check").forEach((c, i) => {
      slideIn(c, lt, [3.4, 7.6, 10.6][i], 60, 0);
      pop(c.querySelector(".tick"), lt, [3.4, 7.6, 10.6][i] + 0.25);
    });
    slideIn(document.querySelector("#s3 .nogrep"), lt, 0.9, 0, 30);
  }

  // dashboard segment -------------------------------------------------
  const MAP = [[46, 1], [65, 50], [86, 99], [89.5, F.killAt], [92, F.killAt + 6.4], [101, 128], [114, 150], [124.3, F.upgradeAt], [139, F.sessionLength - 2]];
  function sessionAt(t) {
    for (let i = 1; i < MAP.length; i++) if (t <= MAP[i][0]) { const [a, sa] = MAP[i - 1], [b, sb] = MAP[i]; return lerp(sa, sb, (t - a) / (b - a)); }
    return MAP.at(-1)[1];
  }
  function speedAt(t) {
    for (let i = 1; i < MAP.length; i++) if (t <= MAP[i][0]) { const [a, sa] = MAP[i - 1], [b, sb] = MAP[i]; return (sb - sa) / (b - a); }
    return 1;
  }
  const W = 1920, H = 1080;
  // [time, centreX, centreY, scale]
  const FOCUS = [
    [46, 960, 230, 1.25], [47.5, 960, 540, 1], [55, 1110, 640, 1.42], [62.5, 960, 540, 1],
    [66.5, 413, 900, 1.75], [76.5, 1650, 470, 1.6], [81.5, 413, 900, 1.6], [85, 960, 540, 1],
    [93.2, 1650, 470, 1.62], [100.6, 960, 540, 1],
    [102.5, 1110, 640, 1.42], [109, 960, 250, 1.35], [113.5, 960, 540, 1],
    [114.2, 1250, 540, 1.0], [123.6, 560, 140, 1.75], [127.8, 1650, 470, 1.6], [131.2, 413, 600, 1.42], [136, 960, 540, 1],
  ];
  function focusAt(t) {
    let k = 0;
    while (k + 1 < FOCUS.length && FOCUS[k + 1][0] <= t) k++;
    const cur = FOCUS[k], prev = FOCUS[Math.max(0, k - 1)];
    const p = k === 0 ? 1 : spring(t - cur[0], 0.95, 0.72);
    return [lerp(prev[1], cur[1], p), lerp(prev[2], cur[2], p), lerp(prev[3], cur[3], p)];
  }
  const CAPS = [
    [46, "[02] exactly once", "Backfill, idempotent by design", "key = station:day · reads before it writes · already on-chain → skipped", "bl"],
    [65, "[04] chaos drill", "45% → 85% of RPC calls fail", "503 · connection reset · 429 → backoff + jitter · circuit breaker", "tr"],
    [86, "[03] crash recovery", "Killed with a transaction in flight", "hash saved before sending → looked up after restart → nothing re-sent", "bl"],
    [101, "[02] dead letters", "Refused on merit, never retried", "ConflictingReading · ReadingTooLarge (999.9 mm) · decided by the contract", "bl"],
    [114, "[03] live upgrade", "Soroban upgrade · release 1 → 2", "same contract ID · new WASM · vigia keeps running", "br"],
  ];
  let lastCap = -1;
  let frameReady = false;
  function dash(t) {
    const lt = sceneVis("dash", t); if (lt === null) return null;
    const fr = $("frame").contentWindow;
    const st = sessionAt(t);
    if (fr && fr.replayReady) fr.seekAbs(F.sessionStart + st * 1000);

    const [cx, cy, s] = focusAt(t);
    const vx = Math.min(Math.max(cx - W / 2 / s, 0), W - W / s), vy = Math.min(Math.max(cy - H / 2 / s, 0), H - H / s);
    $("dashwrap").style.transform = `scale(${s}) translate(${-vx}px, ${-vy}px)`;

    // captions
    let ci = 0; while (ci + 1 < CAPS.length && CAPS[ci + 1][0] <= t) ci++;
    const [ca, i, title, sub, pos] = CAPS[ci];
    if (ci !== lastCap) { $("cap-i").textContent = i; $("cap-t").textContent = title; $("cap-s").textContent = sub; lastCap = ci; }
    const cap = $("caption");
    const cs = spring(t - ca - 0.3, 1.8, 0.55);
    const capOut = t > 138.4 ? clamp01((t - 138.4) / 0.4) : 0;
    cap.style.left = pos.includes("l") ? "40px" : "auto"; cap.style.right = pos.includes("r") ? "40px" : "auto";
    cap.style.top = pos.includes("t") ? "40px" : "auto"; cap.style.bottom = pos.includes("b") ? (pos === "br" ? "86px" : "40px") : "auto";
    cap.style.opacity = String(clamp01((t - ca - 0.3) * 4) * (1 - capOut));
    cap.style.transform = `translateY(${(1 - cs) * (pos.includes("t") ? -40 : 40)}px) scale(${0.94 + 0.06 * cs})`;
    const sp = speedAt(t);
    $("speed").innerHTML = `replay of a real testnet run · <b>${sp < 1.05 ? "1×" : sp.toFixed(1) + "×"}</b> · session ${Math.floor(st / 60)}:${String(Math.floor(st % 60)).padStart(2, "0")}`;

    // crash drill
    const kt = $("killterm"), kb = $("killbody");
    const kOn = t >= 86.6 && t < 94.2;
    kt.style.display = kOn ? "block" : "none";
    if (kOn) {
      slideIn(kt, t, 86.6, 0, 60);
      if (t > 93.6) kt.style.opacity = String(1 - (t - 93.6) / 0.6);
      const lines = [
        [86.8, `<span class="dim">vigia pid ${F.killedPid} · writing readings…</span>`],
        [87.6, `<span class="p">$</span> watch for a transaction in flight`],
        [89.5, `<span class="bad">✖ SIGKILL → pid ${F.killedPid}   (${F.killedJob} in flight)</span>`],
        [91.9, `<span class="p">$</span> npm start   <span class="dim"># same database</span>`],
        [92.4, `<span class="warn">↺ pid ${F.restartedPid} · reconciling 1 in-flight tx by hash</span>`],
        [92.9, `<span class="ok">✓ ${F.reconciled.title.replace(/^\S+ /, "")}</span>`],
        [93.2, `<span class="ok">✓ nothing re-sent</span>`],
      ];
      kb.innerHTML = lines.filter(([a]) => t >= a).map(([, l]) => l).join("\n") + (t < 93.2 ? `<span class="cursor" style="opacity:${Math.floor(t * 2.2) % 2}"></span>` : "");
    }
    const down = t >= 89.5 && t < 92;
    $("dimmer").style.opacity = down ? String(0.62 * clamp01((t - 89.5) * 5)) : t >= 92 && t < 92.5 ? String(0.62 * (1 - (t - 92) * 2)) : "0";
    $("flash").style.opacity = t >= 89.5 && t < 90.3 ? String(0.55 * (1 - (t - 89.5) / 0.8)) : "0";
    const ds = $("downstamp");
    ds.style.display = down ? "block" : "none";
    if (down) { const sp2 = spring(t - 89.55, 2.6, 0.35); ds.style.opacity = String(clamp01((t - 89.55) * 8) * (t > 91.6 ? 1 - (t - 91.6) / 0.4 : 1)); ds.style.transform = `translate(-50%,-50%) scale(${lerp(2, 1, sp2)}) rotate(-6deg)`; }

    // upgrade terminal
    const ut = $("upterm");
    const uOn = t >= 114.6 && t < 123.8;
    ut.style.display = uOn ? "block" : "none";
    if (uOn) {
      slideIn(ut, t, 114.6, -80, 0);
      if (t > 123.2) ut.style.opacity = String(1 - (t - 123.2) / 0.6);
      const cmd = "npm run upgrade:v2   # in-place Soroban upgrade";
      const typed = cmd.slice(0, Math.floor(clamp01((t - 115.0) / 1.6) * cmd.length));
      const seen = new Set();
      const out = F.upgradeLines.filter((l) => { const key = l.text; if (seen.has(key)) return false; seen.add(key); return true; })
        .filter((l) => sessionAt(t) >= l.t)
        .map((l) => { const cls = l.text.startsWith("✔") ? "ok" : l.text.startsWith("Warning") ? "warn" : "dim"; return `<span class="${cls}">${esc(l.text.replace(/; proceeding.*$/, ""))}</span>`; });
      $("upbody").innerHTML = `<span class="p">$</span> ${esc(typed)}${t < 116.6 ? `<span class="cursor" style="opacity:${Math.floor(t * 2.2) % 2}"></span>` : ""}\n` + out.join("\n");
    }
    return st;
  }

  // s9 --------------------------------------------------------------
  let apiBuilt = false;
  function buildApi() {
    const h = F.api.health, c = F.api.contract;
    const kv = (k, v) => `  <span class="k">"${k}"</span>: <span class="v">${esc(JSON.stringify(v))}</span>`;
    $("c-health").innerHTML = `{\n${[kv("status", h.status), kv("uptimeSec", h.uptimeSec), kv("contract", { release: h.contract.release, sync: h.contract.sync }), kv("breaker", h.breaker), kv("lagLedgers", h.lagLedgers), kv("queue", h.queue)].join(",\n")}\n}`;
    $("c-contract").innerHTML = `{\n${[kv("resolvedFrom", c.resolvedFrom), kv("contractId", c.contractId.slice(0, 8) + "…" + c.contractId.slice(-4)), kv("release", c.release), kv("wasmHash", c.wasmHash.slice(0, 12) + "…"), kv("sync", c.sync), kv("features", c.features), kv("history", (c.history || []).map((x) => ({ reason: x.reason, wasm: x.wasmHash.slice(0, 8) })))].join(",\n")}\n}`;
    $("c-metrics").innerHTML = F.api.metrics.map((l) => { const [k, v] = l.split(" "); return `<span class="k">${esc(k)}</span> <span class="v">${esc(v)}</span>`; }).join("\n");
    apiBuilt = true;
  }
  function s9(t) {
    const lt = sceneVis("s9", t); if (lt === null) return;
    if (!apiBuilt) buildApi();
    document.querySelectorAll("#s9 .head > *").forEach((m, i) => slideIn(m, lt, 0.2 + i * 0.15, 0, 40));
    document.querySelectorAll("#s9 .card").forEach((c, i) => slideIn(c, lt, 1.2 + i * 1.2, 0, 70));
    document.querySelectorAll("#s9 .key").forEach((k, i) => slideIn(k, lt, 8.4 + i * 0.45, 0, 30));
  }

  // s10 -------------------------------------------------------------
  let outroBuilt = false;
  function s10(t) {
    const lt = sceneVis("s10", t); if (lt === null) return;
    if (!outroBuilt) { $("outro-track").textContent = "VIGIA ✳ BUILT ON STELLAR ✳ RESOLVED FROM DEPLOYMENT ARTIFACTS ✳ IDEMPOTENT WRITES ✳ RETRIES + CIRCUIT BREAKER ✳ CRASH-SAFE ✳ LIVE UPGRADES ✳ ".repeat(6); outroBuilt = true; }
    const wm = document.querySelector("#s10 .wm");
    const s = spring(lt - 0.3, 1.5, 0.5);
    wm.style.transform = `scale(${lerp(0.75, 1, s)})`; wm.style.opacity = String(clamp01((lt - 0.3) * 3));
    const dot = document.querySelector("#s10 .wm .dot");
    const ds = spring(lt - 0.8, 2.6, 0.3);
    dot.style.transform = `translateY(${(1 - ds) * -220}px)`;
    slideIn(document.querySelector("#s10 .line"), lt, 1.4, 0, 30);
    document.querySelectorAll("#s10 .links span").forEach((l, i) => slideIn(l, lt, 2.3 + i * 0.25, 0, 30));
    $("outro-track").style.transform = `translateX(${-lt * 90}px)`;
    const end = clamp01((t - (DURATION - 1.2)) / 1.2);
    $("s10").style.opacity = String(Number($("s10").style.opacity) * (1 - end));
  }

  window.DURATION = DURATION;
  window.FILM_CUES = { sceneStarts: Object.values(SC).map((x) => x[0]).concat([65, 86, 101, 114]), crash: 89.5, upgradeHit: 124.3, s2: 12, s3: 29, s4: 46, s9: 139 };
  window.mapRetries = () => F.retries.map((r) => { for (let i = 1; i < MAP.length; i++) if (r <= MAP[i][1]) { const [a, sa] = MAP[i - 1], [b, sb] = MAP[i]; return lerp(a, b, (r - sa) / (sb - sa)); } return null; }).filter((x) => x !== null && x > 65 && x < 86);
  window.seek = (t) => { s1(t); s2(t); s3(t); dash(t); s9(t); s10(t); };
  window.stageReady = () => { const fr = $("frame").contentWindow; return !!(fr && fr.replayReady) && document.fonts.status === "loaded"; };
})();
