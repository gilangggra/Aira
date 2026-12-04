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
