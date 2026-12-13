// Luas — live sonification of Dublin tram arrivals.
// Data: RPA Luas forecast API (via server.py proxy). Sound: Web Audio FM. Map: Google Maps (optional).

const $ = (s) => document.querySelector(s);
const CONFIG = window.LUAS_CONFIG || {};
const API = (CONFIG.api || '/api').replace(/\/$/, '');
// When a tram "arrives": 0 = when it shows DUE (default), 1 or 2 = that many minutes out.
// Precedence: ?arriveAt= in the URL, then the on-screen choice (saved), then config.js.
const clampArrive = (v) => { v = parseInt(v, 10); return Number.isNaN(v) ? 0 : Math.max(0, Math.min(2, v)); };
let ARRIVE_AT = clampArrive(
  new URLSearchParams(location.search).get('arriveAt') ?? localStorage.getItem('arriveAt') ?? CONFIG.arriveAt ?? 0);
function setArriveAt(v) {
  ARRIVE_AT = clampArrive(v);
  localStorage.setItem('arriveAt', ARRIVE_AT);
  const u = new URL(location.href);                 // keep a shared URL in sync with the choice
  if (u.searchParams.has('arriveAt')) { u.searchParams.set('arriveAt', ARRIVE_AT); history.replaceState(null, '', u); }
  document.querySelectorAll('#arrive button').forEach((b) => b.setAttribute('aria-pressed', +b.dataset.v === ARRIVE_AT));
}
const rand = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[(Math.random() * arr.length) | 0];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ───────────────────────────── harmony ─────────────────────────────
// D major pentatonic: D E F# A B
const PENTA = [0, 2, 4, 7, 9];
const ROOT = 50; // D3
const mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);
const degToMidi = (base, deg) => base + 12 * Math.floor(deg / 5) + PENTA[((deg % 5) + 5) % 5];

const LINES = {
  red:   { color: [255, 107, 122], base: ROOT,      span: 9, ratio: 1,   index: 1.6, decay: 5.5 },
  green: { color: [95, 224, 164],  base: ROOT + 12, span: 9, ratio: 3,   index: 1.1, decay: 4.5 },
};

// Slow-moving pad clusters, all inside the pentatonic set.
const PAD_CHORDS = [
  [38, 45, 52],      // D A E
  [47, 50, 54],      // B D F#
  [40, 47, 54],      // E B F#
  [45, 52, 59],      // A E B
  [38, 50, 57, 64],  // D D A E
];

// ───────────────────────────── audio ──────────────────────────────
class Engine {
  constructor() { this.ctx = null; this.recent = []; }

  start() {
    const ctx = (this.ctx = new AudioContext({ latencyHint: 'playback' }));

    this.master = ctx.createGain();
    this.master.gain.value = +$('#vol').value;
    const tone = ctx.createBiquadFilter();
    tone.type = 'lowpass'; tone.frequency.value = 7000; tone.Q.value = 0.3;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -20; comp.ratio.value = 3; comp.knee.value = 18;
    comp.attack.value = 0.05; comp.release.value = 0.5;
    this.master.connect(tone).connect(comp).connect(ctx.destination);

    // buses
    this.dry = ctx.createGain(); this.dry.gain.value = 0.55; this.dry.connect(this.master);

    this.revIn = ctx.createGain();
    const conv = ctx.createConvolver(); conv.buffer = this.impulse(7.5, 2.6);
    const revOut = ctx.createGain(); revOut.gain.value = 0.9;
    this.revIn.connect(conv).connect(revOut).connect(this.master);

    // stereo dual delay with darkening feedback
    this.dlyIn = ctx.createGain();
    const merger = ctx.createChannelMerger(2);
    [[0.74, 0], [1.11, 1]].forEach(([time, ch]) => {
      const d = ctx.createDelay(3); d.delayTime.value = time;
      const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 2400;
      const fb = ctx.createGain(); fb.gain.value = 0.42;
      this.dlyIn.connect(d); d.connect(lp).connect(fb).connect(d);
      d.connect(merger, 0, ch);
    });
    const dlyOut = ctx.createGain(); dlyOut.gain.value = 0.35;
    merger.connect(dlyOut); dlyOut.connect(this.master); dlyOut.connect(this.revIn);

    this.padBus = ctx.createGain(); this.padBus.gain.value = 0.6;
    const padLp = ctx.createBiquadFilter(); padLp.type = 'lowpass'; padLp.frequency.value = 1200;
    this.padBus.connect(padLp); padLp.connect(this.master); padLp.connect(this.revIn);

    this.padLoop();
  }

  impulse(seconds, decay) {
    const { ctx } = this, rate = ctx.sampleRate, len = (rate * seconds) | 0;
    const buf = ctx.createBuffer(2, len, rate);
    for (let c = 0; c < 2; c++) {
      const data = buf.getChannelData(c);
      let lp = 0;
      for (let i = 0; i < len; i++) {
        const t = i / len;
        const k = 0.6 - 0.5 * t; // tail gets darker
        lp += k * ((Math.random() * 2 - 1) - lp);
        data[i] = lp * Math.pow(1 - t, decay) * (i < rate * 0.02 ? i / (rate * 0.02) : 1);
      }
    }
    return buf;
  }

  setVolume(v) { this.ctx && this.master.gain.setTargetAtTime(v, this.ctx.currentTime, 0.1); }

  // A soft FM bell. freq in Hz, pan -1..1, vel 0..1
  bell(freq, pan, vel, line, when = 0) {
    const { ctx } = this;
    const L = LINES[line];
    const t = ctx.currentTime + 0.03 + when;
    const dur = L.decay;

    // density-aware gain so busy moments don't pile up
    const now = ctx.currentTime;
    this.recent = this.recent.filter((x) => now - x < 4);
    this.recent.push(now);
    const amp = vel * 0.22 / Math.sqrt(1 + this.recent.length * 0.35);

    const env = ctx.createGain();
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(amp, t + 0.025);
    env.gain.setTargetAtTime(0, t + 0.03, dur / 4.5);

    const p = ctx.createStereoPanner(); p.pan.value = Math.max(-0.9, Math.min(0.9, pan));
    env.connect(p);
    const sendDry = ctx.createGain(); sendDry.gain.value = 1;
    const sendRev = ctx.createGain(); sendRev.gain.value = 0.7;
    const sendDly = ctx.createGain(); sendDly.gain.value = 0.45;
    p.connect(sendDry).connect(this.dry);
    p.connect(sendRev).connect(this.revIn);
    p.connect(sendDly).connect(this.dlyIn);

    // modulator: index decays fast → bright strike melting into a pure tone
    const mod = ctx.createOscillator(); mod.frequency.value = freq * L.ratio;
    const modAmt = ctx.createGain();
    modAmt.gain.setValueAtTime(freq * L.index, t);
    modAmt.gain.setTargetAtTime(freq * 0.04, t, 0.35);
    mod.connect(modAmt);

    const oscs = [mod];
    [[1, 1], [1.0035, 0.5], [0.9968, 0.35]].forEach(([detune, g]) => {
      const c = ctx.createOscillator(); c.frequency.value = freq * detune;
      modAmt.connect(c.frequency);
      const cg = ctx.createGain(); cg.gain.value = g;
      c.connect(cg).connect(env);
      oscs.push(c);
    });
    // a quiet octave-down body for warmth
    const sub = ctx.createOscillator(); sub.frequency.value = freq / 2;
    const sg = ctx.createGain(); sg.gain.value = line === 'red' ? 0.25 : 0.12;
    sub.connect(sg).connect(env); oscs.push(sub);

    const end = t + dur + 0.5;
    oscs.forEach((o) => { o.start(t); o.stop(end); });
    oscs[oscs.length - 1].onended = () => env.disconnect();
  }

  // Long overlapping pad voices that cross-fade between pentatonic clusters
  padVoice(midi, len, level) {
    const { ctx } = this, t = ctx.currentTime + 0.05, f = mtof(midi);
    const att = len * 0.4, rel = len * 0.45;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(level, t + att);
    g.gain.setValueAtTime(level, t + len - rel);
    g.gain.linearRampToValueAtTime(0, t + len);
    const p = ctx.createStereoPanner(); p.pan.value = rand(-0.6, 0.6);
    g.connect(p).connect(this.padBus);

    const mod = ctx.createOscillator(); mod.frequency.value = f * 2;
    const idx = ctx.createGain(); idx.gain.value = f * 0.35;
    const lfo = ctx.createOscillator(); lfo.frequency.value = rand(0.03, 0.09);
    const lfoAmt = ctx.createGain(); lfoAmt.gain.value = f * 0.3;
    lfo.connect(lfoAmt).connect(idx.gain);
    mod.connect(idx);
    const oscs = [mod, lfo];
    [0.998, 1.002].forEach((d) => {
      const c = ctx.createOscillator(); c.frequency.value = f * d;
      idx.connect(c.frequency); c.connect(g); oscs.push(c);
    });
    oscs.forEach((o) => { o.start(t); o.stop(t + len + 0.2); });
    oscs[oscs.length - 1].onended = () => g.disconnect();
  }

  async padLoop() {
    let chord = PAD_CHORDS[0];
    for (;;) {
      const activity = Math.min(1, network.approaching / 25);
      const level = 0.022 + 0.022 * activity;
      chord.forEach((m) => this.padVoice(m, rand(26, 34), level / Math.sqrt(chord.length / 3)));
      await sleep(rand(13000, 17000));
      let next; do { next = pick(PAD_CHORDS); } while (next === chord);
      chord = next;
    }
  }
}

// ───────────────────────────── data ───────────────────────────────
const stops = [];          // {abv, name, lat, lng, line, idx, parent, next:{Inbound,Outbound}, glow}
const network = { approaching: 0, polled: new Set() };
const state = new Map();   // "ABV|dir" -> {prev, timer}
const lastArrival = new Map();

async function loadStops() {
  const xml = new DOMParser().parseFromString(await (await fetch(API + '/list')).text(), 'text/xml');
  for (const lineEl of xml.querySelectorAll('line')) {
    const line = /red/i.test(lineEl.getAttribute('name')) ? 'red' : 'green';
    const els = [...lineEl.querySelectorAll('stop')];
    const list = els.map((el, idx) => ({
      abv: el.getAttribute('abrev'), name: el.textContent.trim(),
      lat: +el.getAttribute('lat'), lng: +el.getAttribute('long'),
      line, idx, n: els.length, next: {}, glow: 0,
    }));
    // connect each stop to its nearest predecessor → handles the Saggart branch & split city stops
    list.forEach((s, i) => {
      let best = null, bd = Infinity;
      for (let j = 0; j < i; j++) {
        const d = (list[j].lat - s.lat) ** 2 + ((list[j].lng - s.lng) * 0.6) ** 2;
        if (d < bd) { bd = d; best = list[j]; }
      }
      s.parent = best;
      s.deg = Math.round((s.idx / (s.n - 1)) * LINES[line].span);
      s.midi = degToMidi(LINES[line].base, s.deg);
    });
    stops.push(...list);
  }
  const lngs = stops.map((s) => s.lng);
  const [minLng, maxLng] = [Math.min(...lngs), Math.max(...lngs)];
  stops.forEach((s) => { s.pan = ((s.lng - minLng) / (maxLng - minLng)) * 2 - 1; });
}

function parseForecast(text) {
  const xml = new DOMParser().parseFromString(text, 'text/xml');
  const out = {};
  for (const d of xml.querySelectorAll('direction')) {
    const trams = [];
    for (const t of d.querySelectorAll('tram')) {
      const raw = (t.getAttribute('dueMins') || '').trim().toUpperCase();
      const mins = raw === 'DUE' ? 0 : parseInt(raw, 10);
      if (!Number.isNaN(mins)) trams.push({ mins, dest: t.getAttribute('destination') });
    }
    trams.sort((a, b) => a.mins - b.mins);
    out[d.getAttribute('name')] = trams;
  }
  return out;
}

function onForecast(stop, dir, trams) {
  const key = stop.abv + '|' + dir;
  const st = state.get(key) || { prev: null, timer: null, armedAt: 0 };
  const first = trams.length ? trams[0].mins : null;
  const dest = trams[0]?.dest;
  const now = Date.now();

  const A = ARRIVE_AT;
  // Only a tram we've watched genuinely count down may "arrive". Parked trams at
  // termini/depots overnight show static or flickering values (stuck at 1, or
  // DUE ↔ no forecast) and must never ring.
  if (first !== null && st.prev !== null && first > A && first < st.prev && st.prev <= 12) {
    st.armedAt = now;                                                          // real countdown seen
  }
  if (st.armedAt && now - st.armedAt > 12 * 60000) st.armedAt = 0;              // stale — stopped counting

  let arrived = false;
  if (st.armedAt) {
    if (first !== null && first <= A && (st.prev === null || st.prev > A)) arrived = true; // just crossed the threshold
    else if (st.prev !== null && st.prev <= A + 1 && (first === null || first > st.prev + 1)) arrived = true; // slipped past between polls
  }

  if (st.armedAt && first === A + 1 && st.prev > A + 1 && !st.timer) {
    // a minute short of the threshold — expect it to cross before the next poll comes round
    st.timer = setTimeout(() => {
      st.timer = null;
      if (st.armedAt) { st.armedAt = 0; arrive(stop, dir, dest); }
    }, rand(30000, 60000));
  } else if (st.timer && (first === null || first > A + 1)) {
    clearTimeout(st.timer); st.timer = null;                                   // delayed or vanished
  }
  if (arrived) { st.armedAt = 0; arrive(stop, dir, dest, rand(0, 3500)); }

  st.prev = first;
  state.set(key, st);
  stop.next[dir] = first;
}

function arrive(stop, dir, dest, delay = 0) {
  const key = stop.abv + '|' + dir;
  const now = Date.now();
  if (now - (lastArrival.get(key) || -1e9) < 80000) return;
  lastArrival.set(key, now + delay);
  setTimeout(() => {
    if (!running) return;
    const outbound = dir === 'Outbound';
    // Outbound trams sometimes ring a pentatonic step higher; little generative variation
    const base = LINES[stop.line].base;
    const deg = stop.deg + (outbound && Math.random() < 0.35 ? 1 : 0);
    engine.bell(mtof(degToMidi(base, deg)), stop.pan, rand(0.55, 0.9), stop.line);
    if (Math.random() < 0.22) {
      // occasional quiet answering note a few scale steps up, panned across
      const echo = degToMidi(base, deg + pick([2, 3, 5]));
      engine.bell(mtof(echo), -stop.pan * 0.6, rand(0.2, 0.35), stop.line, rand(0.4, 1.6));
    }
    spawnOrb(stop, outbound);
    logArrival(stop, dest);
  }, delay);
}

async function pollLoop() {
  for (;;) {
    const order = [...stops].sort(() => Math.random() - 0.5);
    for (const s of order) {
      if (!running) { await sleep(500); continue; }
      fetch(API + '/forecast?stop=' + s.abv)
        .then((r) => (r.ok ? r.text() : Promise.reject(r.status)))
        .then((txt) => {
          const f = parseForecast(txt);
          for (const dir of Object.keys(f)) onForecast(s, dir, f[dir]);
          network.polled.add(s.abv);
        })
        .catch(() => {});
      await sleep(420);
    }
    network.approaching = stops.reduce(
      (n, s) => n + Object.values(s.next).filter((m) => m !== null && m <= 2).length, 0);
  }
}

// ───────────────────────────── map ────────────────────────────────
let project = null; // (lat, lng) -> {x, y} in CSS pixels

const MAP_STYLE = [
  { elementType: 'geometry', stylers: [{ color: '#0b0f16' }] },
  { elementType: 'labels.text.fill', stylers: [{ color: '#4b5566' }] },
  { elementType: 'labels.text.stroke', stylers: [{ color: '#07090d' }] },
  { featureType: 'administrative', elementType: 'geometry', stylers: [{ visibility: 'off' }] },
  { featureType: 'poi', stylers: [{ visibility: 'off' }] },
  { featureType: 'transit', stylers: [{ visibility: 'off' }] },
  { featureType: 'road', elementType: 'geometry', stylers: [{ color: '#151b25' }] },
  { featureType: 'road', elementType: 'labels', stylers: [{ visibility: 'off' }] },
  { featureType: 'road.highway', elementType: 'geometry', stylers: [{ color: '#1a2130' }] },
  { featureType: 'water', elementType: 'geometry', stylers: [{ color: '#060a12' }] },
  { featureType: 'landscape.natural', elementType: 'geometry', stylers: [{ color: '#0a0e14' }] },
];

async function findMapsKey() {
  const qs = new URLSearchParams(location.search).get('key');
  if (qs) { localStorage.setItem('gmapsKey', qs); return qs; }
  if (CONFIG.mapsKey) return CONFIG.mapsKey;   // config.js beats anything saved in the browser
  const stored = localStorage.getItem('gmapsKey');
  if (stored) return stored;
  try { return (await (await fetch(API + '/config')).json()).mapsKey || ''; } catch { return ''; }
}

function useFallbackMap() {
  $('#map').innerHTML = '';
  const lats = stops.map((s) => s.lat), lngs = stops.map((s) => s.lng);
  const merc = (lat) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
  const [y0, y1] = [merc(Math.min(...lats)), merc(Math.max(...lats))];
  const [x0, x1] = [Math.min(...lngs) * Math.PI / 180, Math.max(...lngs) * Math.PI / 180];
  project = (lat, lng) => {
    const W = innerWidth, H = innerHeight, pad = 90;
    const sc = Math.min((W - pad * 2) / (x1 - x0), (H - pad * 2) / (y1 - y0));
    const cx = W / 2 - ((x0 + x1) / 2) * sc, cy = H / 2 + ((y0 + y1) / 2) * sc;
    return { x: cx + (lng * Math.PI / 180) * sc, y: cy - merc(lat) * sc };
  };
}

// Google reports key problems only via console.error (e.g. RefererNotAllowedMapError),
// so watch for those and surface them on screen.
let mapError = '';
function showMapError(msg) {
  mapError = msg;
  console.warn('[luas] map unavailable:', msg);
}
const origError = console.error.bind(console);
console.error = (...args) => {
  const m = String(args[0] ?? '').match(/(\w+MapError)/);
  if (m) showMapError(m[1]);
  origError(...args);
};

function loadGoogleMaps(key) {
  return new Promise((resolve, reject) => {
    window.gm_authFailure = () => reject(new Error(mapError || 'Google Maps auth failed'));
    window.__gmapsReady = resolve;
    const s = document.createElement('script');
    s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&callback=__gmapsReady&v=weekly`;
    s.async = true;
    s.onerror = () => reject(new Error('Maps script blocked or offline'));
    document.head.appendChild(s);
    setTimeout(() => reject(new Error('Maps script timed out')), 15000);
  });
}

async function setupMap(key) {
  if (!key) return useFallbackMap();
  try {
    await loadGoogleMaps(key);
  } catch (e) {
    showMapError(mapError || e.message); return useFallbackMap();
  }
  const g = google.maps;
  const map = new g.Map($('#map'), {
    center: { lat: 53.322, lng: -6.265 }, zoom: 12, styles: MAP_STYLE,
    disableDefaultUI: true, zoomControl: true, zoomControlOptions: { position: g.ControlPosition.RIGHT_TOP }, backgroundColor: '#07090d', gestureHandling: 'greedy',
    clickableIcons: false,
  });
  const b = new g.LatLngBounds(); stops.forEach((s) => b.extend(s));
  map.fitBounds(b, 60);
  const ov = new g.OverlayView();
  ov.onAdd = ov.draw = ov.onRemove = () => {};
  ov.setMap(map);
  const ll = new Map(stops.map((s) => [s, new g.LatLng(s.lat, s.lng)]));
  const fallback = project;
  // if auth fails after load, Google calls gm_authFailure later
  window.gm_authFailure = () => { showMapError(mapError || 'Google Maps auth failed'); useFallbackMap(); };
  project = (lat, lng, s) => {
    const proj = ov.getProjection();
    if (!proj) return fallback ? fallback(lat, lng) : { x: -999, y: -999 };
    const p = proj.fromLatLngToContainerPixel(ll.get(s) || new g.LatLng(lat, lng));
    return { x: p.x, y: p.y };
  };
}

// ───────────────────────────── visuals ────────────────────────────
const canvas = $('#fx'), g2 = canvas.getContext('2d');
const orbs = [];
let dpr = 1;

function resize() {
  dpr = Math.min(2, devicePixelRatio || 1);
  canvas.width = innerWidth * dpr; canvas.height = innerHeight * dpr;
  canvas.style.width = innerWidth + 'px'; canvas.style.height = innerHeight + 'px';
}
addEventListener('resize', resize); resize();

function spawnOrb(stop, outbound) {
  orbs.push({ stop, t0: performance.now(), outbound });
  stop.glow = 1;
}

const rgba = ([r, gg, b], a) => `rgba(${r},${gg},${b},${a})`;

function frame(now) {
  requestAnimationFrame(frame);
  g2.setTransform(dpr, 0, 0, dpr, 0, 0);
  g2.clearRect(0, 0, innerWidth, innerHeight);
  if (!project || !stops.length) return;

  const pts = new Map(stops.map((s) => [s, project(s.lat, s.lng, s)]));
  g2.globalCompositeOperation = 'lighter';

  // lines: soft wide halo + thin core
  for (const [w, a] of [[7, 0.05], [2, 0.32]]) {
    g2.lineWidth = w; g2.lineCap = 'round';
    for (const s of stops) {
      if (!s.parent) continue;
      const p = pts.get(s), q = pts.get(s.parent);
      g2.strokeStyle = rgba(LINES[s.line].color, a);
      g2.beginPath(); g2.moveTo(q.x, q.y); g2.lineTo(p.x, p.y); g2.stroke();
    }
  }

  // stops: breathe brighter as a tram draws near
  const breath = 0.5 + 0.5 * Math.sin(now / 1400);
  for (const s of stops) {
    const p = pts.get(s), col = LINES[s.line].color;
    const mins = Object.values(s.next).filter((m) => m !== null);
    const near = mins.length ? Math.max(0, 1 - Math.min(...mins) / 6) : 0;
    s.glow *= 0.985;
    const halo = 4 + near * (6 + 3 * breath) + s.glow * 10;
    const grd = g2.createRadialGradient(p.x, p.y, 0, p.x, p.y, halo);
    grd.addColorStop(0, rgba(col, 0.25 + near * 0.35));
    grd.addColorStop(1, rgba(col, 0));
    g2.fillStyle = grd; g2.beginPath(); g2.arc(p.x, p.y, halo, 0, 7); g2.fill();
    g2.fillStyle = rgba(col, 0.55 + near * 0.4);
    g2.beginPath(); g2.arc(p.x, p.y, 1.8, 0, 7); g2.fill();
  }

  // arrival orbs
  for (let i = orbs.length - 1; i >= 0; i--) {
    const o = orbs[i], age = (now - o.t0) / 1000;
    if (age > 6.5) { orbs.splice(i, 1); continue; }
    const p = pts.get(o.stop), col = LINES[o.stop.line].color;
    const white = [255, 250, 240];

    // bloom
    const R = 14 + 46 * (1 - Math.exp(-age * 1.6));
    const fade = Math.exp(-age * 0.75);
    let grd = g2.createRadialGradient(p.x, p.y, 0, p.x, p.y, R);
    grd.addColorStop(0, rgba(col, 0.55 * fade));
    grd.addColorStop(0.35, rgba(col, 0.18 * fade));
    grd.addColorStop(1, rgba(col, 0));
    g2.fillStyle = grd; g2.beginPath(); g2.arc(p.x, p.y, R, 0, 7); g2.fill();

    // ripples (the "ping")
    for (let k = 0; k < 3; k++) {
      const a = age - k * 0.35;
      if (a < 0) continue;
      const rr = 6 + a * 34;
      const al = Math.max(0, 0.55 * (1 - a / 3.2)) * (1 - k * 0.25);
      if (al <= 0) continue;
      g2.strokeStyle = rgba(k === 0 ? white : col, al);
      g2.lineWidth = 1.2;
      g2.beginPath(); g2.arc(p.x, p.y, rr, 0, 7); g2.stroke();
    }

    // core
    const cr = 3 + 3 * Math.exp(-age * 3);
    grd = g2.createRadialGradient(p.x, p.y, 0, p.x, p.y, cr * 3);
    grd.addColorStop(0, rgba(white, 0.95 * fade));
    grd.addColorStop(0.4, rgba(col, 0.7 * fade));
    grd.addColorStop(1, rgba(col, 0));
    g2.fillStyle = grd; g2.beginPath(); g2.arc(p.x, p.y, cr * 3, 0, 7); g2.fill();

    // label
    const la = Math.min(1, age * 3) * Math.max(0, 1 - age / 5);
    g2.globalCompositeOperation = 'source-over';
    g2.font = '300 12px ui-sans-serif, -apple-system, Helvetica, sans-serif';
    g2.fillStyle = `rgba(232,236,242,${0.85 * la})`;
    g2.shadowColor = 'rgba(0,0,0,.9)'; g2.shadowBlur = 6;
    g2.fillText(o.stop.name, p.x + 12, p.y - 10 - age * 3);
    g2.shadowBlur = 0;
    g2.globalCompositeOperation = 'lighter';
  }
  g2.globalCompositeOperation = 'source-over';
}

// ───────────────────────────── UI ─────────────────────────────────
const engine = new Engine();
let running = false;

function logArrival(stop, dest) {
  const li = document.createElement('li');
  const t = new Date().toLocaleTimeString('en-IE', { hour: '2-digit', minute: '2-digit' });
  const c = stop.line === 'red' ? 'var(--red)' : 'var(--green)';
  li.innerHTML = `<i class="dot" style="background:${c}"></i>${t} &nbsp;<b></b>${dest ? ' → ' : ''}<span></span>`;
  li.querySelector('b').textContent = stop.name;
  li.querySelector('span').textContent = dest || '';
  const log = $('#log');
  log.prepend(li);
  [...log.children].forEach((el, i) => { el.style.opacity = Math.max(0, 1 - i * 0.12); });
  while (log.children.length > 9) log.lastChild.remove();
}

function updateStatus() {
  const t = new Date().toLocaleTimeString('en-IE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  $('#status').textContent =
    `${t} · ${network.polled.size}/${stops.length} stops listening · ${network.approaching} trams ≤2 min away` +
    (mapError ? ` · map: ${mapError}` : '');
}

async function main() {
  try {
    await loadStops();
  } catch (e) {
    $('#go').textContent = 'could not reach the Luas API — check the API proxy (server.py or worker)';
    return;
  }
  const key = await findMapsKey();
  if (!key) $('#keyBox').hidden = false;
  await setupMap(key);
  requestAnimationFrame(frame);
  setInterval(updateStatus, 1000);

  $('#keyInput').addEventListener('change', (e) => {
    const k = e.target.value.trim();
    if (k) { localStorage.setItem('gmapsKey', k); location.reload(); }
  });

  const go = $('#go');
  go.disabled = false; go.textContent = 'begin listening';
  go.onclick = () => {
    engine.start();
    running = true;
    $('#start').classList.add('gone');
    pollLoop();
  };
  $('#vol').oninput = (e) => engine.setVolume(+e.target.value);
  setArriveAt(ARRIVE_AT);
  $('#arrive').onclick = (e) => { const b = e.target.closest('button'); if (b) setArriveAt(b.dataset.v); };
  $('#mute').onclick = async () => {
    if (!engine.ctx) return;
    running = !running;
    if (running) await engine.ctx.resume(); else await engine.ctx.suspend();
    $('#mute').textContent = running ? 'pause' : 'resume';
  };
}

main();
