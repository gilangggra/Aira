// Airadoro card and pill — DOM ports of AiradoroCardView and AiradoroPill (AiradoroViews.swift).
// Zero-CPU when closed; only updates while expanded on screen.

import { h, dot, svg, clear } from "./dom";
import { ICONS } from "./icons";
import { Airadoro } from "../island/airadoro";
import {
  AIRADORO_STORAGE_WORK,
  AiradoroEngine,
  DEFAULT_WORK_MINUTES,
  getAiradoroConfig,
  loadStoredMinutes,
  saveStoredMinutes,
} from "../core/airadoro";
import { State, type AgentTask, type PillBadge } from "../core/state";
import { createMiniBot } from "../mochi/minibots";
import { t, tl } from "../i18n/i18n";
import type { ViewActions, ViewHost } from "./views";

const ACCENT_COLOR = "#E5E5EA";

function lighter(hex: string, amount: number): string {
  const v = parseInt(hex.replace("#", ""), 16);
  const c = [(v >> 16) & 255, (v >> 8) & 255, v & 255].map((x) =>
    Math.min(255, Math.round(x + amount * 255)),
  );
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

// ── Pill (overview right column) ──────────────────────────────────────────────

export interface AiradoroPillHost {
  el: HTMLElement;
  sync(): void;
}

export function buildAiradoroPill(task: AgentTask, onTap: () => void): AiradoroPillHost {
  const color = task.color || ACCENT_COLOR;
  const mini = createMiniBot(task, 24, () => false);
  const label = h("span", { class: "lbl", text: "Airadoro" });
  label.style.fontVariantNumeric = "tabular-nums";

  const pill = h("div", { class: "pill airadoro-pill", onclick: onTap }, mini, label);
  pill.style.borderColor = `${color}24`;

  let badgeEl: HTMLElement | null = null;
  let shownBadge: PillBadge | null = null;

  const sync = () => {
    const text = Airadoro.pillLabel();
    if (label.textContent !== text) label.textContent = text;

    const currentTask = State.tasks.find((t) => t.id === task.id);
    const badge = currentTask?.pillBadge ?? null;
    if (badge !== shownBadge) {
      shownBadge = badge;
      if (badgeEl) {
        badgeEl.remove();
        badgeEl = null;
      }
      if (badge) {
        const colors = { approval: "#F5A524", finished: "#22C55E", error: "#F4505E" } as const;
        const icons = { approval: ICONS.bang, finished: ICONS.check, error: ICONS.xmark } as const;
        const inner = h("i", { style: `background:${colors[badge]}` },
          svg(icons[badge], 6, { stroke: badge === "finished" ? 3 : 0 }),
        );
        badgeEl = h("div", { class: "pill-badge" }, inner);
        badgeEl.style.boxShadow = `0 0 4px ${colors[badge]}99`;
        pill.append(badgeEl);
      }
    }
  };

  pill.addEventListener("mouseenter", () => {
    pill.style.background = `${color}2e`;
    pill.style.borderColor = `${color}8c`;
    pill.style.boxShadow = `0 2px 10px ${color}59`;
    label.style.color = lighter(color, 0.3);
    sync();
  });

  pill.addEventListener("mouseleave", () => {
    pill.style.background = "";
    pill.style.borderColor = `${color}24`;
    pill.style.boxShadow = "";
    label.style.color = "";
    sync();
  });

  sync();
  return { el: pill, sync };
}

// ── Card (overview left card) ─────────────────────────────────────────────────

export interface AiradoroCardHost {
  el: HTMLElement;
  sync(): void;
}

export function buildAiradoroCard(): AiradoroCardHost {
  const el = h("div", { class: "int-card airadoro-card" });

  const subtitleSpan = h("span", { text: t("Ready") });
  const head = h("div", { class: "int-head" },
    dot(ACCENT_COLOR, 7),
    h("b", { text: "Airadoro" }),
    subtitleSpan,
  );

  const clockEl = h("span", { class: "airadoro-clock-text", text: "25:00" });
  clockEl.style.font = "600 20px var(--font)";
  clockEl.style.color = "var(--ink, #F5F6F8)";
  clockEl.style.fontVariantNumeric = "tabular-nums";
  clockEl.style.letterSpacing = "-0.5px";

  const controlsEl = h("div", { class: "airadoro-controls" });
  controlsEl.style.display = "flex";
  controlsEl.style.alignItems = "center";
  controlsEl.style.gap = "6px";

  const row = h("div", { class: "airadoro-row" }, clockEl, controlsEl);
  row.style.display = "flex";
  row.style.alignItems = "center";
  row.style.justifyContent = "space-between";
  row.style.flexWrap = "wrap";
  row.style.gap = "8px";
  row.style.marginTop = "8px";

  const bannerEl = h("div", { class: "airadoro-banner" });
  bannerEl.style.font = "500 11px var(--font)";
  bannerEl.style.color = ACCENT_COLOR;
  bannerEl.style.marginTop = "4px";
  bannerEl.style.display = "none";

  const progressFill = h("div", { class: "airadoro-progress-fill" });
  const progressTrack = h("div", { class: "airadoro-progress-track" }, progressFill);

  el.append(head, row, progressTrack, bannerEl);

  function createBtn(text: string, filled: boolean, onClick: () => void, accentBg?: string): HTMLElement {
    const btn = h("button", { class: "btn-subtle", text, onclick: onClick });
    btn.style.font = "600 11px var(--font)";
    btn.style.padding = "4px 10px";
    btn.style.borderRadius = "12px";
    btn.style.cursor = "pointer";
    btn.style.transition = "all 0.15s ease";

    if (filled) {
      btn.style.background = accentBg ?? ACCENT_COLOR;
      btn.style.color = "#041018";
      btn.style.border = "none";
    } else {
      btn.style.background = "rgba(255, 255, 255, 0.08)";
      btn.style.color = "#E8E9EC";
      btn.style.border = "1px solid rgba(255, 255, 255, 0.12)";
    }

    btn.addEventListener("mouseenter", () => {
      btn.style.opacity = "0.9";
      btn.style.transform = "scale(1.02)";
    });
    btn.addEventListener("mouseleave", () => {
      btn.style.opacity = "1";
      btn.style.transform = "scale(1)";
    });

    return btn;
  }

  let timer: number | null = null;

  function paintClock() {
    const snap = Airadoro.snapshot;
    const config = getAiradoroConfig();
    let seconds = 0;
    let total = config.work;
    if (snap.phase === "idle") {
      seconds = config.work;
    } else {
      seconds = Airadoro.remaining() ?? 0;
      total = snap.phase === "rest" ? config.rest : config.work;
    }
    clockEl.textContent = AiradoroEngine.clock(seconds);
    const pct = snap.phase === "idle"
      ? 0
      : Math.min(100, Math.max(0, Math.round(((total - seconds) / Math.max(1, total)) * 100)));
    progressTrack.style.display = snap.phase === "idle" ? "none" : "";
    progressFill.style.width = `${pct}%`;
    progressFill.style.background = snap.phase === "rest" ? "#30D158" : ACCENT_COLOR;
  }

  function syncTimer() {
    const snap = Airadoro.snapshot;
    const running = snap.phase !== "idle" && !snap.paused && el.isConnected &&
      State.mode === "expanded" && State.view === "overview";

    if (running && timer == null) {
      timer = window.setInterval(() => {
        const stillActive = Airadoro.snapshot.phase !== "idle" && !Airadoro.snapshot.paused &&
          el.isConnected && State.mode === "expanded" && State.view === "overview";
        if (!stillActive) {
          if (timer != null) window.clearInterval(timer);
          timer = null;
          return;
        }
        paintClock();
      }, 500);
    } else if (!running && timer != null) {
      window.clearInterval(timer);
      timer = null;
    }
  }

  function sync() {
    const snap = Airadoro.snapshot;

    // 1. Subtitle
    if (snap.paused) {
      subtitleSpan.textContent = t("Paused");
    } else {
      switch (snap.phase) {
        case "work":
          subtitleSpan.textContent = t("Work");
          break;
        case "rest":
          subtitleSpan.textContent = t("Rest");
          break;
        case "idle":
          subtitleSpan.textContent = t("Ready");
          break;
      }
    }

    // 2. Clock
    paintClock();

    // 3. Controls
    clear(controlsEl);
    if (snap.phase === "idle") {
      const workMins = loadStoredMinutes(AIRADORO_STORAGE_WORK, DEFAULT_WORK_MINUTES);
      const durSeg = h("div", { class: "airadoro-dur-seg" });
      for (const mins of [15, 25, 45, 60]) {
        durSeg.append(
          h("button", {
            type: "button",
            class: workMins === mins ? "airadoro-dur-btn on" : "airadoro-dur-btn",
            text: `${mins}m`,
            onclick: () => {
              saveStoredMinutes(AIRADORO_STORAGE_WORK, mins);
              sync();
              State.notify();
            },
          }),
        );
      }
      controlsEl.append(durSeg, createBtn(t("Start"), true, () => Airadoro.begin()));
    } else if (snap.paused) {
      controlsEl.append(createBtn(t("Resume"), true, () => Airadoro.resume()));
      if (Airadoro.taskId) {
        controlsEl.append(createBtn(t("Done"), true, () => Airadoro.completeFocusedTask(), "#30D158"));
      }
      controlsEl.append(createBtn(t("Stop"), false, () => Airadoro.stop()));
    } else {
      controlsEl.append(createBtn(t("Pause"), false, () => Airadoro.pause()));
      if (Airadoro.taskId) {
        controlsEl.append(createBtn(t("Done"), true, () => Airadoro.completeFocusedTask(), "#30D158"));
      }
      controlsEl.append(createBtn(t("Stop"), false, () => Airadoro.stop()));
    }

    // 4. Banner (phase transition banner takes priority; otherwise active task title)
    const banner = snap.paused ? null : Airadoro.banner();
    const taskLabel = snap.phase !== "idle" && Airadoro.taskTitle ? `🎯 ${Airadoro.taskTitle}` : null;
    const text = banner ?? taskLabel;
    if (text) {
      bannerEl.textContent = text;
      bannerEl.style.display = "";
      bannerEl.style.whiteSpace = "nowrap";
      bannerEl.style.overflow = "hidden";
      bannerEl.style.textOverflow = "ellipsis";
    } else {
      bannerEl.style.display = "none";
    }

    // 5. Active live timer
    syncTimer();
  }

  sync();
  return { el, sync };
}

// ── Dedicated Airadoro Focus View ─────────────────────────────────────────────

export function buildAiradoroView(actions: ViewActions): ViewHost {
  const SVG_NS = "http://www.w3.org/2000/svg";
  const RING_R = 48;
  const RING_CIRC = 2 * Math.PI * RING_R;

  const backBtn = h(
    "button",
    {
      type: "button",
      class: "airadoro-back-btn",
      onclick: () => {
        actions.blip();
        actions.setView("overview");
      },
    },
    svg(ICONS.chevronLeft, 10, { stroke: 2 }),
    h("span", { text: tl("Home") }),
  );

  const ringSvg = document.createElementNS(SVG_NS, "svg");
  ringSvg.setAttribute("viewBox", "0 0 128 128");
  ringSvg.setAttribute("class", "airadoro-ring-svg");

  const ticksGroup = document.createElementNS(SVG_NS, "g");
  ticksGroup.setAttribute("class", "airadoro-dial-ticks");
  for (let i = 0; i < 24; i++) {
    const angle = (i / 24) * Math.PI * 2;
    const major = i % 6 === 0;
    const r1 = major ? 56 : 58;
    const r2 = 61;
    const tick = document.createElementNS(SVG_NS, "line");
    tick.setAttribute("x1", (64 + Math.cos(angle) * r1).toFixed(2));
    tick.setAttribute("y1", (64 + Math.sin(angle) * r1).toFixed(2));
    tick.setAttribute("x2", (64 + Math.cos(angle) * r2).toFixed(2));
    tick.setAttribute("y2", (64 + Math.sin(angle) * r2).toFixed(2));
    tick.setAttribute("class", major ? "airadoro-dial-tick major" : "airadoro-dial-tick");
    ticksGroup.append(tick);
  }

  const ringBg = document.createElementNS(SVG_NS, "circle");
  ringBg.setAttribute("cx", "64");
  ringBg.setAttribute("cy", "64");
  ringBg.setAttribute("r", String(RING_R));
  ringBg.setAttribute("class", "airadoro-ring-bg");

  const ringFg = document.createElementNS(SVG_NS, "circle");
  ringFg.setAttribute("cx", "64");
  ringFg.setAttribute("cy", "64");
  ringFg.setAttribute("r", String(RING_R));
  ringFg.setAttribute("class", "airadoro-ring-fg");
  ringFg.style.strokeDasharray = `${RING_CIRC.toFixed(2)}`;
  ringFg.style.strokeDashoffset = `${RING_CIRC.toFixed(2)}`;

  const ringKnob = document.createElementNS(SVG_NS, "circle");
  ringKnob.setAttribute("cx", String(64 + RING_R));
  ringKnob.setAttribute("cy", "64");
  ringKnob.setAttribute("r", "3.5");
  ringKnob.setAttribute("class", "airadoro-dial-knob");

  ringSvg.append(ticksGroup, ringBg, ringFg, ringKnob);

  const clockEl = h("div", { class: "airadoro-ring-clock", text: "25:00" });
  const phaseLabel = h("div", { class: "airadoro-ring-phase", text: t("Ready") });
  const ringWrap = h(
    "div",
    { class: "airadoro-ring-wrap" },
    ringSvg,
    h("div", { class: "airadoro-ring-center" }, clockEl, phaseLabel),
  );

  const metaBadge = h("span", { class: "airadoro-meta-badge", text: "25m" });
  const sideHead = h(
    "div",
    { class: "airadoro-side-head" },
    dot(ACCENT_COLOR, 7),
    h("span", { class: "airadoro-side-name", text: "Airadoro" }),
    metaBadge,
  );

  const taskPill = h("button", {
    type: "button",
    class: "airadoro-task-pill",
    title: tl("Agenda"),
    onclick: () => {
      if (!Airadoro.taskId) return;
      actions.blip();
      actions.setView("agenda");
    },
  });
  const controlsEl = h("div", { class: "airadoro-view-controls" });
  const sidePanel = h("div", { class: "airadoro-side" }, sideHead, taskPill, controlsEl);

  const stage = h("div", { class: "airadoro-stage" }, ringWrap, sidePanel);
  const el = h("div", { class: "view airadoro-view" }, backBtn, stage);

  let timer: number | null = null;
  let lastControlsKey = "";

  function makeActionBtn(
    label: string,
    kind: "primary" | "secondary" | "done",
    onClick: () => void,
    iconPath?: string,
  ): HTMLElement {
    return h(
      "button",
      {
        type: "button",
        class: `airadoro-action-btn ${kind}`,
        onclick: () => {
          actions.blip();
          onClick();
        },
      },
      iconPath ? svg(iconPath, 10, { stroke: kind === "done" ? 2.4 : 1.8 }) : null,
      h("span", { text: label }),
    );
  }

  function paintClock() {
    const snap = Airadoro.snapshot;
    const config = getAiradoroConfig();
    const total = snap.phase === "rest" ? config.rest : config.work;
    const seconds = snap.phase === "idle" ? config.work : (Airadoro.remaining() ?? 0);
    clockEl.textContent = AiradoroEngine.clock(seconds);

    const ratio = snap.phase === "idle"
      ? 0
      : Math.min(1, Math.max(0, (total - seconds) / Math.max(1, total)));
    ringFg.style.opacity = snap.phase === "idle" ? "0" : "1";
    ringFg.style.strokeDashoffset = `${(RING_CIRC * (1 - ratio)).toFixed(2)}`;
    const knobAngle = ratio * Math.PI * 2;
    ringKnob.setAttribute("cx", (64 + Math.cos(knobAngle) * RING_R).toFixed(2));
    ringKnob.setAttribute("cy", (64 + Math.sin(knobAngle) * RING_R).toFixed(2));
    ringKnob.style.opacity = snap.phase === "idle" ? "0.45" : "1";
    metaBadge.textContent = snap.phase === "idle"
      ? `${Math.round(config.work / 60)}m`
      : `${Math.round(ratio * 100)}%`;
  }

  function syncTimer() {
    const snap = Airadoro.snapshot;
    const running = snap.phase !== "idle" && !snap.paused && State.mode === "expanded" && State.view === "airadoro";
    if (running && timer == null) {
      timer = window.setInterval(() => {
        const stillRunning =
          Airadoro.snapshot.phase !== "idle" &&
          !Airadoro.snapshot.paused &&
          State.mode === "expanded" &&
          State.view === "airadoro";
        if (!stillRunning) {
          if (timer != null) window.clearInterval(timer);
          timer = null;
          return;
        }
        paintClock();
      }, 500);
    } else if (!running && timer != null) {
      window.clearInterval(timer);
      timer = null;
    }
  }

  function sync() {
    const snap = Airadoro.snapshot;
    const phaseState = snap.paused ? "paused" : snap.phase;
    el.dataset.phase = phaseState;
    phaseLabel.textContent = snap.paused
      ? t("Paused")
      : snap.phase === "work"
        ? t("Work")
        : snap.phase === "rest"
          ? t("Rest")
          : t("Ready");

    paintClock();

    const taskLabel = snap.phase !== "idle" && Airadoro.taskTitle ? `🎯 ${Airadoro.taskTitle}` : null;
    if (taskLabel) {
      taskPill.textContent = taskLabel;
      taskPill.classList.toggle("clickable", Boolean(Airadoro.taskId));
      taskPill.style.display = "";
    } else {
      taskPill.classList.remove("clickable");
      taskPill.style.display = "none";
    }

    const workMins = loadStoredMinutes(AIRADORO_STORAGE_WORK, DEFAULT_WORK_MINUTES);
    const controlsKey = `${snap.phase}:${snap.paused}:${workMins}:${Boolean(Airadoro.taskId)}`;
    if (controlsKey !== lastControlsKey) {
      lastControlsKey = controlsKey;
      clear(controlsEl);
      if (snap.phase === "idle") {
        const durSeg = h("div", { class: "airadoro-dur-seg" });
        for (const mins of [15, 25, 45, 60]) {
          durSeg.append(
            h("button", {
              type: "button",
              class: workMins === mins ? "airadoro-dur-btn on" : "airadoro-dur-btn",
              text: `${mins}m`,
              onclick: () => {
                actions.blip();
                saveStoredMinutes(AIRADORO_STORAGE_WORK, mins);
                sync();
                State.notify();
              },
            }),
          );
        }
        controlsEl.append(durSeg, makeActionBtn(t("Start"), "primary", () => Airadoro.begin(), ICONS.play));
      } else if (snap.paused) {
        controlsEl.append(makeActionBtn(t("Resume"), "primary", () => Airadoro.resume(), ICONS.play));
        if (Airadoro.taskId) {
          controlsEl.append(makeActionBtn(t("Done"), "done", () => Airadoro.completeFocusedTask(), ICONS.check));
        }
        controlsEl.append(makeActionBtn(t("Stop"), "secondary", () => Airadoro.stop(), ICONS.xmark));
      } else {
        controlsEl.append(makeActionBtn(t("Pause"), "secondary", () => Airadoro.pause(), ICONS.pause));
        if (Airadoro.taskId) {
          controlsEl.append(makeActionBtn(t("Done"), "done", () => Airadoro.completeFocusedTask(), ICONS.check));
        }
        controlsEl.append(makeActionBtn(t("Stop"), "secondary", () => Airadoro.stop(), ICONS.xmark));
      }
    }

    syncTimer();
  }

  sync();
  return { el, sync };
}
