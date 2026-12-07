// Live local weather & air quality view for the expanded island.
// Photorealistic sky hero card + clean matte dark bento layout (no charts/graphics),
// with automatic live weather photography, interactive hourly preview, and city search.

import { State } from "../core/state";
import {
  Weather,
  aqiInfo,
  convertTemp,
  formatTemp,
  formatWeatherLocationSub,
  isHourDaytime,
  resolveDayPhase,
  upcomingHourly,
  upcomingRainPeak,
  uvLevel,
  weatherAdvisory,
  wmoCondition,
  type WeatherAdvisory,
  type WeatherKind,
  type WeatherLocation,
  type WeatherProvider,
  type WeatherSnapshot,
} from "../core/weather";
import { language, t, tl, type Msg } from "../i18n/i18n";
import { clear, h, svg } from "./dom";
import { ICONS } from "./icons";
import type { ViewActions, ViewHost } from "./views";
import { buildMetricIcon, buildMiniWeatherIcon } from "./weather-art";
import {
  WeatherAmbienceAudio,
  WeatherSimulationEngine,
  loadWeatherFxConfig,
  saveWeatherFxConfig,
  type WeatherFxConfig,
  type WeatherFxIntensity,
  type WeatherFxOverride,
} from "./weather-sim";

const SVG_NS = "http://www.w3.org/2000/svg";

function makePinIcon(): SVGSVGElement {
  const el = document.createElementNS(SVG_NS, "svg");
  el.setAttribute("viewBox", "0 0 16 16");
  el.setAttribute("width", "11");
  el.setAttribute("height", "11");
  el.setAttribute("fill", "none");
  el.setAttribute("class", "weather-pin-svg");
  el.innerHTML =
    `<path d="M8 1.5a4.25 4.25 0 0 0-4.25 4.25c0 3.05 4.25 8.75 4.25 8.75s4.25-5.7 4.25-8.75A4.25 4.25 0 0 0 8 1.5Z" stroke="currentColor" stroke-width="1.5"/>` +
    `<circle cx="8" cy="5.75" r="1.4" fill="currentColor"/>`;
  return el;
}

function makeSlidersIcon(): SVGSVGElement {
  const el = document.createElementNS(SVG_NS, "svg");
  el.setAttribute("viewBox", "0 0 16 16");
  el.setAttribute("width", "11");
  el.setAttribute("height", "11");
  el.setAttribute("fill", "none");
  el.innerHTML =
    `<path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>` +
    `<circle cx="5.5" cy="4.5" r="1.4" fill="currentColor"/>` +
    `<circle cx="10.5" cy="8" r="1.4" fill="currentColor"/>` +
    `<circle cx="6.5" cy="11.5" r="1.4" fill="currentColor"/>`;
  return el;
}

function makeGpsIcon(): SVGSVGElement {
  const el = document.createElementNS(SVG_NS, "svg");
  el.setAttribute("viewBox", "0 0 16 16");
  el.setAttribute("width", "12");
  el.setAttribute("height", "12");
  el.setAttribute("fill", "none");
  el.innerHTML =
    `<circle cx="8" cy="8" r="4.5" stroke="currentColor" stroke-width="1.45"/>` +
    `<circle cx="8" cy="8" r="1.5" fill="currentColor"/>` +
    `<path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/>`;
  return el;
}

function formatHourLabel(iso: string): string {
  const idx = iso.indexOf("T");
  return idx >= 0 ? iso.slice(idx + 1, idx + 6) : iso;
}

function formatShortDay(dateIso: string, index: number): string {
  if (index === 0) return t("Today");
  const d = new Date(`${dateIso}T12:00:00`);
  if (Number.isNaN(d.getTime())) return dateIso;
  return new Intl.DateTimeFormat(language() || undefined, { weekday: "short" }).format(d);
}

function formatClockTime(iso?: string | null): string {
  if (!iso) return "--:--";
  const idx = iso.indexOf("T");
  return idx >= 0 ? iso.slice(idx + 1, idx + 6) : iso;
}

function formatAdvisory(adv: WeatherAdvisory): { icon: "rain" | "cloud" | "aqi" | "uv"; text: string; tone: string } {
  switch (adv.kind) {
    case "rain-likely":
      return {
        icon: "rain",
        text: t("Rain likely around {hour} ({prob}%)", { hour: adv.hour, prob: adv.prob }),
        tone: "rain",
      };
    case "rain-clearing":
      return {
        icon: "cloud",
        text: t("Rain may clear around {hour}", { hour: adv.hour }),
        tone: "clear",
      };
    case "rain-ongoing":
      return {
        icon: "rain",
        text: t("Rain continues nearby"),
        tone: "rain",
      };
    case "aqi":
      return {
        icon: "aqi",
        text: t("Air quality alert (AQI {aqi})", { aqi: adv.value }),
        tone: "aqi",
      };
    case "uv":
      return {
        icon: "uv",
        text: t("High UV alert (UV {uv})", { uv: adv.value }),
        tone: "uv",
      };
  }
}

export function buildWeatherView(actions: ViewActions): ViewHost {
  let hoveredHourIdx: number | null = null;
  let lockedHourIdx: number | null = null;
  let showAqiDetail = false;
  let searchOpen = false;
  let fxPanelOpen = false;
  let searchResults: WeatherLocation[] = [];
  let searching = false;
  let searchTimer: number | null = null;
  let reactedCity = "";
  let fxConfig: WeatherFxConfig = loadWeatherFxConfig();

  const simCanvas = h("canvas", { class: "wb-sim-canvas", "aria-hidden": "true" }) as HTMLCanvasElement;
  const ambience = new WeatherAmbienceAudio();
  const sim = new WeatherSimulationEngine(simCanvas, () => ambience.triggerThunder());

  // Authentic 3-layer seamless cloud sprites & fog overlays ported from greywen/web-weather (MIT)
  const cloud1 = h("div", { class: "wb-clouds wb-clouds-1" });
  const cloud2 = h("div", { class: "wb-clouds wb-clouds-2" });
  const cloud3 = h("div", { class: "wb-clouds wb-clouds-3" });
  const cloudsOverlay = h("div", { class: "wb-clouds-overlay", "aria-hidden": "true" }, cloud1, cloud2, cloud3);
  const fogOverlay = h(
    "div",
    { class: "wb-fog-overlay", "aria-hidden": "true" },
    h("div", { class: "wb-fog-tint" }),
    h("div", { class: "wb-fog-depth" }),
    h("div", { class: "wb-fog-layer wb-fog-base" }),
    h("div", { class: "wb-fog-layer wb-fog-smoke" }),
    h("div", { class: "wb-fog-layer wb-fog-smoke wb-fog-smoke--slow" }),
  );
  const cloudAnims: Animation[] = [];
  if (typeof cloud1.animate === "function") {
    const specs: Array<[HTMLElement, number, number]> = [
      [cloud1, 1000, 22000],
      [cloud2, 1000, 16000],
      [cloud3, 1579, 18000],
    ];
    for (const [elNode, dist, dur] of specs) {
      cloudAnims.push(
        elNode.animate(
          [{ backgroundPosition: "0 0" }, { backgroundPosition: `-${dist}px 0` }],
          { duration: dur, iterations: Infinity, easing: "linear" },
        ),
      );
    }
  }

  function syncAtmosphericOverlays(kind: WeatherKind, windKmh: number, active: boolean) {
    const showClouds =
      kind === "partly-cloudy" ||
      kind === "cloudy" ||
      kind === "rain" ||
      kind === "drizzle" ||
      kind === "storm" ||
      kind === "snow";
    const cloudCover =
      kind === "storm"
        ? 0.92
        : kind === "rain" || kind === "cloudy"
          ? 0.78
          : kind === "drizzle" || kind === "snow"
            ? 0.62
            : kind === "partly-cloudy"
              ? 0.45
              : 0;
    cloudsOverlay.style.display = showClouds ? "" : "none";
    cloudsOverlay.style.setProperty("--cloud-opacity", String(cloudCover));

    const speedRate = Math.max(0.35, Math.min(2.2, 0.55 + windKmh / 24)) * (fxConfig.intensity === "low" ? 0.6 : fxConfig.intensity === "rich" ? 1.35 : 1);
    const shouldAnimate = active && fxConfig.intensity !== "off";
    for (const anim of cloudAnims) {
      anim.playbackRate = speedRate;
      if (shouldAnimate && showClouds) anim.play();
      else anim.pause();
    }

    const showFog = kind === "fog";
    fogOverlay.style.display = showFog ? "" : "none";
    fogOverlay.style.setProperty("--fog-density", fxConfig.intensity === "rich" ? "0.78" : fxConfig.intensity === "low" ? "0.42" : "0.6");
    fogOverlay.classList.toggle("paused", !shouldAnimate);
  }

  const shell = h("div", { class: "wb-shell" });
  const bodyEl = h("div", { class: "wb-body" });

  const cityLabel = h("span", { class: "wb-city-name" });
  const cityBtn = h(
    "button",
    {
      type: "button",
      class: "wb-city-btn",
      title: tl("Change city"),
      onclick: (e: Event) => {
        e.stopPropagation();
        actions.blip();
        searchOpen = !searchOpen;
        renderSearch();
        if (searchOpen) {
          actions.holdOpen(true);
          actions.keyboard(true);
          searchInput.focus();
        } else {
          actions.holdOpen(false);
          actions.keyboard(false);
        }
      },
    },
    makePinIcon(),
    cityLabel,
    svg(ICONS.chevronDown, 10, { stroke: 2 }),
  );

  const gpsBtn = h(
    "button",
    {
      type: "button",
      class: "wb-icon-btn",
      title: tl("Detect current location"),
      onclick: async (e: Event) => {
        e.stopPropagation();
        actions.blip();
        const detected = await Weather.detectCurrentLocation();
        if (detected) {
          lockedHourIdx = null;
          hoveredHourIdx = null;
          await Weather.selectLocation(detected);
        }
      },
    },
    makeGpsIcon(),
  );

  const unitBtn = h("button", {
    type: "button",
    class: "wb-unit-btn",
    title: tl("Switch unit"),
    onclick: () => {
      actions.blip();
      Weather.setUnit(Weather.unit === "C" ? "F" : "C");
    },
  });

  const fxBtn = h(
    "button",
    {
      type: "button",
      class: "wb-icon-btn wb-fx-btn",
      title: "Weather Effects",
      onclick: () => {
        actions.blip();
        fxPanelOpen = !fxPanelOpen;
        if (fxPanelOpen && searchOpen) closeSearch();
        renderFxPanel();
      },
    },
    makeSlidersIcon(),
  );

  const refreshBtn = h(
    "button",
    {
      type: "button",
      class: "wb-icon-btn",
      title: tl("Refresh weather"),
      onclick: () => {
        actions.blip();
        lockedHourIdx = null;
        hoveredHourIdx = null;
        void Weather.ensureLoaded(true);
      },
    },
    svg(ICONS.arrowClockwise, 12, { stroke: 1.9 }),
  );

  const searchOverlay = h("div", { class: "weather-search-overlay" });
  const searchInput = h("input", {
    type: "text",
    class: "weather-search-input",
    placeholder: tl("Search city…"),
    autocomplete: "off",
    spellcheck: "false",
  }) as HTMLInputElement;
  const searchList = h("div", { class: "weather-search-results" });
  const autoDetectBtn = h("button", {
    type: "button",
    class: "weather-auto-btn",
    text: tl("Auto-detect"),
    onclick: async () => {
      actions.blip();
      searching = true;
      renderSearch();
      const detected = await Weather.detectCurrentLocation();
      if (detected) {
        closeSearch();
        lockedHourIdx = null;
        hoveredHourIdx = null;
        await Weather.selectLocation(detected);
        return;
      }
      searching = false;
      renderSearch();
    },
  });
  const closeSearchBtn = h(
    "button",
    {
      type: "button",
      class: "weather-icon-btn",
      title: tl("Close"),
      onclick: () => closeSearch(),
    },
    svg(ICONS.xmark, 12),
  );

  searchOverlay.append(
    h("div", { class: "weather-search-bar" }, searchInput, autoDetectBtn, closeSearchBtn),
    searchList,
  );

  // ── Weather Settings & Effects Overlay ──
  const fxOverlay = h("div", { class: "wb-fx-overlay" });
  const fxProviderRow = h("div", { class: "wb-fx-pills" });
  const fxModesRow = h("div", { class: "wb-fx-pills" });
  const fxIntensityRow = h("div", { class: "wb-fx-pills" });
  const fxSoundBtn = h("button", {
    type: "button",
    class: "wb-fx-pill",
    onclick: () => {
      actions.blip();
      fxConfig = { ...fxConfig, sound: !fxConfig.sound };
      saveWeatherFxConfig(fxConfig);
      renderFxPanel();
      sync();
    },
  });
  const fxVolInput = h("input", {
    type: "range",
    class: "wb-fx-vol",
    min: "0",
    max: "100",
    value: String(Math.round(fxConfig.volume * 100)),
  }) as HTMLInputElement;
  fxVolInput.addEventListener("input", () => {
    fxConfig = { ...fxConfig, volume: Math.max(0, Math.min(1, Number(fxVolInput.value) / 100)) };
    saveWeatherFxConfig(fxConfig);
    sync();
  });

  const fxCloseBtn = h(
    "button",
    {
      type: "button",
      class: "wb-icon-btn",
      title: tl("Close"),
      onclick: () => {
        actions.blip();
        fxPanelOpen = false;
        renderFxPanel();
      },
    },
    svg(ICONS.xmark, 11, { stroke: 2 }),
  );

  fxOverlay.append(
    h(
      "div",
      { class: "wb-fx-head" },
      h("span", { class: "wb-fx-title", text: t("Weather") }),
      fxCloseBtn,
    ),
    h("div", { class: "wb-fx-row" }, h("span", { class: "wb-fx-lbl", text: "Source" }), fxProviderRow),
    h("div", { class: "wb-fx-row" }, h("span", { class: "wb-fx-lbl", text: "Scene" }), fxModesRow),
    h("div", { class: "wb-fx-row" }, h("span", { class: "wb-fx-lbl", text: "Intensity" }), fxIntensityRow),
    h(
      "div",
      { class: "wb-fx-row" },
      h("span", { class: "wb-fx-lbl", text: tl("Sound") }),
      h("div", { class: "wb-fx-sound-ctrl" }, fxSoundBtn, fxVolInput),
    ),
  );

  const PROVIDERS: Array<{ id: WeatherProvider; label: () => string }> = [
    { id: "auto", label: () => `${t("Auto")} (BMKG)` },
    { id: "bmkg", label: () => "BMKG" },
    { id: "ecmwf", label: () => "ECMWF" },
  ];

  const FX_MODES: Array<{ id: WeatherFxOverride; label: () => string }> = [
    { id: "auto", label: () => t("Auto") },
    { id: "clear", label: () => t("Clear") },
    { id: "cloudy", label: () => t("Cloudy") },
    { id: "fog", label: () => "Fog" },
    { id: "rain", label: () => t("Rain") },
    { id: "storm", label: () => "Storm" },
    { id: "snow", label: () => t("Snow") },
  ];
  const FX_LEVELS: Array<{ id: WeatherFxIntensity; label: () => string }> = [
    { id: "off", label: () => t("Off") },
    { id: "low", label: () => t("Low") },
    { id: "normal", label: () => t("Normal") },
    { id: "rich", label: () => "Rich" },
  ];

  function renderFxPanel() {
    fxOverlay.classList.toggle("open", fxPanelOpen);
    fxBtn.classList.toggle("on", fxPanelOpen || fxConfig.override !== "auto" || fxConfig.sound);
    if (!fxPanelOpen) return;

    clear(fxProviderRow);
    for (const p of PROVIDERS) {
      fxProviderRow.append(
        h("button", {
          type: "button",
          class: Weather.provider === p.id ? "wb-fx-pill on" : "wb-fx-pill",
          text: p.label(),
          onclick: () => {
            actions.blip();
            Weather.setProvider(p.id);
            renderFxPanel();
          },
        }),
      );
    }

    clear(fxModesRow);
    for (const m of FX_MODES) {
      fxModesRow.append(
        h("button", {
          type: "button",
          class: fxConfig.override === m.id ? "wb-fx-pill on" : "wb-fx-pill",
          text: m.label(),
          onclick: () => {
            actions.blip();
            fxConfig = { ...fxConfig, override: m.id };
            saveWeatherFxConfig(fxConfig);
            renderFxPanel();
            sync();
          },
        }),
      );
    }

    clear(fxIntensityRow);
    for (const lv of FX_LEVELS) {
      fxIntensityRow.append(
        h("button", {
          type: "button",
          class: fxConfig.intensity === lv.id ? "wb-fx-pill on" : "wb-fx-pill",
          text: lv.label(),
          onclick: () => {
            actions.blip();
            fxConfig = { ...fxConfig, intensity: lv.id };
            saveWeatherFxConfig(fxConfig);
            renderFxPanel();
            sync();
          },
        }),
      );
    }

    fxSoundBtn.textContent = fxConfig.sound ? "On" : t("Off");
    fxSoundBtn.classList.toggle("on", fxConfig.sound);
    fxVolInput.value = String(Math.round(fxConfig.volume * 100));
    fxVolInput.disabled = !fxConfig.sound;
  }

  function closeSearch() {
    searchOpen = false;
    searchInput.value = "";
    searchResults = [];
    actions.holdOpen(false);
    actions.keyboard(false);
    renderSearch();
  }

  searchInput.addEventListener("input", () => {
    const q = searchInput.value.trim();
    if (searchTimer != null) window.clearTimeout(searchTimer);
    if (q.length < 2) {
      searchResults = [];
      renderSearch();
      return;
    }
    searching = true;
    renderSearch();
    searchTimer = window.setTimeout(async () => {
      try {
        searchResults = await Weather.searchCities(q);
      } catch {
        searchResults = [];
      } finally {
        searching = false;
        renderSearch();
      }
    }, 280);
  });

  searchInput.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      closeSearch();
    }
  });

  function renderSearch() {
    searchOverlay.classList.toggle("open", searchOpen);
    if (!searchOpen) return;
    clear(searchList);
    if (searching) {
      searchList.append(h("div", { class: "weather-search-empty", text: t("Searching…") }));
      return;
    }
    const q = searchInput.value.trim();
    if (q.length >= 2 && searchResults.length === 0) {
      searchList.append(h("div", { class: "weather-search-empty", text: t("No cities found") }));
      return;
    }
    for (const loc of searchResults) {
      const sub = formatWeatherLocationSub(loc, searchResults);
      const row = h(
        "button",
        {
          type: "button",
          class: "weather-search-item",
          onclick: () => {
            actions.blip();
            closeSearch();
            lockedHourIdx = null;
            hoveredHourIdx = null;
            void Weather.selectLocation(loc);
          },
        },
        h("span", { class: "w-city", text: loc.name }),
        sub ? h("span", { class: "w-region", text: sub }) : null,
      );
      searchList.append(row);
    }
  }

  function renderBody(snap: WeatherSnapshot | null) {
    clear(bodyEl);

    if (!snap && Weather.loading) {
      bodyEl.append(h("div", { class: "weather-empty", text: t("Loading weather…") }));
      return;
    }
    if (!snap) {
      bodyEl.append(
        h(
          "div",
          { class: "weather-empty" },
          h("span", { text: Weather.error ? t("Weather unavailable") : t("No weather data") }),
          h("button", {
            type: "button",
            class: "btn secondary",
            text: tl("Retry"),
            onclick: () => void Weather.ensureLoaded(true),
          }),
        ),
      );
      return;
    }

    const hours = upcomingHourly(snap.hourly, new Date(), 7);
    const previewIdx = hoveredHourIdx ?? lockedHourIdx;
    const previewPt = previewIdx != null && previewIdx < hours.length ? hours[previewIdx] : null;
    const todayRise = snap.daily[0]?.sunrise ?? null;
    const todaySet = snap.daily[0]?.sunset ?? null;

    const activeCode = previewPt ? previewPt.weatherCode : snap.weatherCode;
    const activeIsDay = previewPt ? isHourDaytime(previewPt.time, todayRise, todaySet, snap.isDay) : snap.isDay;
    const activeTempC = previewPt ? previewPt.tempC : snap.tempC;
    const cond = wmoCondition(activeCode, activeIsDay);
    const dayPhase = resolveDayPhase(activeIsDay, todayRise, todaySet, previewPt?.time);
    const effectiveKind: WeatherKind = fxConfig.override === "auto" ? cond.kind : fxConfig.override;

    shell.dataset.mood = effectiveKind === "clear" ? (activeIsDay ? "clear-day" : "clear-night") : effectiveKind;
    shell.dataset.phase = dayPhase;

    const isWeatherActive = State.view === "weather" && State.mode === "expanded";
    sim.setState(
      {
        kind: effectiveKind,
        isDay: activeIsDay,
        dayPhase,
        windKmh: snap.windKmh,
        precipProb: previewPt?.precipProb ?? 0,
      },
      fxConfig.intensity,
    );
    if (isWeatherActive) {
      sim.start(() => State.view === "weather" && State.mode === "expanded");
    } else {
      sim.stop();
    }
    syncAtmosphericOverlays(effectiveKind, snap.windKmh, isWeatherActive);
    ambience.update(fxConfig.sound, fxConfig.volume, effectiveKind, isWeatherActive);

    // ── Left Top: Photographic Hero Card (matching reference) ──────────────
    const mins = Math.max(0, Math.floor((Date.now() / 1000 - snap.fetchedAt) / 60));
    const srcTag = snap.source ? `${snap.source} · ` : "";
    const liveTag = previewPt
      ? h("span", { class: "wb-live-pill preview", text: `${t("Preview")} · ${formatHourLabel(previewPt.time)}` })
      : h("span", { class: "wb-live-pill", text: `${srcTag}${mins < 1 ? t("Live") : `${mins}m`}` });

    const resetNowBtn =
      lockedHourIdx != null
        ? h("button", {
          type: "button",
          class: "wb-reset-btn",
          text: tl("Now"),
          onclick: (e: Event) => {
            e.stopPropagation();
            actions.blip();
            lockedHourIdx = null;
            hoveredHourIdx = null;
            renderBody(snap);
          },
        })
        : null;

    const hiTemp = snap.daily.length > 0 ? `${convertTemp(snap.daily[0].tempMaxC, Weather.unit)}°` : "--";
    const loTemp = snap.daily.length > 0 ? `${convertTemp(snap.daily[0].tempMinC, Weather.unit)}°` : "--";

    const tempBtn = h("button", {
      type: "button",
      class: "wb-hero-temp",
      title: tl("Switch unit"),
      text: formatTemp(activeTempC, Weather.unit),
      onclick: (e: Event) => {
        e.stopPropagation();
        actions.blip();
        Weather.setUnit(Weather.unit === "C" ? "F" : "C");
      },
    });

    const heroSubText = previewPt
      ? `${formatHourLabel(previewPt.time)}${previewPt.precipProb > 0 ? ` · ${previewPt.precipProb}%` : ""}`
      : `${t("Feels like")} ${formatTemp(snap.feelsLikeC, Weather.unit)}`;

    const advisory = weatherAdvisory(snap);
    const rainPeak = upcomingRainPeak(snap, new Date(), 6);
    const heroNote = advisory
      ? (() => {
        const info = formatAdvisory(advisory);
        return h(
          "div",
          { class: `wb-hero-note tone-${info.tone}`, title: info.text },
          h("span", { class: "wb-note-ico" }, buildMetricIcon(info.icon, 11)),
          h("span", { class: "wb-note-txt", text: info.text }),
        );
      })()
      : rainPeak
        ? h(
          "div",
          { class: "wb-hero-note tone-rain", title: tl("Rain chance") },
          h("span", { class: "wb-note-ico" }, buildMetricIcon("rain", 11)),
          h("span", { class: "wb-note-txt", text: `${tl("Rain chance")} ${rainPeak.precipProb}% · ${rainPeak.hour}` }),
        )
        : null;

    const heroCard = h(
      "div",
      {
        class: "wb-hero-card",
        onclick: () => {
          actions.blip();
          sim.triggerBurst();
          actions.emote?.(cond.emote);
        },
      },
      simCanvas,
      cloudsOverlay,
      fogOverlay,
      h("div", { class: "wb-hero-scrim" }),
      h(
        "div",
        { class: "wb-hero-content" },
        h(
          "div",
          { class: "wb-hero-bar" },
          h("div", { class: "wb-hero-loc" }, cityBtn, gpsBtn),
          h("div", { class: "wb-hero-tags" }, resetNowBtn, liveTag),
        ),
        h(
          "div",
          { class: "wb-hero-bottom" },
          h(
            "div",
            { class: "wb-hero-left" },
            tempBtn,
            h(
              "div",
              { class: "wb-hero-meta" },
              h("div", { class: "wb-hero-cond", text: t(cond.label) }),
              h("div", { class: "wb-hero-feels", text: heroSubText }),
              h(
                "div",
                { class: "wb-hl-row" },
                h("span", { class: "wb-hl-pill" }, h("em", { text: "H" }), h("b", { text: hiTemp })),
                h("span", { class: "wb-hl-pill" }, h("em", { text: "L" }), h("b", { text: loTemp })),
              ),
            ),
          ),
          heroNote,
        ),
      ),
    );

    // ── Left Bottom: Clean Hourly Strip Card (No Sparkline Graphic) ────────
    const hourlyGrid = h("div", {
      class: "wb-hourly-grid",
      "aria-label": tl("Hourly"),
      onmouseleave: () => {
        if (hoveredHourIdx != null) {
          hoveredHourIdx = null;
          renderBody(snap);
        }
      },
    });

    for (let i = 0; i < hours.length; i++) {
      const pt = hours[i];
      const tVal = convertTemp(pt.tempC, Weather.unit);
      const ptDay = isHourDaytime(pt.time, todayRise, todaySet, snap.isDay);
      const ptCond = wmoCondition(pt.weatherCode, ptDay);
      const isSelected = previewIdx != null ? i === previewIdx : i === 0;
      const hourText = i === 0 ? t("Now") : formatHourLabel(pt.time).slice(0, 2);

      hourlyGrid.append(
        h(
          "button",
          {
            type: "button",
            class: isSelected ? "wb-hour-col on" : "wb-hour-col",
            title: `${formatHourLabel(pt.time)} · ${t(ptCond.label)} · ${tVal}°`,
            onmouseenter: () => {
              if (hoveredHourIdx !== i) {
                hoveredHourIdx = i;
                renderBody(snap);
              }
            },
            onclick: () => {
              actions.blip();
              lockedHourIdx = lockedHourIdx === i ? null : i;
              hoveredHourIdx = null;
              renderBody(snap);
            },
          },
          h("span", { class: "wb-hour-lbl", text: hourText }),
          pt.precipProb > 0
            ? h("span", { class: "wb-hour-rain", text: `${pt.precipProb}%` })
            : h("span", { class: "wb-hour-rain empty" }),
          h("span", { class: "wb-hour-ico" }, buildMiniWeatherIcon(ptCond.kind, ptDay, 16)),
          h("span", { class: "wb-hour-temp", text: `${tVal}°` }),
        ),
      );
    }

    const hourlyCard = h("div", { class: "wb-card wb-hourly-card" }, hourlyGrid);

    // ── Right Top: Live Conditions Card (Reference Style) ──────────────────
    const aqi = aqiInfo(snap.usAqi);
    const statusPill =
      aqi && snap.usAqi != null
        ? h(
          "button",
          {
            type: "button",
            class: "wb-status-badge",
            style: `--badge-accent:${aqi.color}`,
            title: snap.pm25 != null ? `PM2.5: ${snap.pm25.toFixed(1)}` : "AQI",
            onclick: () => {
              actions.blip();
              showAqiDetail = !showAqiDetail;
              renderBody(snap);
            },
          },
          h("i", { class: "wb-status-dot", style: `background:${aqi.color}` }),
          h("span", {
            text:
              showAqiDetail && snap.pm25 != null
                ? `PM2.5 ${snap.pm25.toFixed(1)}`
                : `AQI ${snap.usAqi} · ${t(aqi.label)}`,
          }),
        )
        : h(
          "span",
          { class: "wb-status-badge" },
          h("span", { text: `UV ${Math.round(snap.uvIndex)} · ${t(uvLevel(snap.uvIndex))}` }),
        );

    const thirdMetric =
      snap.precipitationMm && snap.precipitationMm > 0
        ? { icon: "rain" as const, val: `${snap.precipitationMm.toFixed(1)}mm`, lbl: tl("Precipitation") }
        : snap.uvIndex > 0 || snap.cloudCover == null
          ? { icon: "uv" as const, val: `UV ${Math.round(snap.uvIndex)}`, lbl: tl("UV index") }
          : { icon: "cloud" as const, val: `${snap.cloudCover}%`, lbl: tl("Cloud cover") };

    const makeMetricCol = (icon: "humidity" | "wind" | "uv" | "rain" | "cloud", val: string, lbl: string | Msg) =>
      h(
        "div",
        { class: "wb-metric-col", title: lbl },
        h("div", { class: "wb-metric-val" }, buildMetricIcon(icon, 11), h("span", { text: val })),
        h("div", { class: "wb-metric-lbl", text: lbl }),
      );

    const liveCard = h(
      "div",
      { class: "wb-card wb-live-card" },
      h(
        "div",
        { class: "wb-card-head" },
        h("span", { class: "wb-card-title", text: t("Live") }),
        h("div", { class: "wb-head-acts" }, fxBtn, unitBtn, refreshBtn),
      ),
      h("div", { class: "wb-status-row" }, statusPill),
      h(
        "div",
        { class: "wb-metrics-row" },
        makeMetricCol("humidity", `${snap.humidity}%`, tl("Humidity")),
        makeMetricCol("wind", `${Math.round(snap.windKmh)} km/h`, tl("Wind")),
        makeMetricCol(thirdMetric.icon, thirdMetric.val, thirdMetric.lbl),
      ),
    );

    // ── Right Bottom: 3-Day Daily Mini Cards (Reference Style) ─────────────
    const days = snap.daily.slice(0, 3);
    const dailyCards = h("div", { class: "wb-daily-grid" });
    for (let i = 0; i < days.length; i++) {
      const d = days[i];
      const lo = convertTemp(d.tempMinC, Weather.unit);
      const hi = convertTemp(d.tempMaxC, Weather.unit);
      const c = wmoCondition(d.weatherCode, true);
      dailyCards.append(
        h(
          "div",
          { class: i === 0 ? "wb-day-tile on" : "wb-day-tile", title: t(c.label) },
          h("span", { class: "wb-day-name", text: formatShortDay(d.date, i) }),
          h("span", { class: "wb-day-ico" }, buildMiniWeatherIcon(c.kind, true, 16)),
          h(
            "div",
            { class: "wb-day-temps" },
            h("span", { class: "wb-day-hi", text: `${hi}°` }),
            h("span", { class: "wb-day-lo", text: `${lo}°` }),
          ),
        ),
      );
    }

    const sunInfo =
      days[0]?.sunrise || days[0]?.sunset
        ? h(
          "span",
          { class: "wb-sun-mini" },
          buildMetricIcon("sunrise", 10),
          h("span", { text: formatClockTime(days[0].sunrise) }),
          h("span", { class: "wb-sun-sep", text: "·" }),
          buildMetricIcon("sunset", 10),
          h("span", { text: formatClockTime(days[0].sunset) }),
        )
        : null;

    const dailyCard = h(
      "div",
      { class: "wb-card wb-daily-card" },
      h("div", { class: "wb-card-head" }, h("span", { class: "wb-card-title", text: tl("3-Day") }), sunInfo),
      dailyCards,
    );

    const layout = h(
      "div",
      { class: "wb-bento" },
      h("div", { class: "wb-left" }, heroCard, hourlyCard),
      h("div", { class: "wb-right" }, liveCard, dailyCard),
    );
    bodyEl.append(layout);
  }

  shell.append(bodyEl, searchOverlay, fxOverlay);
  const el = h("div", { class: "view weather" }, shell);

  function sync() {
    const snap = Weather.snapshot;
    const locName = snap?.city ?? Weather.location?.name ?? t("Weather");
    cityLabel.textContent = locName;
    unitBtn.textContent = `°${Weather.unit}`;
    refreshBtn.classList.toggle("spinning", Weather.loading);
    fxBtn.classList.toggle("on", fxPanelOpen || fxConfig.override !== "auto" || fxConfig.sound);
    renderBody(snap);
    if (State.view !== "weather" || State.mode !== "expanded") {
      sim.stop();
      ambience.stop();
      for (const anim of cloudAnims) anim.pause();
      fogOverlay.classList.add("paused");
    }
  }

  Weather.subscribe(() => {
    if (State.view === "weather") sync();
  });

  State.subscribe(() => {
    if (State.view !== "weather" || State.mode !== "expanded") {
      sim.stop();
      ambience.stop();
      for (const anim of cloudAnims) anim.pause();
      fogOverlay.classList.add("paused");
    }
  });

  return {
    el,
    sync() {
      void Weather.ensureLoaded(false);
      sync();
      const snap = Weather.snapshot;
      if (snap && reactedCity !== snap.city) {
        reactedCity = snap.city;
        const cond = wmoCondition(snap.weatherCode, snap.isDay);
        actions.emote?.(cond.emote);
      }
    },
    focus() {
      void Weather.ensureLoaded(false);
    },
  };
}
