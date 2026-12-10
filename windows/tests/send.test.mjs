import assert from "node:assert/strict";
import test from "node:test";
import { internals } from "./tauri.mjs";

import { hexToCmykString, normalizeHexColor } from "../src/core/clipboard.ts";
import {
  SendStore,
  deviceKindLabel,
  formatDeviceSubtitle,
  shelfItemsToSendFiles,
} from "../src/core/send.ts";

test("deviceKindLabel maps mobile/tablet vs laptop/desktop cleanly", () => {
  assert.equal(deviceKindLabel("mobile"), "phone");
  assert.equal(deviceKindLabel("Tablet"), "phone");
  assert.equal(deviceKindLabel("desktop"), "laptop");
});

test("formatDeviceSubtitle formats LocalSend protocol and IP", () => {
  assert.equal(
    formatDeviceSubtitle({ protocol: "https", ip: "192.168.1.24" }),
    "LocalSend · 192.168.1.24",
  );
  assert.equal(
    formatDeviceSubtitle({ protocol: "http", ip: "10.0.0.5" }),
    "LocalSend (HTTP) · 10.0.0.5",
  );
});

test("shelfItemsToSendFiles maps shelf items preserving order and metadata", () => {
  const mapped = shelfItemsToSendFiles([
    { id: "1", name: "photo.png", path: "C:/a/photo.png", size: 2048, ext: "png", addedAt: 10 },
  ]);
  assert.equal(mapped.length, 1);
  assert.equal(mapped[0].name, "photo.png");
  assert.equal(mapped[0].path, "C:/a/photo.png");
});

test("SendStore manages queued files, mode switching, and device selection", async () => {
  const store = new SendStore();
  const prevInvoke = internals.invoke;
  internals.invoke = async (cmd, args) => {
    if (cmd === "shelf_stat_files") {
      return [{ name: "clip.mp4", path: args.paths[0], size: 4096, ext: "mp4" }];
    }
    return prevInvoke(cmd, args);
  };
  try {
    await store.addPaths(["C:/docs/clip.mp4"]);
    assert.equal(store.files.length, 1);
    assert.equal(store.files[0].name, "clip.mp4");

    store.selectDevice({
      id: "dev1",
      alias: "My Phone",
      deviceType: "mobile",
      ip: "192.168.1.24",
      port: 53317,
      protocol: "https",
      version: "2.0",
    });
    assert.equal(store.selectedDevice?.alias, "My Phone");

    store.setMode("qr");
    assert.equal(store.mode, "qr");
    store.removeFile(store.files[0].id);
    assert.equal(store.files.length, 0);
  } finally {
    internals.invoke = prevInvoke;
  }
});

test("normalizeHexColor and hexToCmykString convert HEX colors accurately", () => {
  assert.equal(normalizeHexColor("#7c5cff"), "#7C5CFF");
  assert.equal(normalizeHexColor("#fff"), "#FFFFFF");
  assert.equal(hexToCmykString("#7C5CFF"), "cmyk(51%, 64%, 0%, 0%)");
  assert.equal(hexToCmykString("#000000"), "cmyk(0%, 0%, 0%, 100%)");
});

test("SendStore discards stale refreshQr responses when mode changes mid-flight", async () => {
  const store = new SendStore();
  const prevInvoke = internals.invoke;
  let resolveQr;
  let stopped = 0;
  internals.invoke = async (cmd, args) => {
    if (cmd === "shelf_stat_files") {
      return [{ name: "doc.pdf", path: args.paths[0], size: 1024, ext: "pdf" }];
    }
    if (cmd === "localsend_start_qr") {
      return new Promise((r) => {
        resolveQr = r;
      });
    }
    if (cmd === "localsend_stop_qr") {
      stopped++;
      return { active: false, url: null, qrSvg: null, fileCount: 0, downloads: 0 };
    }
    return prevInvoke(cmd, args);
  };
  try {
    await store.addPaths(["C:/docs/doc.pdf"]);
    store.setMode("qr");
    assert.ok(resolveQr, "refreshQr started localsend_start_qr");

    // User switches back to localsend before QR server finishes starting
    store.setMode("localsend");
    const stopCountBeforeStale = stopped;
    resolveQr({ active: true, url: "http://192.168.1.10:1234/dl/abc", qrSvg: "<svg/>", fileCount: 1, downloads: 0 });
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(store.mode, "localsend");
    assert.equal(store.qrStatus, null);
    assert.ok(stopped > stopCountBeforeStale, "stale QR session is stopped on backend");
  } finally {
    internals.invoke = prevInvoke;
  }
});

test("SendStore.sendNow clears progressText and progressPct on failure", async () => {
  const store = new SendStore();
  const prevInvoke = internals.invoke;
  internals.invoke = async (cmd, args) => {
    if (cmd === "shelf_stat_files") {
      return [{ name: "big.zip", path: args.paths[0], size: 2048, ext: "zip" }];
    }
    if (cmd === "localsend_send_files") {
      store.progressText = "big.zip (1/1)";
      store.progressPct = 42;
      throw new Error("Connection reset");
    }
    return prevInvoke(cmd, args);
  };
  try {
    await store.addPaths(["C:/docs/big.zip"]);
    store.selectDevice({
      id: "dev2",
      alias: "Phone",
      deviceType: "mobile",
      ip: "192.168.1.30",
      port: 53317,
      protocol: "https",
      version: "2.0",
    });
    const ok = await store.sendNow();
    assert.equal(ok, false);
    assert.equal(store.sending, false);
    assert.equal(store.progressText, null);
    assert.equal(store.progressPct, 0);
    assert.match(store.errorText ?? "", /Connection reset/);
  } finally {
    internals.invoke = prevInvoke;
  }
});
