import assert from "node:assert/strict";
import test from "node:test";

import { formatFriendlyError } from "../src/core/errors.ts";

test("formatFriendlyError classifies Google Free Tier limit: 0 with model name", () => {
  const raw =
    "Error: Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-2.5-flash-preview-image";
  const res = formatFriendlyError(raw);
  assert.equal(res.isError, true);
  assert.match(res.summary, /Free Tier \(limit: 0\)/);
  assert.match(res.summary, /\(gemini-2\.5-flash-preview-image\)/);
  assert.ok(res.detail && res.detail.includes("generativelanguage.googleapis.com"));
});

test("formatFriendlyError classifies auth, 429, 404, context limit, and network errors", () => {
  assert.match(formatFriendlyError("HTTP 401: invalid_api_key").summary, /API key/i);
  assert.match(formatFriendlyError("429 Too Many Requests: rate limit reached").summary, /quota exceeded/i);
  assert.match(formatFriendlyError("404 model_not_found: model: foo-bar").summary, /unavailable.*\(foo-bar\)/i);
  assert.match(formatFriendlyError("context_length_exceeded: maximum context length").summary, /too long/i);
  assert.match(formatFriendlyError("ECONNREFUSED 127.0.0.1:11434").summary, /Connection failed/i);
});

test("formatFriendlyError preserves short plain informational notes without extra detail", () => {
  const note = formatFriendlyError("Copied: paste it into the session's terminal.");
  assert.equal(note.isError, false);
  assert.equal(note.summary, "Copied: paste it into the session's terminal.");
  assert.equal(note.detail, undefined);
});
