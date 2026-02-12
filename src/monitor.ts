import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import crypto from "node:crypto";
import type { OpenClawConfig } from "openclaw/plugin-sdk";
import {
  createReplyPrefixOptions,
  logInboundDrop,
  resolveControlCommandGate,
} from "openclaw/plugin-sdk";
import type { ResolvedLinqAccount } from "./accounts.js";
import type { LinqAccountConfig, LinqMessage, LinqMessagePart } from "./types.js";
import { normalizeLinqHandle, linqFetch } from "./types.js";
import { getLinqRuntime } from "./runtime.js";
import { sendLinqMessage, sendLinqMessageToChat } from "./send.js";

// ── Types ──────────────────────────────────────────────────────────────────

export type LinqRuntimeEnv = {
  log?: (message: string) => void;
  error?: (message: string) => void;
};

export type LinqMonitorOptions = {
  account: ResolvedLinqAccount;
  config: OpenClawConfig;
  runtime: LinqRuntimeEnv;
  abortSignal: AbortSignal;
  statusSink?: (patch: { lastInboundAt?: number; lastOutboundAt?: number }) => void;
  webhookPath?: string;
};

type WebhookTarget = {
  account: ResolvedLinqAccount;
  config: OpenClawConfig;
  runtime: LinqRuntimeEnv;
  core: ReturnType<typeof getLinqRuntime>;
  path: string;
  statusSink?: (patch: { lastInboundAt?: number; lastOutboundAt?: number }) => void;
};

type NormalizedWebhookMessage = {
  messageId: string;
  chatId: string;
  senderId: string;
  senderName?: string;
  text: string;
  isGroup: boolean;
  isFromMe: boolean;
  service?: string;
  timestamp?: number;
  replyToId?: string;
  mediaUrls?: string[];
  mediaTypes?: string[];
  participants?: string[];
  chatName?: string;
};

// ── State ──────────────────────────────────────────────────────────────────

const DEFAULT_WEBHOOK_PATH = "/linq-webhook";
const DEFAULT_TEXT_LIMIT = 4000;
const webhookTargets = new Map<string, WebhookTarget[]>();

// Short ID system for token savings
const shortIdToUuid = new Map<string, string>();
const uuidToShortId = new Map<string, string>();
let shortIdCounter = 0;

function generateShortId(): string {
  shortIdCounter += 1;
  return String(shortIdCounter);
}

function rememberMessageId(messageId: string): string {
  const trimmed = messageId.trim();
  if (!trimmed) return "";
  let shortId = uuidToShortId.get(trimmed);
  if (!shortId) {
    shortId = generateShortId();
    shortIdToUuid.set(shortId, trimmed);
    uuidToShortId.set(trimmed, shortId);
  }
  // Prune if too large
  if (shortIdToUuid.size > 2000) {
    const first = shortIdToUuid.keys().next().value as string | undefined;
    if (first) {
      const uuid = shortIdToUuid.get(first);
      shortIdToUuid.delete(first);
      if (uuid) uuidToShortId.delete(uuid);
    }
  }
  return shortId;
}

export function resolveLinqMessageId(
  shortOrUuid: string,
  opts?: { requireKnownShortId?: boolean },
): string {
  const trimmed = shortOrUuid.trim();
  if (!trimmed) return trimmed;
  if (/^\d+$/.test(trimmed)) {
    const uuid = shortIdToUuid.get(trimmed);
    if (uuid) return uuid;
    if (opts?.requireKnownShortId) {
      throw new Error(`Linq short message id "${trimmed}" is no longer available.`);
    }
  }
  return trimmed;
}

// ── Webhook registration ───────────────────────────────────────────────────

function normalizeWebhookPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "/";
  const withSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  if (withSlash.length > 1 && withSlash.endsWith("/")) {
    return withSlash.slice(0, -1);
  }
  return withSlash;
}

function registerLinqWebhookTarget(target: WebhookTarget): () => void {
  const key = normalizeWebhookPath(target.path);
  const normalizedTarget = { ...target, path: key };
  const existing = webhookTargets.get(key) ?? [];
  webhookTargets.set(key, [...existing, normalizedTarget]);
  return () => {
    const updated = (webhookTargets.get(key) ?? []).filter((e) => e !== normalizedTarget);
    if (updated.length > 0) {
      webhookTargets.set(key, updated);
    } else {
      webhookTargets.delete(key);
    }
  };
}

// ── Webhook signature verification ─────────────────────────────────────────

function verifyLinqSignature(
  rawBody: string,
  timestamp: string,
  signature: string,
  secret: string,
): boolean {
  const message = `${timestamp}.${rawBody}`;
  const expected = crypto.createHmac("sha256", secret).update(message).digest("hex");
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  } catch {
    return false;
  }
}

// ── Parse webhook payload ──────────────────────────────────────────────────

function normalizeWebhookMessage(payload: Record<string, unknown>): NormalizedWebhookMessage | null {
  // Linq webhook v3 payload structure:
  // { api_version, webhook_version, event_type, event_id, created_at, trace_id, partner_id,
  //   data: { id, parts, sender_handle, chat, direction, sent_at, service, ... } }
  const data = (payload.data ?? payload) as Record<string, unknown>;
  if (!data || typeof data !== "object") return null;

  const messageId = asString(data.id) ?? asString(data.message_id) ?? "";

  // Chat info is nested under data.chat
  const chat = data.chat as Record<string, unknown> | undefined;
  const chatId = asString(chat?.id) ?? asString(data.chat_id) ?? "";
  if (!messageId && !chatId) return null;

  // Extract sender — webhook uses sender_handle (not from_handle)
  const senderHandle = (data.sender_handle ?? data.from_handle) as Record<string, unknown> | undefined;
  const senderId = asString(senderHandle?.handle) ?? asString(data.from) ?? "";
  const senderName = asString(senderHandle?.display_name) ?? asString(senderHandle?.id) ?? undefined;
  const isFromMe = Boolean(
    senderHandle?.is_me ??
    data.is_from_me ??
    (asString(data.direction) === "outbound"),
  );

  // Extract text and media from parts
  const parts = Array.isArray(data.parts) ? data.parts : [];
  const textParts: string[] = [];
  const mediaUrls: string[] = [];
  const mediaTypes: string[] = [];

  for (const part of parts) {
    const p = part as Record<string, unknown>;
    if (p.type === "text" && typeof p.value === "string") {
      textParts.push(p.value);
    } else if (p.type === "media") {
      if (typeof p.url === "string") mediaUrls.push(p.url);
      if (typeof p.mime_type === "string") mediaTypes.push(p.mime_type);
    }
  }

  const text = textParts.join("\n");

  // Determine if group chat — from chat.is_group or participant count
  const isGroupFromChat = chat?.is_group === true;
  const chatHandles = Array.isArray(chat?.handles) ? (chat.handles as Record<string, unknown>[]) : [];
  const participantHandles: string[] = [];
  for (const h of chatHandles) {
    const handle = asString(h.handle);
    if (handle) participantHandles.push(handle);
  }
  const isGroup = isGroupFromChat || participantHandles.length > 2;

  // Reply context
  const replyTo = data.reply_to as Record<string, unknown> | undefined;
  const replyToId = asString(replyTo?.message_id) ?? undefined;

  // Timestamp
  const sentAt = asString(data.sent_at) ?? asString(data.created_at);
  const timestamp = sentAt ? new Date(sentAt).getTime() : Date.now();

  // Chat name (for group chats)
  const chatName = asString(chat?.display_name) ?? asString(chat?.name) ?? undefined;

  return {
    messageId,
    chatId,
    senderId,
    senderName,
    text,
    isGroup,
    isFromMe,
    service: asString(data.service) ?? undefined,
    timestamp,
    replyToId,
    mediaUrls: mediaUrls.length > 0 ? mediaUrls : undefined,
    mediaTypes: mediaTypes.length > 0 ? mediaTypes : undefined,
    participants: participantHandles.length > 0 ? participantHandles : undefined,
    chatName,
  };
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

// ── Read request body ──────────────────────────────────────────────────────

async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  return await new Promise<string | null>((resolve) => {
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      resolve(raw.trim() || null);
    });
    req.on("error", () => resolve(null));
  });
}

// ── Process inbound message ────────────────────────────────────────────────

function isAllowedLinqSender(params: {
  allowFrom: string[];
  sender: string;
}): boolean {
  if (params.allowFrom.length === 0) return false;
  if (params.allowFrom.includes("*")) return true;
  const normalized = normalizeLinqHandle(params.sender);
  return params.allowFrom.some(
    (entry) => normalizeLinqHandle(String(entry)) === normalized,
  );
}

async function processMessage(
  message: NormalizedWebhookMessage,
  target: WebhookTarget,
): Promise<void> {
  const { account, config, runtime, core, statusSink } = target;

  if (message.isFromMe) return;

  const text = message.text.trim();
  if (!text && (!message.mediaUrls || message.mediaUrls.length === 0)) {
    return;
  }

  const isGroup = message.isGroup;
  const rawBody = text || "<media:attachment>";

  const dmPolicy = account.config.dmPolicy ?? "pairing";
  const groupPolicy = account.config.groupPolicy ?? "allowlist";
  const configAllowFrom = (account.config.allowFrom ?? []).map((e) => String(e));
  const configGroupAllowFrom = (account.config.groupAllowFrom ?? []).map((e) => String(e));
  const storeAllowFrom = await core.channel.pairing
    .readAllowFromStore("linq")
    .catch(() => []);
  const effectiveAllowFrom = [...configAllowFrom, ...storeAllowFrom]
    .map((e) => String(e).trim())
    .filter(Boolean);
  const effectiveGroupAllowFrom = [
    ...(configGroupAllowFrom.length > 0 ? configGroupAllowFrom : configAllowFrom),
    ...storeAllowFrom,
  ]
    .map((e) => String(e).trim())
    .filter(Boolean);

  if (isGroup) {
    if (groupPolicy === "disabled") return;
    if (groupPolicy === "allowlist") {
      // Check sender and chat against allowlist
      const senderAllowed = isAllowedLinqSender({
        allowFrom: effectiveGroupAllowFrom,
        sender: message.senderId,
      });
      if (!senderAllowed) return;
    }
  } else {
    if (dmPolicy === "disabled") return;
    if (dmPolicy !== "open") {
      const allowed = isAllowedLinqSender({
        allowFrom: effectiveAllowFrom,
        sender: message.senderId,
      });
      if (!allowed) {
        if (dmPolicy === "pairing") {
          const apiKey = account.config.apiKey?.trim();
          const { code, created } = await core.channel.pairing.upsertPairingRequest({
            channel: "linq",
            id: message.senderId,
            meta: { name: message.senderName },
          });
          runtime.log?.(`[linq] pairing request sender=${message.senderId} created=${created}`);
          if (created && apiKey && message.chatId) {
            try {
              await sendLinqMessageToChat(
                message.chatId,
                core.channel.pairing.buildPairingReply({
                  channel: "linq",
                  idLine: `Your Linq sender id: ${message.senderId}`,
                  code,
                }),
                apiKey,
              );
              statusSink?.({ lastOutboundAt: Date.now() });
            } catch (err) {
              runtime.error?.(
                `[linq] pairing reply failed sender=${message.senderId}: ${String(err)}`,
              );
            }
          }
        }
        return;
      }
    }
  }

  const peerId = isGroup ? (message.chatId || "group") : message.senderId;
  const route = core.channel.routing.resolveAgentRoute({
    cfg: config,
    channel: "linq",
    accountId: account.accountId,
    peer: { kind: isGroup ? "group" : "dm", id: peerId },
  });

  // Mention gating for group chats
  const mentionRegexes = core.channel.mentions.buildMentionRegexes(config, route.agentId);
  const wasMentioned = isGroup
    ? core.channel.mentions.matchesMentionPatterns(text, mentionRegexes)
    : true;
  const canDetectMention = mentionRegexes.length > 0;
  const requireMention = core.channel.groups.resolveRequireMention({
    cfg: config,
    channel: "linq",
    groupId: peerId,
    accountId: account.accountId,
  });

  // Command gating
  const useAccessGroups = config.commands?.useAccessGroups !== false;
  const hasControlCmd = core.channel.text.hasControlCommand(text, config);
  const ownerAllowed =
    effectiveAllowFrom.length > 0
      ? isAllowedLinqSender({ allowFrom: effectiveAllowFrom, sender: message.senderId })
      : false;
  const commandGate = resolveControlCommandGate({
    useAccessGroups,
    authorizers: [
      { configured: effectiveAllowFrom.length > 0, allowed: ownerAllowed },
    ],
    allowTextCommands: true,
    hasControlCommand: hasControlCmd,
  });
  const commandAuthorized = isGroup ? commandGate.commandAuthorized : (dmPolicy === "open" || ownerAllowed);

  if (isGroup && commandGate.shouldBlock) {
    logInboundDrop({
      log: (msg) => runtime.log?.(`[linq] ${msg}`),
      channel: "linq",
      reason: "control command (unauthorized)",
      target: message.senderId,
    });
    return;
  }

  const shouldBypassMention =
    isGroup && requireMention && !wasMentioned && commandAuthorized && hasControlCmd;
  const effectiveWasMentioned = wasMentioned || shouldBypassMention;

  if (isGroup && requireMention && canDetectMention && !wasMentioned && !shouldBypassMention) {
    return;
  }

  // Remember message for short ID
  const messageShortId = message.messageId ? rememberMessageId(message.messageId) : undefined;

  // Download media if present
  let mediaUrls: string[] = [];
  let mediaPaths: string[] = [];
  let mediaTypes: string[] = [];
  if (message.mediaUrls && message.mediaUrls.length > 0) {
    for (let i = 0; i < message.mediaUrls.length; i++) {
      try {
        const mediaUrl = message.mediaUrls[i];
        const res = await fetch(mediaUrl);
        if (res.ok) {
          const buffer = new Uint8Array(await res.arrayBuffer());
          const contentType = message.mediaTypes?.[i] ?? res.headers.get("content-type") ?? "application/octet-stream";
          const saved = await core.channel.media.saveMediaBuffer(
            buffer,
            contentType,
            "inbound",
            8 * 1024 * 1024,
          );
          mediaPaths.push(saved.path);
          mediaUrls.push(saved.path);
          if (saved.contentType) mediaTypes.push(saved.contentType);
        }
      } catch (err) {
        runtime.error?.(`[linq] media download failed: ${String(err)}`);
      }
    }
  }

  // Build reply context
  let replyToShortId: string | undefined;
  if (message.replyToId) {
    replyToShortId = uuidToShortId.get(message.replyToId);
  }
  const replyTag =
    replyToShortId || message.replyToId
      ? `[[reply_to:${replyToShortId || message.replyToId}]]`
      : "";
  const baseBody = replyTag ? `${replyTag} ${rawBody}` : rawBody;

  const fromLabel = isGroup ? undefined : message.senderName || `user:${message.senderId}`;
  const groupSubject = isGroup ? (message.chatName || undefined) : undefined;

  const storePath = core.channel.session.resolveStorePath(config.session?.store, {
    agentId: route.agentId,
  });
  const envelopeOptions = core.channel.reply.resolveEnvelopeFormatOptions(config);
  const previousTimestamp = core.channel.session.readSessionUpdatedAt({
    storePath,
    sessionKey: route.sessionKey,
  });
  const body = core.channel.reply.formatAgentEnvelope({
    channel: "Linq",
    from: fromLabel,
    timestamp: message.timestamp,
    previousTimestamp,
    envelope: envelopeOptions,
    body: baseBody,
  });

  const outboundTarget = message.chatId || message.senderId;
  const apiKey = account.config.apiKey?.trim() ?? "";

  const maybeEnqueueOutboundMessageId = (messageId?: string, snippet?: string) => {
    const trimmed = messageId?.trim();
    if (!trimmed || trimmed === "unknown") return;
    const shortId = rememberMessageId(trimmed);
    const displayId = shortId || trimmed;
    const preview = snippet ? ` "${snippet.slice(0, 12)}${snippet.length > 12 ? "…" : ""}"` : "";
    core.system.enqueueSystemEvent(`Assistant sent${preview} [message_id:${displayId}]`, {
      sessionKey: route.sessionKey,
      contextKey: `linq:outbound:${outboundTarget}:${trimmed}`,
    });
  };

  const ctxPayload = {
    Body: body,
    BodyForAgent: body,
    RawBody: rawBody,
    CommandBody: rawBody,
    BodyForCommands: rawBody,
    MediaUrl: mediaUrls[0],
    MediaUrls: mediaUrls.length > 0 ? mediaUrls : undefined,
    MediaPath: mediaPaths[0],
    MediaPaths: mediaPaths.length > 0 ? mediaPaths : undefined,
    MediaType: mediaTypes[0],
    MediaTypes: mediaTypes.length > 0 ? mediaTypes : undefined,
    From: isGroup ? `group:${peerId}` : `linq:${message.senderId}`,
    To: `linq:${outboundTarget}`,
    SessionKey: route.sessionKey,
    AccountId: route.accountId,
    ChatType: isGroup ? "group" : "direct",
    ConversationLabel: fromLabel,
    ReplyToId: replyToShortId || message.replyToId,
    ReplyToIdFull: message.replyToId,
    GroupSubject: groupSubject,
    SenderName: message.senderName || undefined,
    SenderId: message.senderId,
    Provider: "linq",
    Surface: "linq",
    MessageSid: messageShortId || message.messageId,
    MessageSidFull: message.messageId,
    Timestamp: message.timestamp,
    OriginatingChannel: "linq",
    OriginatingTo: `linq:${outboundTarget}`,
    WasMentioned: effectiveWasMentioned,
    CommandAuthorized: commandAuthorized,
  };

  // Mark as read
  if (account.config.sendReadReceipts !== false && apiKey && message.chatId) {
    linqFetch(`/chats/${message.chatId}/read`, apiKey, { method: "POST" }).catch((err) => {
      runtime.error?.(`[linq] mark read failed: ${String(err)}`);
    });
  }

  // Typing indicator
  const startTyping = () => {
    if (apiKey && message.chatId) {
      linqFetch(`/chats/${message.chatId}/typing`, apiKey, { method: "POST" }).catch(() => {});
    }
  };
  const stopTyping = () => {
    if (apiKey && message.chatId) {
      linqFetch(`/chats/${message.chatId}/typing`, apiKey, { method: "DELETE" }).catch(() => {});
    }
  };

  try {
    const { onModelSelected, ...prefixOptions } = createReplyPrefixOptions({
      cfg: config,
      agentId: route.agentId,
      channel: "linq",
      accountId: account.accountId,
    });

    await core.channel.reply.dispatchReplyWithBufferedBlockDispatcher({
      ctx: ctxPayload,
      cfg: config,
      dispatcherOptions: {
        ...prefixOptions,
        deliver: async (payload, info) => {
          const textLimit =
            account.config.textChunkLimit && account.config.textChunkLimit > 0
              ? account.config.textChunkLimit
              : DEFAULT_TEXT_LIMIT;
          const tableMode = core.channel.text.resolveMarkdownTableMode({
            cfg: config,
            channel: "linq",
            accountId: account.accountId,
          });
          const converted = core.channel.text.convertMarkdownTables(payload.text ?? "", tableMode);
          const chunks = core.channel.text.chunkMarkdownText(converted, textLimit);
          if (!chunks.length && converted) chunks.push(converted);
          if (!chunks.length) return;

          for (const chunk of chunks) {
            const result = await sendLinqMessageToChat(outboundTarget, chunk, apiKey, {
              replyToMessageId: undefined,
            });
            maybeEnqueueOutboundMessageId(result.messageId, chunk);
            statusSink?.({ lastOutboundAt: Date.now() });
          }
        },
        onReplyStart: async () => {
          startTyping();
        },
        onIdle: async () => {},
        onError: (err) => {
          runtime.error?.(`Linq reply failed: ${String(err)}`);
        },
      },
      replyOptions: {
        onModelSelected,
        disableBlockStreaming:
          typeof account.config.blockStreaming === "boolean"
            ? !account.config.blockStreaming
            : undefined,
      },
    });
  } finally {
    stopTyping();
  }
}

// ── HTTP webhook handler ───────────────────────────────────────────────────

export async function handleLinqWebhookRequest(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = normalizeWebhookPath(url.pathname);
  const targets = webhookTargets.get(path);
  if (!targets || targets.length === 0) return false;

  if (req.method !== "POST") {
    res.statusCode = 405;
    res.setHeader("Allow", "POST");
    res.end("Method Not Allowed");
    return true;
  }

  const rawBody = await readRawBody(req, 2 * 1024 * 1024);
  if (!rawBody) {
    res.statusCode = 400;
    res.end("invalid payload");
    return true;
  }

  // Extract webhook headers
  const eventType =
    (Array.isArray(req.headers["x-webhook-event"])
      ? req.headers["x-webhook-event"][0]
      : req.headers["x-webhook-event"]) ?? "";
  const timestamp =
    (Array.isArray(req.headers["x-webhook-timestamp"])
      ? req.headers["x-webhook-timestamp"][0]
      : req.headers["x-webhook-timestamp"]) ?? "";
  const signature =
    (Array.isArray(req.headers["x-webhook-signature"])
      ? req.headers["x-webhook-signature"][0]
      : req.headers["x-webhook-signature"]) ?? "";

  // Only process message.received events
  const relevantEvents = new Set([
    "message.received",
    "message.sent",
    "reaction.added",
    "reaction.removed",
  ]);
  if (eventType && !relevantEvents.has(eventType)) {
    res.statusCode = 200;
    res.end("ok");
    return true;
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    res.statusCode = 400;
    res.end("invalid json");
    return true;
  }

  // Verify signature and find matching targets
  const matching = targets.filter((target) => {
    const secret = target.account.config.webhookSecret?.trim();
    if (!secret) return true; // No secret configured — allow (dev mode)
    if (!signature || !timestamp) {
      return false;
    }
    // Reject webhooks older than 5 minutes
    const ts = parseInt(timestamp, 10);
    if (Number.isFinite(ts) && Math.abs(Date.now() / 1000 - ts) > 300) {
      return false;
    }
    return verifyLinqSignature(rawBody, timestamp, signature, secret);
  });

  if (matching.length === 0) {
    res.statusCode = 401;
    res.end("unauthorized");
    return true;
  }

  // Respond quickly
  res.statusCode = 200;
  res.end("ok");

  // Process asynchronously
  const message = normalizeWebhookMessage(payload);
  if (!message) return true;

  for (const target of matching) {
    target.statusSink?.({ lastInboundAt: Date.now() });
    processMessage(message, target).catch((err) => {
      target.runtime.error?.(
        `[${target.account.accountId}] Linq webhook processing failed: ${String(err)}`,
      );
    });
  }

  return true;
}

// ── Provider lifecycle ─────────────────────────────────────────────────────

export function resolveWebhookPathFromConfig(config?: LinqAccountConfig): string {
  const raw = config?.webhookPath?.trim();
  return raw ? normalizeWebhookPath(raw) : DEFAULT_WEBHOOK_PATH;
}

export async function monitorLinqProvider(options: LinqMonitorOptions): Promise<void> {
  const { account, config, runtime, abortSignal, statusSink } = options;
  const core = getLinqRuntime();
  const path = options.webhookPath?.trim() || DEFAULT_WEBHOOK_PATH;

  const unregister = registerLinqWebhookTarget({
    account,
    config,
    runtime,
    core,
    path,
    statusSink,
  });

  // Start standalone webhook HTTP server if serve config is present
  const serve = account.config.serve;
  let standaloneServer: http.Server | null = null;
  if (serve?.port) {
    const serverPort = serve.port;
    const serverBind = serve.bind ?? "127.0.0.1";
    const serverPath = normalizeWebhookPath(serve.path ?? DEFAULT_WEBHOOK_PATH);

    standaloneServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const reqPath = normalizeWebhookPath(url.pathname);

      // Health check
      if (reqPath === "/health" || reqPath === `${serverPath}/health`) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", channel: "linq" }));
        return;
      }

      if (reqPath !== serverPath) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }

      // Delegate to the standard webhook handler
      try {
        await handleLinqWebhookRequest(req, res);
      } catch (err) {
        runtime.error?.(`[linq] standalone webhook error: ${String(err)}`);
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end("internal error");
        }
      }
    });

    await new Promise<void>((resolve, reject) => {
      standaloneServer!.on("error", (err) => {
        runtime.error?.(`[linq] standalone server error: ${String(err)}`);
        reject(err);
      });
      standaloneServer!.listen(serverPort, serverBind, () => {
        runtime.log?.(
          `[${account.accountId}] Linq standalone webhook server on http://${serverBind}:${serverPort}${serverPath}`,
        );
        resolve();
      });
    });
  }

  return await new Promise((resolve) => {
    const stop = () => {
      unregister();
      if (standaloneServer) {
        standaloneServer.close(() => {
          runtime.log?.(`[${account.accountId}] Linq standalone webhook server stopped`);
        });
        standaloneServer = null;
      }
      resolve();
    };
    if (abortSignal?.aborted) {
      stop();
      return;
    }
    abortSignal?.addEventListener("abort", stop, { once: true });
    runtime.log?.(
      `[${account.accountId}] Linq webhook listening on ${normalizeWebhookPath(path)}`,
    );
  });
}
