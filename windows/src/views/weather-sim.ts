// Authentic 60 FPS Canvas 2D weather renderer + procedural Web Audio ambience
// ported from greywen/web-weather (MIT License):
// - Tapered SoA Float32Array raindrops batched in 3 opacity bins + 2x2 splash pool
// - Optical SunEffect (sun halo + diagonal lens flares + warm bottom glow)
// - Twinkling night stars + moon halo + occasional shooting star
// - Natural sine-swaying snowflakes
// - Procedural fractal branching lightning + sky flash
// Clouds and volumetric fog are rendered via the repo's 3-layer seamless PNG sprites
// (clouds_1/2/3.png, smoke_1.jpg, smoke_2.png) in weather.ts + style.css.

import type { DayPhase, WeatherKind } from "../core/weather";

export type WeatherFxIntensity = "off" | "low" | "normal" | "rich";
export type WeatherFxOverride = "auto" | "clear" | "cloudy" | "fog" | "rain" | "storm" | "snow";

export interface WeatherFxConfig {
  override: WeatherFxOverride;
  intensity: WeatherFxIntensity;
  sound: boolean;
  volume: number; // 0..1
}

export interface WeatherSimScene {
  kind: WeatherKind;
  isDay: boolean;
  dayPhase: DayPhase;
  windKmh: number;
  precipProb: number;
}

const STORAGE_KEY = "airaWeatherFxConfig";

const DEFAULT_CONFIG: WeatherFxConfig = {
  override: "auto",
  intensity: "normal",
  sound: false,
  volume: 0.35,
};

export function loadWeatherFxConfig(): WeatherFxConfig {
  try {
    if (typeof localStorage === "undefined") return { ...DEFAULT_CONFIG };
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_CONFIG };
    const parsed = JSON.parse(raw) as Partial<WeatherFxConfig>;
    const override =
      parsed.override && ["auto", "clear", "cloudy", "fog", "rain", "storm", "snow"].includes(parsed.override)
        ? parsed.override
        : "auto";
    const intensity =
      parsed.intensity && ["off", "low", "normal", "rich"].includes(parsed.intensity) ? parsed.intensity : "normal";
    const sound = typeof parsed.sound === "boolean" ? parsed.sound : false;
    const volume =
      typeof parsed.volume === "number" && Number.isFinite(parsed.volume)
        ? Math.max(0, Math.min(1, parsed.volume))
        : DEFAULT_CONFIG.volume;
    return { override, intensity, sound, volume };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveWeatherFxConfig(cfg: WeatherFxConfig): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    // Ignore storage quota errors.
  }
}

/** Procedural Web Audio weather ambience (rain pink noise, wind filter, storm thunder). */
export class WeatherAmbienceAudio {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private rainGain: GainNode | null = null;
  private windGain: GainNode | null = null;
  private running = false;
  private enabled = false;
  private volume = 0.35;

  private ensureContext(): boolean {
    if (this.ctx) return true;
    const AudioCtx =
      typeof window !== "undefined"
        ? (window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
        : undefined;
    if (!AudioCtx) return false;
    try {
      const ctx = new AudioCtx();
      const master = ctx.createGain();
      master.gain.value = 0;
      master.connect(ctx.destination);

      const sr = ctx.sampleRate;
      const len = sr * 2;
      const buf = ctx.createBuffer(1, len, sr);
      const data = buf.getChannelData(0);
      let b0 = 0;
      let b1 = 0;
      let b2 = 0;
      for (let i = 0; i < len; i++) {
        const white = Math.random() * 2 - 1;
        b0 = 0.997 * b0 + white * 0.029;
        b1 = 0.985 * b1 + white * 0.032;
        b2 = 0.95 * b2 + white * 0.048;
        data[i] = (b0 + b1 + b2 + white * 0.12) * 0.45;
      }

      const rainSrc = ctx.createBufferSource();
      rainSrc.buffer = buf;
      rainSrc.loop = true;
      const rainFilter = ctx.createBiquadFilter();
      rainFilter.type = "bandpass";
      rainFilter.frequency.value = 1450;
      rainFilter.Q.value = 0.65;
      const rainGain = ctx.createGain();
      rainGain.gain.value = 0;
      rainSrc.connect(rainFilter);
      rainFilter.connect(rainGain);
      rainGain.connect(master);
      rainSrc.start();

      const windSrc = ctx.createBufferSource();
      windSrc.buffer = buf;
      windSrc.loop = true;
      const windFilter = ctx.createBiquadFilter();
      windFilter.type = "lowpass";
      windFilter.frequency.value = 340;
      windFilter.Q.value = 1.2;
      const windGain = ctx.createGain();
      windGain.gain.value = 0;
      windSrc.connect(windFilter);
      windFilter.connect(windGain);
      windGain.connect(master);
      windSrc.start();

      this.ctx = ctx;
      this.masterGain = master;
      this.rainGain = rainGain;
      this.windGain = windGain;
      return true;
    } catch {
      return false;
    }
  }

  update(enabled: boolean, volume: number, kind: WeatherKind, activeView: boolean) {
    this.enabled = enabled;
    this.volume = Math.max(0, Math.min(1, volume));
    const shouldPlay = enabled && activeView && this.volume > 0.01;
    if (!shouldPlay) {
      if (this.running && this.ctx && this.masterGain) {
        this.masterGain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.18);
      }
      this.running = false;
      return;
    }
    if (!this.ensureContext() || !this.ctx || !this.masterGain || !this.rainGain || !this.windGain) return;
    if (this.ctx.state === "suspended") void this.ctx.resume();
    this.running = true;

    const now = this.ctx.currentTime;
    const rainAmt = kind === "storm" ? 0.9 : kind === "rain" ? 0.72 : kind === "drizzle" ? 0.42 : 0;
    const windAmt =
      kind === "storm" ? 0.75 : kind === "rain" || kind === "snow" ? 0.48 : kind === "fog" || kind === "cloudy" ? 0.32 : 0.16;

    this.rainGain.gain.setTargetAtTime(rainAmt, now, 0.35);
    this.windGain.gain.setTargetAtTime(windAmt, now, 0.35);
    this.masterGain.gain.setTargetAtTime(this.volume * 0.42, now, 0.25);
  }

  triggerThunder() {
    if (!this.running || !this.enabled || !this.ctx || !this.masterGain) return;
    try {
      const ctx = this.ctx;
      const now = ctx.currentTime;
      const dur = 1.6;
      const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * dur), ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < data.length; i++) {
        const t = i / data.length;
        const env = Math.pow(1 - t, 1.8) * (t < 0.04 ? t / 0.04 : 1);
        data[i] = (Math.random() * 2 - 1) * env;
      }
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const filter = ctx.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.setValueAtTime(190, now);
      filter.frequency.exponentialRampToValueAtTime(52, now + dur);
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(this.volume * 0.55, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + dur);
      src.connect(filter);
      filter.connect(gain);
      gain.connect(ctx.destination);
      src.start(now);
    } catch {
      // Ignore Web Audio errors.
    }
  }

  stop() {
    this.running = false;
    if (this.ctx && this.masterGain) {
      try {
        this.masterGain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.12);
      } catch {
        // Ignore.
      }
    }
  }
}

interface BoltSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  width: number;
}

const SUN_FLARES = [
  { distRatio: -0.2, size: 32, opacity: 0.09, color: "255, 255, 255" },
  { distRatio: 0.4, size: 18, opacity: 0.06, color: "200, 240, 255" },
  { distRatio: 1.0, size: 46, opacity: 0.1, color: "255, 245, 220" },
];

const RAIN_BIN_STYLES = [
  "rgba(180, 200, 235, 0.16)",
  "rgba(190, 212, 242, 0.30)",
  "rgba(205, 226, 252, 0.48)",
];

function skyPalette(scene: WeatherSimScene): [string, string, string] {
  const { kind, isDay, dayPhase } = scene;
  if (kind === "storm") return ["#070b14", "#111827", "#1e293b"];
  if (kind === "rain" || kind === "drizzle") {
    return isDay ? ["#131e31", "#1e324a", "#2b425e"] : ["#080e1a", "#111c30", "#1a2942"];
  }
  if (kind === "fog") {
    return isDay ? ["#222e3e", "#364659", "#4b5e73"] : ["#0f172a", "#1e293b", "#334155"];
  }
  if (kind === "snow") {
    return isDay ? ["#1b2c46", "#2e4669", "#476287"] : ["#0b1424", "#15233c", "#213354"];
  }
  if (kind === "cloudy") {
    return isDay ? ["#1c2a3f", "#2d405a", "#3f5573"] : ["#0c1220", "#172238", "#233352"];
  }
  if (dayPhase === "dawn" || dayPhase === "dusk") {
    return ["#161c36", "#3d2e54", "#8c4d52"];
  }
  if (!isDay) {
    return ["#050914", "#0e1a36", "#1a2f5c"];
  }
  if (kind === "partly-cloudy") {
    return ["#0f3466", "#1e5999", "#3c82c7"];
  }
  return ["#0b3670", "#1a66b3", "#3e97df"];
}

export class WeatherSimulationEngine {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private rafId: number | null = null;
  private lastTs = 0;
  private w = 390;
  private h = 128;
  private dpr = 1;

  private scene: WeatherSimScene = { kind: "clear", isDay: true, dayPhase: "day", windKmh: 6, precipProb: 0 };
  private intensity: WeatherFxIntensity = "normal";
  private onThunder?: () => void;

  // SoA main particle pool
  private count = 0;
  private px = new Float32Array(260);
  private py = new Float32Array(260);
  private pvx = new Float32Array(260);
  private pvy = new Float32Array(260);
  private psize = new Float32Array(260);
  private palpha = new Float32Array(260);
  private pphase = new Float32Array(260);
  private pbin = new Uint8Array(260);

  // SoA splash pool (2x2 batched rects like WeatherCanvas.tsx)
  private readonly maxSplashes = 96;
  private sx = new Float32Array(96);
  private sy = new Float32Array(96);
  private svx = new Float32Array(96);
  private svy = new Float32Array(96);
  private slife = new Float32Array(96);
  private splashCount = 0;

  // Procedural fractal lightning bolt state
  private boltAlpha = 0;
  private nextBoltAt = 0;
  private boltSegments: BoltSegment[] = [];

  // Shooting star state (clear-night)
  private meteorActive = false;
  private meteorX = 0;
  private meteorY = 0;
  private meteorVx = 0;
  private meteorVy = 0;
  private meteorLife = 0;
  private nextMeteorAt = 0;

  constructor(canvas: HTMLCanvasElement, onThunder?: () => void) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.onThunder = onThunder;
    this.reseed();
  }

  setState(scene: WeatherSimScene, intensity: WeatherFxIntensity) {
    const changed =
      this.scene.kind !== scene.kind ||
      this.scene.isDay !== scene.isDay ||
      this.scene.dayPhase !== scene.dayPhase ||
      this.intensity !== intensity;
    this.scene = scene;
    this.intensity = intensity;
    if (changed) {
      this.splashCount = 0;
      this.boltAlpha = 0;
      this.boltSegments = [];
      this.reseed();
      this.resizeIfNeeded();
      this.draw(performance.now());
    }
    if (intensity === "off") {
      this.stop();
      this.resizeIfNeeded();
      this.draw(performance.now());
    }
  }

  triggerBurst() {
    if (this.intensity === "off") return;
    if (this.scene.kind === "storm") {
      this.spawnLightningBolt(performance.now());
      return;
    }
    if (!this.scene.isDay && this.scene.kind === "clear") {
      this.spawnMeteor();
    }
  }

  start(shouldKeepRunning: () => boolean) {
    this.resizeIfNeeded();
    if (this.intensity === "off") {
      this.draw(performance.now());
      return;
    }
    if (this.rafId != null) return;
    this.lastTs = performance.now();
    const tick = (now: number) => {
      if (!shouldKeepRunning() || this.intensity === "off") {
        this.rafId = null;
        if (this.intensity === "off") this.draw(now);
        return;
      }
      const dt = Math.min(0.05, Math.max(0.001, (now - this.lastTs) / 1000));
      this.lastTs = now;
      this.resizeIfNeeded();
      this.step(dt, now);
      this.draw(now);
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  stop() {
    if (this.rafId != null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private resizeIfNeeded() {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.round(rect.width * dpr);
    const ph = Math.round(rect.height * dpr);
    if (this.canvas.width !== pw || this.canvas.height !== ph) {
      this.canvas.width = pw;
      this.canvas.height = ph;
    }
    this.dpr = dpr;
    this.w = rect.width;
    this.h = rect.height;
  }

  private intensityScale(): number {
    return this.intensity === "low" ? 0.55 : this.intensity === "rich" ? 1.45 : 1.0;
  }

  private reseed() {
    const k = this.scene.kind;
    const scale = this.intensityScale();
    let base = 0;
    if (k === "storm") base = 155;
    else if (k === "rain") base = 115;
    else if (k === "drizzle") base = 60;
    else if (k === "snow") base = 84;
    else if (!this.scene.isDay && (k === "clear" || k === "partly-cloudy")) base = 60;
    else base = 0;

    this.count = this.intensity === "off" ? 0 : Math.min(260, Math.round(base * scale));
    for (let i = 0; i < this.count; i++) {
      this.respawn(i, true);
    }
  }

  private respawn(i: number, randomY: boolean) {
    const k = this.scene.kind;
    const wind = Math.max(4, Math.min(45, this.scene.windKmh));
    if (k === "rain" || k === "storm" || k === "drizzle") {
      const speed = k === "storm" ? 440 : k === "rain" ? 340 : 230;
      this.px[i] = Math.random() * (this.w + 90) - 20;
      this.py[i] = randomY ? Math.random() * this.h : -18 - Math.random() * 24;
      this.pvx[i] = -(24 + wind * 2.2);
      this.pvy[i] = speed + Math.random() * 120;
      this.psize[i] = k === "drizzle" ? 9 + Math.random() * 5 : 13 + Math.random() * 11;
      const o = Math.random() * 0.45 + 0.1;
      this.palpha[i] = o;
      this.pbin[i] = o < 0.22 ? 0 : o < 0.36 ? 1 : 2;
      this.pphase[i] = Math.random() * Math.PI * 2;
      return;
    }
    if (k === "snow") {
      this.px[i] = Math.random() * (this.w + 30) - 15;
      this.py[i] = randomY ? Math.random() * this.h : -6 - Math.random() * 16;
      this.pvx[i] = -(8 + wind * 0.45);
      this.pvy[i] = 20 + Math.random() * 32;
      this.psize[i] = 1.0 + Math.random() * 2.2;
      this.palpha[i] = 0.4 + Math.random() * 0.5;
      this.pphase[i] = Math.random() * Math.PI * 2;
      return;
    }
    // Twinkling stars on clear/partly-cloudy nights
    this.px[i] = Math.random() * this.w;
    this.py[i] = Math.random() * (this.h * 0.82);
    this.pvx[i] = 0;
    this.pvy[i] = 0;
    this.psize[i] = 0.65 + Math.random() * 1.4;
    this.palpha[i] = 0.28 + Math.random() * 0.68;
    this.pphase[i] = Math.random() * Math.PI * 2;
  }

  private spawnSplash(x: number) {
    const bursts = Math.floor(Math.random() * 2) + 1;
    for (let b = 0; b < bursts; b++) {
      if (this.splashCount >= this.maxSplashes) return;
      const i = this.splashCount++;
      this.sx[i] = x;
      this.sy[i] = this.h - 2;
      this.svx[i] = (Math.random() - 0.5) * 90;
      this.svy[i] = -(45 + Math.random() * 55);
      this.slife[i] = 1.0;
    }
  }

  private spawnLightningBolt(now: number) {
    const startX = this.w * (0.46 + Math.random() * 0.44);
    const segs: BoltSegment[] = [];
    let cx = startX;
    let cy = 0;
    const steps = 6 + Math.floor(Math.random() * 3);
    const stepY = (this.h * 0.85) / steps;
    for (let s = 0; s < steps; s++) {
      const nx = cx + (Math.random() - 0.5) * 34;
      const ny = cy + stepY * (0.85 + Math.random() * 0.3);
      segs.push({ x1: cx, y1: cy, x2: nx, y2: ny, width: 1.9 - (s / steps) * 0.8 });
      if (s > 0 && s < steps - 1 && Math.random() < 0.58) {
        const bx = nx + (Math.random() < 0.5 ? -1 : 1) * (16 + Math.random() * 20);
        const by = ny + stepY * (0.7 + Math.random() * 0.5);
        segs.push({ x1: nx, y1: ny, x2: bx, y2: by, width: 0.9 });
      }
      cx = nx;
      cy = ny;
    }
    this.boltSegments = segs;
    this.boltAlpha = 0.95;
    this.nextBoltAt = now + 2600 + Math.random() * 4400;
    this.onThunder?.();
  }

  private spawnMeteor() {
    this.meteorActive = true;
    this.meteorX = this.w * (0.45 + Math.random() * 0.45);
    this.meteorY = this.h * (0.06 + Math.random() * 0.25);
    this.meteorVx = -(185 + Math.random() * 90);
    this.meteorVy = 65 + Math.random() * 45;
    this.meteorLife = 0.55;
  }

  private step(dt: number, now: number) {
    const k = this.scene.kind;
    if (k === "storm") {
      if (this.boltAlpha > 0) this.boltAlpha = Math.max(0, this.boltAlpha - dt * 2.9);
      if (this.nextBoltAt === 0) this.nextBoltAt = now + 1200;
      if (now >= this.nextBoltAt) this.spawnLightningBolt(now);
    } else {
      this.boltAlpha = 0;
    }

    if (!this.scene.isDay && k === "clear") {
      if (this.nextMeteorAt === 0) this.nextMeteorAt = now + 3200;
      if (!this.meteorActive && now >= this.nextMeteorAt) {
        this.spawnMeteor();
        this.nextMeteorAt = now + 5500 + Math.random() * 6500;
      }
      if (this.meteorActive) {
        this.meteorX += this.meteorVx * dt;
        this.meteorY += this.meteorVy * dt;
        this.meteorLife -= dt;
        if (this.meteorLife <= 0) this.meteorActive = false;
      }
    } else {
      this.meteorActive = false;
    }

    const groundLevel = this.h - 2;
    for (let i = 0; i < this.count; i++) {
      this.px[i] += this.pvx[i] * dt;
      this.py[i] += this.pvy[i] * dt;

      if (k === "rain" || k === "storm" || k === "drizzle") {
        if (this.py[i] >= groundLevel) {
          if (k !== "drizzle" && Math.random() < 0.35) this.spawnSplash(this.px[i]);
          this.respawn(i, false);
        } else if (this.px[i] < -40) {
          this.px[i] = this.w + 20;
        }
      } else if (k === "snow") {
        this.px[i] += Math.sin(now * 0.0025 + this.pphase[i]) * 18 * dt;
        if (this.py[i] > this.h + 8 || this.px[i] < -20) {
          this.respawn(i, false);
        }
      }
    }

    // Swap-and-pop O(1) splash pool update (ported from WeatherCanvas.tsx)
    let i = 0;
    while (i < this.splashCount) {
      this.svy[i] += 260 * dt;
      this.sx[i] += this.svx[i] * dt;
      this.sy[i] += this.svy[i] * dt;
      this.slife[i] -= dt * 3.0;
      if (this.slife[i] <= 0) {
        const last = this.splashCount - 1;
        if (i < last) {
          this.sx[i] = this.sx[last];
          this.sy[i] = this.sy[last];
          this.svx[i] = this.svx[last];
          this.svy[i] = this.svy[last];
          this.slife[i] = this.slife[last];
        }
        this.splashCount--;
      } else {
        i++;
      }
    }
  }

  private drawSunEffect(ctx: CanvasRenderingContext2D, now: number) {
    const pulse = 0.88 + 0.12 * Math.sin(now * 0.0014);
    const sunX = this.w * 0.82;
    const sunY = this.h * 0.22;
    const cx = this.w * 0.5;
    const cy = this.h * 0.5;

    // 1. Sun halo + crisp solar core
    const halo = ctx.createRadialGradient(sunX, sunY, 2, sunX, sunY, this.w * 0.44);
    halo.addColorStop(0, `rgba(255, 253, 232, ${(0.8 * pulse).toFixed(3)})`);
    halo.addColorStop(0.16, `rgba(253, 224, 71, ${(0.34 * pulse).toFixed(3)})`);
    halo.addColorStop(0.5, `rgba(251, 191, 36, ${(0.1 * pulse).toFixed(3)})`);
    halo.addColorStop(1, "rgba(251, 191, 36, 0)");
    ctx.fillStyle = halo;
    ctx.fillRect(0, 0, this.w, this.h);

    ctx.fillStyle = "rgba(255, 253, 240, 0.94)";
    ctx.beginPath();
    ctx.arc(sunX, sunY, 9.5, 0, Math.PI * 2);
    ctx.fill();

    // 2. Optical diagonal lens flares (ported from SunEffect in WeatherCanvas.tsx)
    const vx = cx - sunX;
    const vy = cy - sunY;
    for (const f of SUN_FLARES) {
      const fx = cx + vx * f.distRatio;
      const fy = cy + vy * f.distRatio;
      const fg = ctx.createRadialGradient(fx, fy, 0, fx, fy, f.size);
      fg.addColorStop(0, `rgba(${f.color}, ${(f.opacity * pulse).toFixed(3)})`);
      fg.addColorStop(1, `rgba(${f.color}, 0)`);
      ctx.fillStyle = fg;
      ctx.beginPath();
      ctx.arc(fx, fy, f.size, 0, Math.PI * 2);
      ctx.fill();
    }

    // 3. Soft warm bottom atmospheric glow
    const bg = ctx.createRadialGradient(sunX, this.h, 0, sunX, this.h, this.w * 0.55);
    bg.addColorStop(0, `rgba(255, 245, 210, ${(0.14 * pulse).toFixed(3)})`);
    bg.addColorStop(1, "rgba(255, 245, 210, 0)");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, this.w, this.h);
  }

  private draw(now: number) {
    const ctx = this.ctx;
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    const k = this.scene.kind;
    const [topCol, midCol, botCol] = skyPalette(this.scene);

    // 1. Sky gradient
    const sky = ctx.createLinearGradient(0, 0, 0, this.h);
    sky.addColorStop(0, topCol);
    sky.addColorStop(0.55, midCol);
    sky.addColorStop(1, botCol);
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, this.w, this.h);

    // 2. SunEffect (daytime) or Moon + stars (nighttime)
    if (this.scene.isDay && (k === "clear" || k === "partly-cloudy")) {
      this.drawSunEffect(ctx, now);
    } else if (!this.scene.isDay && (k === "clear" || k === "partly-cloudy")) {
      const mx = this.w * 0.82;
      const my = this.h * 0.24;
      const halo = ctx.createRadialGradient(mx, my, 4, mx, my, this.w * 0.26);
      halo.addColorStop(0, "rgba(226, 232, 240, 0.32)");
      halo.addColorStop(0.45, "rgba(148, 163, 184, 0.1)");
      halo.addColorStop(1, "rgba(148, 163, 184, 0)");
      ctx.fillStyle = halo;
      ctx.fillRect(0, 0, this.w, this.h);

      ctx.fillStyle = "rgba(241, 245, 249, 0.9)";
      ctx.beginPath();
      ctx.arc(mx, my, 8, 0, Math.PI * 2);
      ctx.fill();

      for (let i = 0; i < this.count; i++) {
        const tw = 0.25 + 0.75 * Math.abs(Math.sin(now * 0.002 + this.pphase[i]));
        ctx.fillStyle = `rgba(248, 250, 252, ${(this.palpha[i] * tw).toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(this.px[i], this.py[i], this.psize[i], 0, Math.PI * 2);
        ctx.fill();
      }
      if (this.meteorActive) {
        const a = Math.min(0.95, this.meteorLife * 1.8);
        const grad = ctx.createLinearGradient(
          this.meteorX,
          this.meteorY,
          this.meteorX - this.meteorVx * 0.14,
          this.meteorY - this.meteorVy * 0.14,
        );
        grad.addColorStop(0, `rgba(255, 255, 255, ${a.toFixed(2)})`);
        grad.addColorStop(1, "rgba(255, 255, 255, 0)");
        ctx.strokeStyle = grad;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(this.meteorX, this.meteorY);
        ctx.lineTo(this.meteorX - this.meteorVx * 0.14, this.meteorY - this.meteorVy * 0.14);
        ctx.stroke();
      }
    }

    // 3. Storm sky flash + fractal branching lightning bolt
    if (this.boltAlpha > 0.01) {
      ctx.fillStyle = `rgba(224, 242, 254, ${(this.boltAlpha * 0.28).toFixed(3)})`;
      ctx.fillRect(0, 0, this.w, this.h);

      ctx.save();
      ctx.lineCap = "round";
      ctx.shadowColor = "rgba(186, 230, 253, 0.95)";
      ctx.shadowBlur = 12;
      for (const seg of this.boltSegments) {
        ctx.strokeStyle = `rgba(240, 249, 255, ${this.boltAlpha.toFixed(3)})`;
        ctx.lineWidth = seg.width;
        ctx.beginPath();
        ctx.moveTo(seg.x1, seg.y1);
        ctx.lineTo(seg.x2, seg.y2);
        ctx.stroke();
      }
      ctx.restore();
    }

    // 4. Tapered raindrops batched into 3 opacity bins + batched 2x2 splashes (ported from WeatherCanvas.tsx)
    if (k === "rain" || k === "storm" || k === "drizzle") {
      const topHalf = 0.28;
      const botHalf = k === "drizzle" ? 0.7 : 1.05;
      for (let b = 0; b < 3; b++) {
        ctx.fillStyle = RAIN_BIN_STYLES[b];
        ctx.beginPath();
        for (let i = 0; i < this.count; i++) {
          if (this.pbin[i] !== b) continue;
          const tx = this.px[i];
          const ty = this.py[i];
          const bx = tx + this.pvx[i] * 0.032;
          const by = ty + this.psize[i];
          ctx.moveTo(tx - topHalf, ty);
          ctx.lineTo(tx + topHalf, ty);
          ctx.lineTo(bx + botHalf, by);
          ctx.lineTo(bx - botHalf, by);
        }
        ctx.fill();
      }
      if (this.splashCount > 0) {
        ctx.fillStyle = "rgba(200, 220, 255, 0.62)";
        ctx.beginPath();
        for (let i = 0; i < this.splashCount; i++) {
          ctx.rect(this.sx[i] - 1, this.sy[i] - 1, 2, 2);
        }
        ctx.fill();
      }
    } else if (k === "snow") {
      for (let i = 0; i < this.count; i++) {
        ctx.fillStyle = `rgba(248, 250, 252, ${this.palpha[i].toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(this.px[i], this.py[i], this.psize[i], 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
}
