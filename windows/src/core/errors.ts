// Friendly, concise error classification for AI providers, agents, and background tasks.

import { N_, t } from "../i18n/i18n";

export interface FriendlyError {
  /** Short, human-readable cause suitable for a 1-2 line card title. */
  summary: string;
  /** Optional cleaned raw detail (omitted when identical to summary). */
  detail?: string;
  /** True when the message looks like an error rather than an informational note. */
  isError: boolean;
}

const MODEL_RE = /\bmodel:\s*([a-zA-Z0-9._:/-]+)/i;

function extractModel(raw: string): string | null {
  const m = raw.match(MODEL_RE);
  return m ? m[1] : null;
}

function cleanRawDetail(raw: string): string {
  return raw
    .replace(/^Error:\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Classifies raw provider/agent errors into a clear summary + bounded detail
 * so long API payloads never overflow the notch.
 */
export function formatFriendlyError(raw: string, fallbackSummary?: string): FriendlyError {
  const cleaned = cleanRawDetail(raw);
  if (!cleaned) {
    return {
      summary: fallbackSummary ? t(fallbackSummary) : t("Session stopped on an error."),
      isError: true,
    };
  }

  const lower = cleaned.toLowerCase();
  const model = extractModel(cleaned);
  const modelSuffix = model ? ` (${model})` : "";

  if (
    (lower.includes("limit: 0") || lower.includes("free_tier") || lower.includes("free tier")) &&
    (lower.includes("quota") || lower.includes("exceeded") || lower.includes("rate"))
  ) {
    return {
      summary: `${t(N_("Model unavailable on Free Tier (limit: 0). Switch to another model."))}${modelSuffix}`,
      detail: cleaned,
      isError: true,
    };
  }

  if (
    lower.includes("quota") ||
    lower.includes("rate limit") ||
    lower.includes("rate_limit") ||
    lower.includes("too many requests") ||
    /\b429\b/.test(lower)
  ) {
    return {
      summary: `${t(N_("Rate limit or quota exceeded. Wait a moment or switch model."))}${modelSuffix}`,
      detail: cleaned,
      isError: true,
    };
  }

  if (
    lower.includes("invalid_api_key") ||
    lower.includes("incorrect api key") ||
    lower.includes("api key not valid") ||
    lower.includes("unauthorized") ||
    lower.includes("authentication") ||
    lower.includes("permission_denied") ||
    /\b(?:401|403)\b/.test(lower)
  ) {
    return {
      summary: t(N_("Invalid or missing API key. Check your key in Settings.")),
      detail: cleaned,
      isError: true,
    };
  }

  if (
    lower.includes("model_not_found") ||
    lower.includes("not found for api version") ||
    lower.includes("does not exist") ||
    /\b404\b/.test(lower)
  ) {
    return {
      summary: `${t(N_("Selected model is unavailable. Try another model."))}${modelSuffix}`,
      detail: cleaned,
      isError: true,
    };
  }

  if (
    lower.includes("context_length") ||
    lower.includes("maximum context") ||
    lower.includes("too many tokens") ||
    lower.includes("payload too large") ||
    /\b413\b/.test(lower)
  ) {
    return {
      summary: t(N_("Message is too long for this model's context limit.")),
      detail: cleaned,
      isError: true,
    };
  }

  if (
    lower.includes("econnrefused") ||
    lower.includes("failed to fetch") ||
    lower.includes("timed out") ||
    lower.includes("timeout") ||
    lower.includes("unreachable") ||
    lower.includes("connection refused") ||
    lower.includes("network error")
  ) {
    return {
      summary: t(N_("Connection failed or timed out. Check your internet or local server.")),
      detail: cleaned,
      isError: true,
    };
  }

  // Short plain notes (like "Copied: paste it into the session's terminal.") stay as-is.
  if (cleaned.length <= 100 && !lower.includes("error") && !lower.includes("failed")) {
    return {
      summary: cleaned,
      isError: false,
    };
  }

  const short = cleaned.length > 96 ? `${cleaned.slice(0, 93).trimEnd()}…` : cleaned;
  return {
    summary: fallbackSummary ? t(fallbackSummary) : short,
    detail: cleaned !== short || fallbackSummary ? cleaned : undefined,
    isError: true,
  };
}
