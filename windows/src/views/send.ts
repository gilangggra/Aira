// Send to Phone view: Split transfer card (Files -> Arrow -> LocalSend / QR Code)
// + Nearby Devices Radar overlay, styled after the Sora Notch transfer flow.

import { Bridge, IS_TAURI, loadThumbDataUrl, onEvent, type SendProgressEvent } from "../core/bridge";
import { SendQueue, deviceKindLabel, formatDeviceSubtitle } from "../core/send";
import { FileShelf, formatShelfSize, shelfFileCategory } from "../core/shelf";
import { State } from "../core/state";
import { t, tl } from "../i18n/i18n";
import { clear, h, svg } from "./dom";
import { ICONS } from "./icons";
import type { ViewActions, ViewHost } from "./views";

const CAT_LABELS: Record<ReturnType<typeof shelfFileCategory>, string> = {
  image: "IMG",
  doc: "DOC",
  code: "CODE",
  archive: "ZIP",
  media: "MEDIA",
  file: "FILE",
};

export function buildSendView(actions: ViewActions): ViewHost {
  async function pickFilesWithHold() {
    if (!IS_TAURI) return;
    actions.holdOpen(true);
    try {
      const multi = await Bridge.localsendPickFiles();
      if (multi && multi.length > 0) {
        await SendQueue.addPaths(multi);
        return;
      }
      if (multi === null) {
        const single = await Bridge.converterPickFile();
        if (single) await SendQueue.addPaths([single]);
      }
    } finally {
      actions.holdOpen(SendQueue.radarOpen || SendQueue.sending);
    }
  }

  const sourceFilesBtn = h("button", {
    type: "button",
    class: "send-pill-tab on",
    text: tl("Browse"),
    onclick: () => {
      actions.blip();
      void pickFilesWithHold();
    },
  });

  const fromShelfBtn = h("button", {
    type: "button",
    class: "send-pill-tab",
    onclick: () => {
      actions.blip();
      SendQueue.importFromShelf();
    },
  });

  const leftHead = h(
    "div",
    { class: "send-pane-head" },
    h("span", { class: "send-pane-lbl", text: tl("You send") }),
    h("div", { class: "send-pane-pills" }, sourceFilesBtn, fromShelfBtn),
  );
  const leftBody = h("div", { class: "send-pane-body" });
  const leftPane = h("div", { class: "send-pane" }, leftHead, leftBody);

  const arrowBtn = h("button", {
    type: "button",
    class: "send-go-btn",
    title: tl("Send"),
    onclick: async () => {
      actions.blip();
      const willTransfer =
        SendQueue.files.length > 0 && SendQueue.mode === "localsend" && SendQueue.selectedDevice != null;
      if (willTransfer) actions.holdOpen(true);
      try {
        const ok = await SendQueue.sendNow();
        if (ok) actions.emote?.("happy");
      } finally {
        if (willTransfer) actions.holdOpen(SendQueue.radarOpen);
      }
    },
  }) as HTMLButtonElement;

  const modeLocalBtn = h("button", {
    type: "button",
    class: "send-pill-tab on",
    text: "LocalSend",
    onclick: () => {
      actions.blip();
      SendQueue.setMode("localsend");
    },
  });
  const modeQrBtn = h("button", {
    type: "button",
    class: "send-pill-tab",
    text: tl("QR Code"),
    onclick: () => {
      actions.blip();
      SendQueue.setMode("qr");
    },
  });

  const rightHead = h(
    "div",
    { class: "send-pane-head" },
    h("span", { class: "send-pane-lbl", text: tl("To") }),
    h("div", { class: "send-pane-pills" }, modeLocalBtn, modeQrBtn),
  );
  const rightBody = h("div", { class: "send-pane-body" });
  const rightPane = h("div", { class: "send-pane" }, rightHead, rightBody);

  const split = h("div", { class: "send-split" }, leftPane, arrowBtn, rightPane);
  const statusBanner = h("div", { class: "send-status-bar" });
  const mainStage = h("div", { class: "send-stage" }, split, statusBanner);

  // ── Nearby Devices Radar Overlay ──────────────────────────────────────────
  const radarOverlay = h("div", { class: "send-radar-overlay" });
  radarOverlay.hidden = true;
  let ipFormOpen = false;
  let qrPollTimer: number | null = null;
  let copiedUrl = false;

  async function openRadar() {
    SendQueue.radarOpen = true;
    radarOverlay.hidden = false;
    actions.holdOpen(true);
    renderRadar();
    await SendQueue.scanDevices();
  }

  function closeRadar() {
    SendQueue.radarOpen = false;
    ipFormOpen = false;
    radarOverlay.hidden = true;
    actions.holdOpen(SendQueue.sending);
    renderAll();
  }

  function renderFileThumb(name: string, path: string, ext: string): HTMLElement {
    const cat = shelfFileCategory(ext);
    const holder = h("div", { class: "send-thumb" }, h("span", { class: `shelf-cat ${cat}`, text: CAT_LABELS[cat] }));
    if (cat === "image") {
      void loadThumbDataUrl(path).then((url) => {
        if (!url || !holder.isConnected) return;
        clear(holder);
        holder.className = "send-thumb img";
        holder.append(h("img", { src: url, alt: name }));
      });
    }
    return holder;
  }

  function renderLeftPane() {
    clear(leftBody);
    const shelfCount = FileShelf.items.length;
    fromShelfBtn.textContent = shelfCount > 0 ? `${t("Shelf")} (${shelfCount})` : t("Shelf");
    fromShelfBtn.style.opacity = shelfCount > 0 ? "1" : "0.55";

    if (SendQueue.files.length === 0) {
      const dropBtn = h(
        "button",
        {
          type: "button",
          class: "send-dropzone",
          onclick: () => {
            actions.blip();
            void pickFilesWithHold();
          },
        },
        svg(ICONS.shelf, 20, { stroke: 1.6 }),
        h("span", { class: "send-drop-title", text: tl("Choose files") }),
        h("span", { class: "send-drop-sub", text: tl("Drop files here or load from Shelf") }),
      );
      leftBody.append(dropBtn);
      return;
    }

    const list = h("div", { class: "send-file-list" });
    for (const f of SendQueue.files) {
      const row = h(
        "div",
        { class: "send-file-row" },
        renderFileThumb(f.name, f.path, f.ext),
        h(
          "div",
          { class: "send-file-info" },
          h("span", { class: "send-file-name", text: f.name, title: f.path }),
          h("span", { class: "send-file-size", text: formatShelfSize(f.size) }),
        ),
        h(
          "button",
          {
            type: "button",
            class: "send-file-rm",
            title: tl("Remove"),
            onclick: () => {
              actions.blip();
              SendQueue.removeFile(f.id);
            },
          },
          svg(ICONS.xmark, 10),
        ),
      );
      list.append(row);
    }
    leftBody.append(list);
  }

  function renderArrow() {
    clear(arrowBtn);
    arrowBtn.classList.toggle("busy", SendQueue.sending);
    arrowBtn.classList.toggle("done", SendQueue.sentDone);
    const ready =
      SendQueue.files.length > 0 &&
      (SendQueue.mode === "qr" || SendQueue.selectedDevice != null);
    arrowBtn.classList.toggle("ready", ready && !SendQueue.sending && !SendQueue.sentDone);

    if (SendQueue.sending) {
      arrowBtn.append(h("span", { class: "send-spinner" }));
    } else if (SendQueue.sentDone) {
      arrowBtn.append(svg(ICONS.check, 16, { stroke: 2.4 }));
    } else {
      arrowBtn.append(svg(ICONS.arrowRight, 16, { stroke: 2 }));
    }
  }

  function renderRightPane() {
    clear(rightBody);
    modeLocalBtn.classList.toggle("on", SendQueue.mode === "localsend");
    modeQrBtn.classList.toggle("on", SendQueue.mode === "qr");

    if (SendQueue.mode === "localsend") {
      const dev = SendQueue.selectedDevice;
      if (dev) {
        const ico = deviceKindLabel(dev.deviceType) === "phone" ? ICONS.phone : ICONS.laptop;
        const card = h(
          "button",
          {
            type: "button",
            class: "send-target-card chosen",
            onclick: () => {
              actions.blip();
              void openRadar();
            },
          },
          h("span", { class: "send-target-ico chosen" }, svg(ico, 20, { stroke: 1.7 })),
          h(
            "div",
            { class: "send-target-meta" },
            h("span", { class: "send-target-name", text: dev.alias }),
            h("span", { class: "send-target-sub", text: formatDeviceSubtitle(dev) }),
          ),
          h("span", { class: "send-change-pill", text: tl("Change") }),
        );
        rightBody.append(card);
      } else {
        const card = h(
          "button",
          {
            type: "button",
            class: "send-target-card",
            onclick: () => {
              actions.blip();
              void openRadar();
            },
          },
          h("span", { class: "send-target-ico" }, svg(ICONS.phone, 20, { stroke: 1.6 })),
          h(
            "div",
            { class: "send-target-meta" },
            h("span", { class: "send-target-name", text: tl("Choose device") }),
            h("span", { class: "send-target-sub", text: tl("Same Wi-Fi") }),
          ),
        );
        rightBody.append(card);
      }
      return;
    }

    // QR Code mode
    const qr = SendQueue.qrStatus;
    if (SendQueue.files.length === 0) {
      rightBody.append(
        h(
          "div",
          { class: "send-qr-empty" },
          svg(ICONS.qrcode, 24, { stroke: 1.5 }),
          h("span", { text: tl("Add files to generate QR") }),
        ),
      );
      return;
    }
    if (!qr || !qr.qrSvg) {
      rightBody.append(
        h("div", { class: "send-qr-empty" }, h("span", { text: tl("Generating…") })),
      );
      return;
    }

    const svgWrap = h("div", { class: "send-qr-svg" });
    svgWrap.innerHTML = qr.qrSvg;

    const dlText = qr.downloads > 0 ? t("{count} downloaded", { count: qr.downloads }) : t("Scan with phone camera");
    const copyBtn = h("button", {
      type: "button",
      class: "send-pill-tab",
      text: copiedUrl ? `✓ ${t("Copied")}` : t("Copy link"),
      onclick: () => {
        if (!qr.url) return;
        actions.blip();
        void navigator.clipboard?.writeText(qr.url);
        copiedUrl = true;
        renderRightPane();
        window.setTimeout(() => {
          copiedUrl = false;
          renderRightPane();
        }, 1400);
      },
    });

    const meta = h(
      "div",
      { class: "send-qr-meta" },
      h("span", { class: "send-qr-hint", text: dlText }),
      qr.url ? h("span", { class: "send-qr-url", text: qr.url }) : null,
      copyBtn,
    );

    rightBody.append(h("div", { class: "send-qr-box" }, svgWrap, meta));
  }

  function renderStatus() {
    clear(statusBanner);
    if (SendQueue.errorText) {
      statusBanner.textContent = SendQueue.errorText;
      statusBanner.className = "send-status-bar error";
      statusBanner.style.display = "";
    } else if (SendQueue.sending && SendQueue.progressText) {
      statusBanner.className = "send-status-bar sending";
      statusBanner.style.display = "";
      statusBanner.append(
        h("div", { class: "send-prog-lbl", text: SendQueue.progressText }),
        h(
          "div",
          { class: "send-prog-track" },
          h("div", { class: "send-prog-fill", style: `width:${Math.max(8, Math.round(SendQueue.progressPct))}%` }),
        ),
      );
    } else if (SendQueue.sentDone && SendQueue.selectedDevice) {
      statusBanner.textContent = SendQueue.resultMessage
        ? SendQueue.resultMessage
        : `✓ ${t("Sent to {name}", { name: SendQueue.selectedDevice.alias })}`;
      statusBanner.className = SendQueue.resultMessage ? "send-status-bar error" : "send-status-bar ok";
      statusBanner.style.display = "";
    } else {
      statusBanner.style.display = "none";
    }
  }

  function renderRadar() {
    clear(radarOverlay);
    if (!SendQueue.radarOpen) {
      radarOverlay.hidden = true;
      return;
    }
    radarOverlay.hidden = false;

    const ipBtn = h("button", {
      type: "button",
      class: ipFormOpen ? "send-radar-btn on" : "send-radar-btn",
      text: tl("Enter IP"),
      onclick: () => {
        actions.blip();
        ipFormOpen = !ipFormOpen;
        renderRadar();
      },
    });
    const scanBtn = h("button", {
      type: "button",
      class: "send-radar-btn",
      text: SendQueue.scanning ? tl("Scanning…") : tl("Scan"),
      onclick: () => {
        actions.blip();
        void SendQueue.scanDevices();
      },
    });
    const doneBtn = h("button", {
      type: "button",
      class: "send-radar-btn primary",
      text: tl("Done"),
      onclick: () => {
        actions.blip();
        closeRadar();
      },
    });

    const selfPill = SendQueue.selfInfo?.ip
      ? h("span", {
          class: "send-self-ip",
          text: `${SendQueue.selfInfo.alias} · ${SendQueue.selfInfo.ip}`,
        })
      : null;

    const head = h(
      "div",
      { class: "send-radar-head" },
      h("div", { class: "send-radar-title-wrap" }, h("span", { class: "send-radar-title", text: tl("Nearby devices") }), selfPill),
      h("div", { class: "send-radar-acts" }, ipBtn, scanBtn, doneBtn),
    );

    let ipRow: HTMLElement | null = null;
    if (ipFormOpen) {
      const ipInput = h("input", {
        type: "text",
        class: "send-ip-input",
        placeholder: "192.168.1.24",
      }) as HTMLInputElement;
      const connectBtn = h("button", {
        type: "button",
        class: "send-radar-btn primary",
        text: tl("Connect"),
        onclick: async () => {
          actions.blip();
          const ok = await SendQueue.probeIp(ipInput.value);
          if (ok) closeRadar();
        },
      });
      ipInput.addEventListener("keydown", async (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          const ok = await SendQueue.probeIp(ipInput.value);
          if (ok) closeRadar();
        } else if (e.key === "Escape") {
          ipFormOpen = false;
          renderRadar();
        }
      });
      ipRow = h("div", { class: "send-ip-bar" }, ipInput, connectBtn);
      window.setTimeout(() => ipInput.focus(), 10);
    }

    const rings = h(
      "div",
      { class: SendQueue.scanning ? "send-radar-rings scanning" : "send-radar-rings" },
      h("span", { class: "send-ring r1" }),
      h("span", { class: "send-ring r2" }),
      h("span", { class: "send-ring r3" }),
      h("div", { class: "send-radar-core" }, svg(ICONS.send, 14, { stroke: 1.8 })),
    );

    const grid = h("div", { class: "send-device-grid" });
    for (const dev of SendQueue.devices) {
      const ico = deviceKindLabel(dev.deviceType) === "phone" ? ICONS.phone : ICONS.laptop;
      const isSelected = SendQueue.selectedDevice?.ip === dev.ip;
      const tile = h(
        "button",
        {
          type: "button",
          class: isSelected ? "send-device-tile on" : "send-device-tile",
          onclick: () => {
            actions.blip();
            SendQueue.selectDevice(dev);
            closeRadar();
          },
        },
        h("span", { class: "send-device-badge" }, svg(ico, 16, { stroke: 1.7 })),
        h("span", { class: "send-device-name", text: dev.alias }),
        h("span", { class: "send-device-ip", text: formatDeviceSubtitle(dev) }),
      );
      grid.append(tile);
    }

    if (!SendQueue.scanning && SendQueue.devices.length === 0) {
      const switchQrBtn = h("button", {
        type: "button",
        class: "send-radar-btn",
        text: tl("Use QR Code instead"),
        onclick: () => {
          actions.blip();
          closeRadar();
          SendQueue.setMode("qr");
        },
      });
      grid.append(
        h(
          "div",
          { class: "send-radar-empty" },
          h("span", { text: tl("No LocalSend devices found on this Wi-Fi") }),
          switchQrBtn,
        ),
      );
    }

    const errLine = SendQueue.errorText
      ? h("div", { class: "send-status-bar error", text: SendQueue.errorText })
      : null;

    radarOverlay.append(head);
    if (ipRow) radarOverlay.append(ipRow);
    radarOverlay.append(h("div", { class: "send-radar-stage" }, rings, grid));
    if (errLine) radarOverlay.append(errLine);
  }

  function ensureQrPolling() {
    const shouldPoll =
      IS_TAURI &&
      el.isConnected &&
      State.view === "send" &&
      State.mode === "expanded" &&
      SendQueue.mode === "qr";
    if (shouldPoll && qrPollTimer == null) {
      qrPollTimer = window.setInterval(async () => {
        if (State.view !== "send" || State.mode !== "expanded" || SendQueue.mode !== "qr") {
          ensureQrPolling();
          return;
        }
        const st = await Bridge.localsendQrStatus();
        if (st && st.active && st.downloads !== SendQueue.qrStatus?.downloads) {
          SendQueue.qrStatus = st;
          renderRightPane();
        }
      }, 1200);
    } else if (!shouldPoll && qrPollTimer != null) {
      window.clearInterval(qrPollTimer);
      qrPollTimer = null;
    }
  }

  function renderAll() {
    renderLeftPane();
    renderArrow();
    renderRightPane();
    renderStatus();
    if (SendQueue.radarOpen) renderRadar();
    ensureQrPolling();
  }

  const el = h("div", { class: "view send-view" }, mainStage, radarOverlay);

  SendQueue.subscribe(() => renderAll());
  FileShelf.subscribe(() => renderLeftPane());
  State.subscribe(() => {
    ensureQrPolling();
    if (State.view !== "send") {
      if (SendQueue.radarOpen || ipFormOpen) {
        SendQueue.radarOpen = false;
        ipFormOpen = false;
        radarOverlay.hidden = true;
        actions.holdOpen(false);
      }
      if (SendQueue.qrStatus?.active) {
        void SendQueue.stopQrIfRunning();
      }
    }
  });

  if (IS_TAURI) {
    void onEvent<SendProgressEvent>("localsend-progress", (p) => {
      SendQueue.progressText = `${p.fileName} (${p.index}/${p.total})`;
      const doneBoost = p.status === "done" ? p.index : Math.max(0.25, p.index - 0.5);
      SendQueue.progressPct = Math.min(100, Math.round((doneBoost / Math.max(1, p.total)) * 100));
      renderStatus();
    });
  }

  renderAll();

  return {
    el,
    sync() {
      // Auto-load shelf items if SendQueue is still empty when entering Send view
      if (SendQueue.files.length === 0 && FileShelf.items.length > 0) {
        SendQueue.importFromShelf();
      } else {
        renderAll();
        if (SendQueue.mode === "qr" && SendQueue.files.length > 0 && !SendQueue.qrStatus?.active) {
          void SendQueue.refreshQr();
        }
      }
      ensureQrPolling();
    },
  };
}
