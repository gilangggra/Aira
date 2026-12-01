import assert from "node:assert/strict";
import test from "node:test";

import {
  addShelfEntries,
  formatShelfSize,
  removeShelfEntry,
  shelfFileCategory,
} from "../src/core/shelf.ts";

test("formatShelfSize formats bytes, KB, MB, and GB cleanly", () => {
  assert.equal(formatShelfSize(0), "0 B");
  assert.equal(formatShelfSize(512), "512 B");
  assert.equal(formatShelfSize(2048), "2.0 KB");
  assert.equal(formatShelfSize(15 * 1024), "15 KB");
  assert.equal(formatShelfSize(3.5 * 1024 * 1024), "3.5 MB");
});

test("shelfFileCategory classifies common file extensions", () => {
  assert.equal(shelfFileCategory("png"), "image");
  assert.equal(shelfFileCategory(".pdf"), "doc");
  assert.equal(shelfFileCategory("ts"), "code");
  assert.equal(shelfFileCategory("zip"), "archive");
  assert.equal(shelfFileCategory("mp4"), "media");
  assert.equal(shelfFileCategory("bin"), "file");
});

test("addShelfEntries deduplicates by path and removeShelfEntry removes by id", () => {
  let list = addShelfEntries([], [
    { name: "report.pdf", path: "C:/docs/report.pdf", size: 1200, ext: "pdf" },
    { name: "photo.png", path: "C:/pics/photo.png", size: 4800, ext: "png" },
  ], 1000);
  assert.equal(list.length, 2);

  // Re-adding report.pdf updates timestamp without duplicating
  list = addShelfEntries(list, [
    { name: "report.pdf", path: "C:/docs/report.pdf", size: 1250, ext: "pdf" },
  ], 2000);
  assert.equal(list.length, 2);
  assert.equal(list[0].name, "report.pdf");
  assert.equal(list[0].size, 1250);

  list = removeShelfEntry(list, list[0].id);
  assert.equal(list.length, 1);
  assert.equal(list[0].name, "photo.png");
});
