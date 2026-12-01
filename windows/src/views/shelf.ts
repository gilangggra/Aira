// File Shelf (Dropover-style staging tray) view for the expanded island.
// Parks dropped or picked files in a temporary tray for quick Copy (CF_HDROP),
// Zip bundling, Explorer reveal, or sending to AI Chat.

import { Bridge, IS_TAURI } from "../core/bridge";
import { FileShelf, formatShelfSize, shelfFileCategory, type ShelfItem } from "../core/shelf";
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

export function buildShelfView(actions: ViewActions): ViewHost {
  let feedbackText: string | null = null;
  let feedbackTimer: number | null = null;

  function flashFeedback(msg: string) {
    feedbackText = msg;
    if (feedbackTimer != null) window.clearTimeout(feedbackTimer);
    renderFooter();
    feedbackTimer = window.setTimeout(() => {
      feedbackText = null;
      renderFooter();
    }, 1600);
  }

  const countBadge = h("span", { class: "shelf-count" });
  const addBtn = h("button", {
    type: "button",
    class: "shelf-btn",
    text: tl("Add file…"),
    onclick: async () => {
      actions.blip();
      if (!IS_TAURI) return;
      const picked = await Bridge.converterPickFile();
      if (picked) {
        await FileShelf.addPaths([picked]);
      }
    },
  });
  const clearBtn = h("button", {
    type: "button",
    class: "shelf-btn danger",
    text: tl("Clear"),
    onclick: () => {
      actions.blip();
      FileShelf.clear();
    },
  }) as HTMLButtonElement;

  const toolbar = h(
    "div",
    { class: "shelf-toolbar" },
    h("div", { class: "shelf-title-wrap" }, h("span", { class: "shelf-title", text: tl("File Shelf") }), countBadge),
    h("div", { class: "shelf-head-acts" }, addBtn, clearBtn),
  );

  const listEl = h("div", { class: "shelf-list" });

  const copyAllBtn = h("button", {
    type: "button",
    class: "shelf-action-btn primary",
    text: tl("Copy All"),
    onclick: async () => {
      actions.blip();
      const paths = FileShelf.items.map((x) => x.path);
      if (!IS_TAURI || paths.length === 0) return;
      try {
        await Bridge.shelfCopyFiles(paths);
        flashFeedback(`✓ ${t("Copied")}`);
      } catch {
        flashFeedback(t("Copy failed"));
      }
    },
  }) as HTMLButtonElement;

  const zipAllBtn = h("button", {
    type: "button",
    class: "shelf-action-btn",
    text: tl("Zip All"),
    onclick: async () => {
      actions.blip();
      const paths = FileShelf.items.map((x) => x.path);
      if (!IS_TAURI || paths.length === 0) return;
      try {
        await Bridge.shelfZipFiles(paths);
        flashFeedback(`✓ ${t("Zipped")}`);
      } catch {
        flashFeedback(t("Zip failed"));
      }
    },
  }) as HTMLButtonElement;

  const feedbackEl = h("span", { class: "shelf-feedback" });
  const footerEl = h("div", { class: "shelf-footer" }, copyAllBtn, zipAllBtn, feedbackEl);
  const shell = h("div", { class: "shelf-shell" }, toolbar, listEl, footerEl);
  const el = h("div", { class: "view shelf-view" }, shell);

  function renderItem(item: ShelfItem): HTMLElement {
    const cat = shelfFileCategory(item.ext);
    const badge = h("span", { class: `shelf-cat ${cat}`, text: CAT_LABELS[cat] });
    const subParts = [formatShelfSize(item.size)];
    if (item.ext) subParts.push(item.ext.toUpperCase());

    const copyBtn = h(
      "button",
      {
        type: "button",
        class: "clip-act",
        title: tl("Copy"),
        onclick: async (e: Event) => {
          e.stopPropagation();
          actions.blip();
          if (!IS_TAURI) return;
          try {
            await Bridge.shelfCopyFiles([item.path]);
            flashFeedback(`✓ ${t("Copied")}`);
          } catch {
            // Ignore
          }
        },
      },
      svg(ICONS.clipboard, 10, { stroke: 1.8 }),
    );

    const revealBtn = h(
      "button",
      {
        type: "button",
        class: "clip-act",
        title: tl("Show in folder"),
        onclick: (e: Event) => {
          e.stopPropagation();
          actions.blip();
          if (IS_TAURI) void Bridge.shelfRevealFile(item.path);
        },
      },
      svg(ICONS.folder, 10, { stroke: 1.8 }),
    );

    const chatBtn = h(
      "button",
      {
        type: "button",
        class: "clip-act",
        title: tl("Ask AI"),
        onclick: (e: Event) => {
          e.stopPropagation();
          actions.blip();
          actions.sendFileToChat?.(item.name, item.path);
        },
      },
      svg(ICONS.bubble, 10, { stroke: 1.8 }),
    );

    const delBtn = h(
      "button",
      {
        type: "button",
        class: "clip-act del",
        title: tl("Remove"),
        onclick: (e: Event) => {
          e.stopPropagation();
          actions.blip();
          FileShelf.remove(item.id);
        },
      },
      svg(ICONS.xmark, 10),
    );

    return h(
      "div",
      {
        class: "shelf-item",
        title: item.path,
        onclick: async () => {
          actions.blip();
          if (!IS_TAURI) return;
          try {
            await Bridge.shelfCopyFiles([item.path]);
            flashFeedback(`✓ ${t("Copied")}`);
          } catch {
            // Ignore
          }
        },
      },
      badge,
      h(
        "div",
        { class: "shelf-main" },
        h("div", { class: "shelf-name", text: item.name }),
        h("div", { class: "shelf-sub", text: subParts.join(" · ") }),
      ),
      h("div", { class: "clip-actions" }, copyBtn, revealBtn, chatBtn, delBtn),
    );
  }

  function renderFooter() {
    const empty = FileShelf.items.length === 0;
    footerEl.hidden = empty && !feedbackText;
    copyAllBtn.disabled = empty;
    zipAllBtn.disabled = empty;
    clearBtn.disabled = empty;
    countBadge.textContent = `${FileShelf.items.length}`;
    countBadge.hidden = empty;
    feedbackEl.textContent = feedbackText ?? "";
  }

  function renderList() {
    clear(listEl);
    renderFooter();
    if (FileShelf.items.length === 0) {
      listEl.append(
        h(
          "div",
          { class: "shelf-empty" },
          svg(ICONS.shelf, 22, { stroke: 1.5 }),
          h("span", { text: t("Drop files here to park them") }),
        ),
      );
      return;
    }
    for (const item of FileShelf.items) {
      listEl.append(renderItem(item));
    }
  }

  FileShelf.subscribe(() => {
    if (el.isConnected && State.view === "shelf") {
      renderList();
    }
  });

  return {
    el,
    sync() {
      shell.classList.toggle("drag-over", State.fileDragOver && State.view === "shelf");
      renderList();
    },
  };
}
