import type { OpenClawConfig } from "openclaw/plugin-sdk";
import { resolveLinqAccount } from "./accounts.js";
import { linqFetch, normalizeLinqHandle, type LinqMessage } from "./types.js";

export type LinqSendOpts = {
  accountId?: string;
  cfg?: OpenClawConfig;
  replyToMessageId?: string;
  preferredService?: "iMessage" | "RCS" | "SMS";
  effect?: { type: "screen" | "bubble"; name: string };
  idempotencyKey?: string;
};

export type LinqSendResult = {
  success: boolean;
  messageId: string;
  chatId?: string;
};

/**
 * Extract text and media parts from a Linq message response.
 */
function extractMessageId(data: unknown): string {
  if (!data || typeof data !== "object") return "unknown";
  const record = data as Record<string, unknown>;
  // Response from create chat includes a message object
  const message = record.message as Record<string, unknown> | undefined;
  const candidates = [
    record.id,
    message?.id,
    record.messageId,
    record.message_id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  return "unknown";
}

function extractChatId(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const record = data as Record<string, unknown>;
  const chat = record.chat as Record<string, unknown> | undefined;
  const candidates = [record.chat_id, chat?.id, record.chatId];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  return undefined;
}

/**
 * Send a text message to an existing Linq chat.
 */
export async function sendLinqMessageToChat(
  chatId: string,
  text: string,
  apiKey: string,
  opts: LinqSendOpts = {},
): Promise<LinqSendResult> {
  const parts: Array<{ type: string; value: string }> = [];
  if (text.trim()) {
    parts.push({ type: "text", value: text });
  }

  const message: Record<string, unknown> = { parts };
  if (opts.replyToMessageId) {
    message.reply_to = { message_id: opts.replyToMessageId };
  }
  if (opts.preferredService) {
    message.preferred_service = opts.preferredService;
  }
  if (opts.effect) {
    message.effect = opts.effect;
  }
  if (opts.idempotencyKey) {
    message.idempotency_key = opts.idempotencyKey;
  }
  const body = { message };

  const res = await linqFetch(`/chats/${chatId}/messages`, apiKey, {
    method: "POST",
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Linq send failed (${res.status}): ${errorText || "unknown"}`);
  }

  const data = await res.json().catch(() => null);
  return {
    success: true,
    messageId: extractMessageId(data),
    chatId,
  };
}

/**
 * Create a new Linq chat with an initial message.
 * Returns the chat ID and message ID.
 */
export async function createLinqChatAndSend(params: {
  apiKey: string;
  from: string;
  to: string[];
  text: string;
  preferredService?: "iMessage" | "RCS" | "SMS";
  effect?: { type: "screen" | "bubble"; name: string };
}): Promise<LinqSendResult> {
  const parts: Array<{ type: string; value: string }> = [];
  if (params.text.trim()) {
    parts.push({ type: "text", value: params.text });
  }

  const body: Record<string, unknown> = {
    from: params.from,
    to: params.to,
    message: { parts },
  };
  if (params.preferredService) {
    body.preferred_service = params.preferredService;
  }
  if (params.effect) {
    body.effect = params.effect;
  }

  const res = await linqFetch("/chats", params.apiKey, {
    method: "POST",
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Linq create chat failed (${res.status}): ${errorText || "unknown"}`);
  }

  const data = await res.json().catch(() => null);
  return {
    success: true,
    messageId: extractMessageId(data),
    chatId: extractChatId(data),
  };
}

/**
 * High-level send: looks up or creates a chat, then sends a message.
 */
export async function sendLinqMessage(
  to: string,
  text: string,
  opts: LinqSendOpts = {},
): Promise<LinqSendResult> {
  if (!text.trim()) {
    throw new Error("Linq send requires text");
  }

  const account = resolveLinqAccount({
    cfg: opts.cfg ?? {},
    accountId: opts.accountId,
  });
  const apiKey = account.config.apiKey?.trim();
  const fromNumber = account.config.fromNumber?.trim();
  if (!apiKey) {
    throw new Error("Linq apiKey is required");
  }
  if (!fromNumber) {
    throw new Error("Linq fromNumber is required");
  }

  const target = normalizeLinqHandle(to);
  const preferredService =
    opts.preferredService ?? account.config.preferredService ?? undefined;

  // Check if `to` looks like a chat ID (UUID format)
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    target,
  );
  if (isUuid) {
    return sendLinqMessageToChat(target, text, apiKey, {
      ...opts,
      preferredService,
    });
  }

  // Try to find existing chat by listing chats filtered by from number
  const encodedFrom = encodeURIComponent(fromNumber);
  const listRes = await linqFetch(
    `/chats?from=${encodedFrom}&limit=100`,
    apiKey,
  );

  if (listRes.ok) {
    const listData = (await listRes.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    const chats = Array.isArray(listData?.data) ? listData!.data : [];
    for (const chat of chats) {
      const chatRecord = chat as Record<string, unknown>;
      const participants = Array.isArray(chatRecord.participants)
        ? chatRecord.participants
        : [];
      for (const p of participants) {
        const participant = p as Record<string, unknown>;
        const handle =
          typeof participant.handle === "string"
            ? normalizeLinqHandle(participant.handle)
            : "";
        if (handle && handle === target) {
          const chatId =
            typeof chatRecord.id === "string" ? chatRecord.id : "";
          if (chatId) {
            return sendLinqMessageToChat(chatId, text, apiKey, {
              ...opts,
              preferredService,
            });
          }
        }
      }
    }
  }

  // No existing chat found — create a new one
  return createLinqChatAndSend({
    apiKey,
    from: fromNumber,
    to: [target],
    text,
    preferredService,
  });
}

/**
 * Send media (URL-based) to a Linq chat.
 */
export async function sendLinqMedia(params: {
  cfg: OpenClawConfig;
  to: string;
  mediaUrl?: string;
  mediaPath?: string;
  caption?: string;
  accountId?: string;
  replyToMessageId?: string;
}): Promise<LinqSendResult> {
  // For now, send media URL as text (Linq API requires file upload for media parts)
  // TODO: implement proper media upload via Linq API
  const text = params.caption
    ? `${params.caption}\n${params.mediaUrl ?? params.mediaPath ?? ""}`
    : params.mediaUrl ?? params.mediaPath ?? "";

  return sendLinqMessage(params.to, text, {
    cfg: params.cfg,
    accountId: params.accountId,
    replyToMessageId: params.replyToMessageId,
  });
}
