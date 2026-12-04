// Agents tab — pure Antigravity IDE-style single composer.

import { clear, h, svg } from "./dom";
import { ICONS } from "./icons";
import { Bridge } from "../core/bridge";
import { Launch, projectName } from "../core/launch";
import { Sound } from "../core/sound";
import { State } from "../core/state";
import type { ViewActions, ViewHost } from "./views";
import { t } from "../i18n/i18n";

export function buildLaunch(actions: ViewActions): ViewHost {
  const plusBtn = h(
    "button",
    {
      type: "button",
      class: "ag-tool-ico",
      title: t("Choose a folder…"),
      onclick: () => {
        actions.blip();
        void chooseFolder();
      },
    },
    svg(ICONS.plus, 14),
  );

  const projectLabel = h("span", { class: "launch-project-name" });
  const projectBtn = h(
    "button",
    { class: "launch-project ag-project-chip" },
    svg(ICONS.folder, 12),
    projectLabel,
    svg(ICONS.chevronDown, 9, { stroke: 2 }),
  );

  const input = h("input", {
    type: "text",
    class: "chat-input ag-composer-input",
    placeholder: t("What should Claude do?"),
    spellcheck: "false",
  }) as HTMLInputElement;

  const send = h(
    "button",
    { type: "button", class: "send-btn launch-send ag-send-btn" },
    svg(ICONS.arrowRight, 13, { stroke: 2.1 }),
  ) as HTMLButtonElement;

  const bottomTools = h(
    "div",
    { class: "ag-composer-tools" },
    h("div", { class: "ag-tools-left" }, plusBtn, projectBtn),
    send,
  );

  const bar = h("div", { class: "launch-bar ag-composer-bar" }, input, bottomTools);
  const hint = h("div", { class: "launch-hint" });
  const menu = h("div", { class: "launch-menu picker-list" });
  const launchBody = h("div", { class: "launch-body ag-composer" }, bar, hint, menu);
  const el = h("div", { class: "view agents-view" }, launchBody);

  let failed = false;
  let menuOpen = false;
  let busy = false;

  function setMenu(open: boolean) {
    menuOpen = open;
    launchBody.classList.toggle("choosing", open);
    if (open) drawMenu();
    else window.setTimeout(() => input.focus(), 0);
    sync();
  }

  function drawMenu() {
    clear(menu);
    for (const path of Launch.projects) {
      const on = path === Launch.folder;
      const row = h(
        "button",
        { class: on ? "picker-model on" : "picker-model", style: "--accent:#818CF8", title: path },
        h("span", { class: "picker-model-name", text: projectName(path) }),
        on ? svg(ICONS.check, 11, { stroke: 2.2 }) : null,
      );
      row.addEventListener("click", () => {
        Launch.choose(path);
        Sound.play("blip");
        setMenu(false);
      });
      menu.append(row);
    }
    if (Launch.projects.length > 0) menu.append(h("div", { class: "picker-rule" }));
    const other = h("button", { class: "picker-model" }, h("span", { class: "picker-model-name", text: t("Choose a folder…") }));
    other.addEventListener("click", () => void chooseFolder());
    menu.append(other);
  }

  /** Another folder, in the system's picker. The island stays open meanwhile. */
  async function chooseFolder() {
    if (menuOpen) setMenu(false);
    actions.holdOpen(true);
    const picked = await Bridge.pickFolder(Launch.folder);
    actions.holdOpen(input.value.trim().length > 0);
    if (picked) Launch.choose(picked);
    failed = false;
    sync();
    if (State.view === "launch") {
      actions.keyboard(true);
      window.setTimeout(() => input.focus(), 80);
    }
  }

  async function start() {
    if (busy) return;
    const folder = Launch.folder;
    if (!folder) {
      void chooseFolder();
      return;
    }
    busy = true;
    const ok = await Bridge.launchSession(folder, input.value);
    busy = false;
    if (!ok) {
      failed = true;
      Sound.play("error");
      sync();
      return;
    }
    input.value = "";
    failed = false;
    actions.holdOpen(false);
    actions.launched();
  }

  projectBtn.addEventListener("click", () => {
    actions.blip();
    setMenu(!menuOpen);
  });
  send.addEventListener("click", () => void start());
  input.addEventListener("input", () => {
    actions.holdOpen(input.value.trim().length > 0);
    send.classList.toggle("ready", input.value.trim().length > 0 && Launch.folder != null);
  });
  input.addEventListener("keydown", (e) => {
    const key = (e as KeyboardEvent).key;
    if (key === "Enter") {
      e.preventDefault();
      void start();
    }
    e.stopPropagation(); // Escape closes the island, not the card
  });

  function sync() {
    const folder = Launch.folder;
    projectLabel.textContent = folder ? projectName(folder) : t("Choose a project");
    projectBtn.title = folder ?? "";
    projectBtn.classList.toggle("open", menuOpen);
    send.disabled = folder == null;
    send.classList.toggle("ready", input.value.trim().length > 0 && folder != null);
    const hintMsg = failed
      ? t("Couldn't open the terminal in this folder.")
      : t("Opens your terminal in the project, with Claude Code and your words.");
    hint.textContent = hintMsg;
    hint.hidden = !failed;
    hint.classList.toggle("is-failed", failed);
    bar.title = hintMsg;
  }

  return {
    el,
    sync,
    // The island calls it each time the card comes up: a fresh hint, the
    // field and not the menu.
    focus() {
      failed = false;
      if (menuOpen) {
        menuOpen = false;
        launchBody.classList.remove("choosing");
      }
      sync();
      input.focus();
    },
  };
}
