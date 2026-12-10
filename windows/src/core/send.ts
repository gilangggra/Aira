// Wireless LAN Send state: queued files, discovered LocalSend devices, and QR session polling.

import { Bridge, IS_TAURI, type QrShareStatus, type SendDevice, type SendSelfInfo } from "./bridge";
import { FileShelf, type ShelfItem } from "./shelf";

export type SendTransportMode = "localsend" | "qr";

export interface QueuedSendFile {
  id: string;
  name: string;
  path: string;
  size: number;
  ext: string;
}

export function deviceKindLabel(deviceType: string): "phone" | "laptop" {
  const t = deviceType.trim().toLowerCase();
  if (t === "mobile" || t === "phone" || t === "tablet") return "phone";
  return "laptop";
}

export function formatDeviceSubtitle(dev: Pick<SendDevice, "protocol" | "ip">): string {
  const proto = dev.protocol.toLowerCase() === "http" ? "LocalSend (HTTP)" : "LocalSend";
  return `${proto} · ${dev.ip}`;
}

export function shelfItemsToSendFiles(items: readonly ShelfItem[]): QueuedSendFile[] {
  return items.map((x) => ({
    id: x.id,
    name: x.name,
    path: x.path,
    size: x.size,
    ext: x.ext,
  }));
}

export class SendStore {
  files: QueuedSendFile[] = [];
  mode: SendTransportMode = "localsend";
  devices: SendDevice[] = [];
  selectedDevice: SendDevice | null = null;
  radarOpen = false;
  scanning = false;
  sending = false;
  sentDone = false;
  resultMessage: string | null = null;
  errorText: string | null = null;
  progressText: string | null = null;
  progressPct = 0;
  selfInfo: SendSelfInfo | null = null;
  qrStatus: QrShareStatus | null = null;
  private qrSeq = 0;
  private listeners = new Set<() => void>();

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    for (const fn of this.listeners) fn();
  }

  setMode(mode: SendTransportMode) {
    if (this.mode === mode) return;
    this.mode = mode;
    this.errorText = null;
    this.resultMessage = null;
    this.sentDone = false;
    if (mode !== "qr" && IS_TAURI) {
      ++this.qrSeq;
      void Bridge.localsendStopQr();
      this.qrStatus = null;
    } else if (mode !== "qr") {
      ++this.qrSeq;
      this.qrStatus = null;
    }
    this.emit();
    if (mode === "qr" && this.files.length > 0) {
      void this.refreshQr();
    }
  }

  setFiles(list: QueuedSendFile[]) {
    this.files = list;
    this.sentDone = false;
    this.resultMessage = null;
    this.errorText = null;
    this.emit();
    if (this.mode === "qr") {
      void this.refreshQr();
    }
  }

  importFromShelf() {
    const mapped = shelfItemsToSendFiles(FileShelf.items);
    this.setFiles(mapped);
  }

  async addPaths(paths: string[]) {
    const clean = paths.map((p) => p.trim()).filter(Boolean);
    if (clean.length === 0) return;
    if (!IS_TAURI) {
      const additions = clean.map((p, idx) => {
        const name = p.split(/[\\/]/).pop() ?? p;
        const dot = name.lastIndexOf(".");
        return {
          id: `send_${Date.now()}_${idx}`,
          name,
          path: p,
          size: 0,
          ext: dot >= 0 ? name.slice(dot + 1).toLowerCase() : "",
        };
      });
      this.setFiles([...this.files, ...additions]);
      return;
    }
    const metas = await Bridge.shelfStatFiles(clean);
    if (!metas || metas.length === 0) return;
    const byPath = new Map(this.files.map((f) => [f.path, f]));
    for (let i = 0; i < metas.length; i++) {
      const m = metas[i];
      byPath.set(m.path, {
        id: `send_${Date.now()}_${i}`,
        name: m.name,
        path: m.path,
        size: m.size,
        ext: m.ext,
      });
    }
    this.setFiles(Array.from(byPath.values()));
  }

  removeFile(id: string) {
    this.setFiles(this.files.filter((f) => f.id !== id));
  }

  async scanDevices() {
    if (this.scanning) return;
    this.scanning = true;
    this.errorText = null;
    this.emit();
    try {
      if (IS_TAURI) {
        const [self, found] = await Promise.all([
          this.selfInfo ? Promise.resolve(this.selfInfo) : Bridge.localsendSelfInfo(),
          Bridge.localsendDiscover(),
        ]);
        if (self) this.selfInfo = self;
        this.devices = found;
        if (this.selectedDevice) {
          const match = found.find((d) => d.ip === this.selectedDevice?.ip);
          if (match) this.selectedDevice = match;
        }
      }
    } catch (err) {
      this.errorText = err instanceof Error ? err.message : String(err);
    } finally {
      this.scanning = false;
      this.emit();
    }
  }

  async probeIp(ip: string): Promise<boolean> {
    const clean = ip.trim();
    if (!clean) {
      this.errorText = "Enter an IP address (e.g. 192.168.1.24)";
      this.emit();
      return false;
    }
    this.errorText = null;
    this.scanning = true;
    this.emit();
    try {
      const dev = await Bridge.localsendProbeIp(clean);
      const filtered = this.devices.filter((d) => d.ip !== dev.ip);
      this.devices = [dev, ...filtered];
      this.selectedDevice = dev;
      this.radarOpen = false;
      this.emit();
      return true;
    } catch (err) {
      this.errorText = err instanceof Error ? err.message : String(err);
      this.emit();
      return false;
    } finally {
      this.scanning = false;
      this.emit();
    }
  }

  selectDevice(dev: SendDevice) {
    this.selectedDevice = dev;
    this.radarOpen = false;
    this.sentDone = false;
    this.errorText = null;
    this.emit();
  }

  async refreshQr() {
    if (!IS_TAURI) return;
    const seq = ++this.qrSeq;
    if (this.files.length === 0) {
      await Bridge.localsendStopQr();
      if (seq !== this.qrSeq) return;
      this.qrStatus = null;
      this.emit();
      return;
    }
    try {
      const status = await Bridge.localsendStartQr(this.files.map((f) => f.path));
      if (seq !== this.qrSeq || this.mode !== "qr" || this.files.length === 0) {
        void Bridge.localsendStopQr();
        return;
      }
      this.qrStatus = status;
      this.errorText = null;
    } catch (err) {
      if (seq !== this.qrSeq || this.mode !== "qr") return;
      this.errorText = err instanceof Error ? err.message : String(err);
    }
    this.emit();
  }

  async stopQrIfRunning() {
    ++this.qrSeq;
    if (!IS_TAURI || !this.qrStatus?.active) return;
    this.qrStatus = null;
    try {
      await Bridge.localsendStopQr();
    } catch {
      // Ignore stop errors.
    }
    this.emit();
  }

  async sendNow(): Promise<boolean> {
    if (this.sending || this.files.length === 0) return false;
    if (this.mode === "qr") {
      await this.refreshQr();
      return true;
    }
    if (!this.selectedDevice) {
      this.radarOpen = true;
      this.emit();
      void this.scanDevices();
      return false;
    }
    this.sending = true;
    this.sentDone = false;
    this.resultMessage = null;
    this.errorText = null;
    this.progressText = null;
    this.progressPct = 0;
    this.emit();
    try {
      const res = await Bridge.localsendSendFiles(
        this.selectedDevice,
        this.files.map((f) => f.path),
      );
      this.progressText = null;
      if (res && res.sent === 0) {
        this.sentDone = false;
        this.errorText = res.message || "Skipped by receiver";
        this.emit();
        return false;
      }
      this.sentDone = true;
      this.resultMessage = res && res.failed > 0 ? res.message : null;
      this.emit();
      return true;
    } catch (err) {
      this.errorText = err instanceof Error ? err.message : String(err);
      this.emit();
      return false;
    } finally {
      this.sending = false;
      this.progressText = null;
      this.progressPct = 0;
      this.emit();
    }
  }
}

export const SendQueue = new SendStore();
