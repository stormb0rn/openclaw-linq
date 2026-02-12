// ── Linq API types ──────────────────────────────────────────────────────────

export type DmPolicy = "pairing" | "allowlist" | "open" | "disabled";
export type GroupPolicy = "open" | "disabled" | "allowlist";

export type LinqGroupConfig = {
  requireMention?: boolean;
  tools?: { allow?: string[]; deny?: string[] };
};

export type LinqAccountConfig = {
  name?: string;
  enabled?: boolean;
  /** Linq Partner API bearer token. */
  apiKey?: string;
  /** HMAC signing secret for webhook verification. */
  webhookSecret?: string;
  /** Webhook path on the gateway HTTP server. */
  webhookPath?: string;
  /** Phone number to send from (E.164). */
  fromNumber?: string;
  /** Preferred service: imessage, rcs, or sms. */
  preferredService?: "iMessage" | "RCS" | "SMS";
  dmPolicy?: DmPolicy;
  allowFrom?: Array<string | number>;
  groupAllowFrom?: Array<string | number>;
  groupPolicy?: GroupPolicy;
  historyLimit?: number;
  dmHistoryLimit?: number;
  textChunkLimit?: number;
  blockStreaming?: boolean;
  sendReadReceipts?: boolean;
  groups?: Record<string, LinqGroupConfig>;
  /** Standalone webhook server config (bypasses gateway auth). */
  serve?: {
    port?: number;
    bind?: string;
    path?: string;
  };
};

export type LinqConfig = {
  accounts?: Record<string, LinqAccountConfig>;
} & LinqAccountConfig;

// ── Linq API response types ────────────────────────────────────────────────

export type LinqChatHandle = {
  id?: string;
  handle?: string;
  service?: string;
  status?: string;
  is_me?: boolean;
};

export type LinqReaction = {
  is_me?: boolean;
  handle?: LinqChatHandle;
  type?: string;
  custom_emoji?: string;
};

export type LinqMessagePart =
  | {
      type: "text";
      value: string;
      reactions?: LinqReaction[];
    }
  | {
      type: "media";
      id?: string;
      url?: string;
      filename?: string;
      mime_type?: string;
      size_bytes?: number;
      reactions?: LinqReaction[];
    };

export type LinqMessage = {
  id?: string;
  chat_id?: string;
  service?: string;
  preferred_service?: string;
  from_handle?: LinqChatHandle;
  parts?: LinqMessagePart[];
  reply_to?: { message_id?: string; part_index?: number };
  effect?: { type?: string; name?: string };
  is_from_me?: boolean;
  is_delivered?: boolean;
  is_read?: boolean;
  created_at?: string;
  updated_at?: string;
  sent_at?: string;
  delivered_at?: string;
  read_at?: string;
};

export type LinqChat = {
  id?: string;
  display_name?: string;
  participants?: LinqChatHandle[];
  created_at?: string;
  updated_at?: string;
};

// ── Linq API helpers ───────────────────────────────────────────────────────

const LINQ_BASE_URL = "https://api.linqapp.com/api/partner/v3";
const DEFAULT_TIMEOUT_MS = 15_000;

export function buildLinqApiUrl(path: string): string {
  return `${LINQ_BASE_URL}${path}`;
}

export async function linqFetch(
  path: string,
  apiKey: string,
  init: RequestInit = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Response> {
  const url = buildLinqApiUrl(path);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
        ...init.headers,
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Normalize phone number to E.164 format (strip spaces, dashes, parens).
 */
export function normalizeLinqHandle(raw: string): string {
  const stripped = raw.trim().replace(/[\s\-()]/g, "");
  // If it looks like a phone and lacks +, prepend +
  if (/^\d{10,15}$/.test(stripped)) {
    return `+${stripped}`;
  }
  return stripped;
}
