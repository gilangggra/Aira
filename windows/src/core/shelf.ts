// File Shelf (staging tray) state, deduplication, formatting, and local persistence.

import { Bridge, IS_TAURI, type ShelfFileMeta } from "./bridge";

export interface ShelfItem {
  id: string;
  name: string;
  path: string;
  size: number;
  ext: string;
  addedAt: number;
}

export const MAX_SHELF_ITEMS = 40;
const STORAGE_KEY = "airaFileShelf";

function safeStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function loadShelfItems(): ShelfItem[] {
  const store = safeStorage();
  if (!store) return [];
  try {
    const raw = store.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is ShelfItem =>
        x &&
        typeof x.id === "string" &&
        typeof x.name === "string" &&
        typeof x.path === "string" &&
        typeof x.addedAt === "number",
    );
  } catch {
    return [];
  }
}

export function saveShelfItems(items: readonly ShelfItem[]): void {
  const store = safeStorage();
  if (!store) return;
  try {
    store.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    // Ignore quota errors
  }
}

export function formatShelfSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(1)} GB`;
}

export function shelfFileCategory(ext: string): "image" | "doc" | "code" | "archive" | "media" | "file" {
  const e = ext.trim().toLowerCase().replace(/^\./, "");
  if (["png", "jpg", "jpeg", "webp", "gif", "svg", "bmp", "ico"].includes(e)) return "image";
  if (["pdf", "doc", "docx", "txt", "md", "rtf", "xls", "xlsx", "csv", "ppt", "pptx"].includes(e)) return "doc";
  if (["ts", "tsx", "js", "jsx", "rs", "py", "go", "json", "yaml", "yml", "toml", "html", "css", "sh"].includes(e))
    return "code";
  if (["zip", "rar", "7z", "tar", "gz"].includes(e)) return "archive";
  if (["mp3", "wav", "ogg", "flac", "mp4", "webm", "mov", "mkv"].includes(e)) return "media";
  return "file";
}

export function addShelfEntries(
  items: readonly ShelfItem[],
  incoming: readonly ShelfFileMeta[],
  now = Date.now(),
): ShelfItem[] {
  const byPath = new Map<string, ShelfItem>();
  for (const item of items) {
    byPath.set(item.path, item);
  }
  const additions: ShelfItem[] = [];
  for (let i = 0; i < incoming.length; i++) {
    const f = incoming[i];
    if (!f.path || !f.name) continue;
    const existing = byPath.get(f.path);
    if (existing) {
      byPath.set(f.path, { ...existing, name: f.name, size: f.size, ext: f.ext, addedAt: now + i });
    } else {
      additions.push({
        id: `shelf_${now}_${i}_${Math.random().toString(36).slice(2, 6)}`,
        name: f.name,
        path: f.path,
        size: f.size,
        ext: f.ext,
        addedAt: now + i,
      });
    }
  }
  const merged = [...additions.reverse(), ...Array.from(byPath.values())]
    .sort((a, b) => b.addedAt - a.addedAt)
    .slice(0, MAX_SHELF_ITEMS);
  saveShelfItems(merged);
  return merged;
}

export function removeShelfEntry(items: readonly ShelfItem[], id: string): ShelfItem[] {
  const next = items.filter((x) => x.id !== id);
  if (next.length !== items.length) saveShelfItems(next);
  return next;
}

export class FileShelfStore {
  items: ShelfItem[] = loadShelfItems();
  private listeners = new Set<() => void>();

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    for (const fn of this.listeners) fn();
  }

  async addPaths(paths: readonly string[]): Promise<number> {
    if (paths.length === 0) return 0;
    const metas: ShelfFileMeta[] = IS_TAURI
      ? (await Bridge.shelfStatFiles([...paths])) ?? []
      : paths.map((p) => {
          const name = p.split(/[\\/]/).pop() || "file";
          const dotIdx = name.lastIndexOf(".");
          return { name, path: p, size: 0, ext: dotIdx > 0 ? name.slice(dotIdx + 1).toLowerCase() : "" };
        });
    if (metas.length === 0) return 0;
    this.items = addShelfEntries(this.items, metas);
    this.emit();
    return metas.length;
  }

  remove(id: string) {
    this.items = removeShelfEntry(this.items, id);
    this.emit();
  }

  clear() {
    if (this.items.length === 0) return;
    this.items = [];
    saveShelfItems([]);
    this.emit();
  }
}

export const FileShelf = new FileShelfStore();
