import type { ChannelAccountSnapshot, ChannelPlugin, OpenClawConfig } from "openclaw/plugin-sdk";
import {
  applyAccountNameToChannelSection,
  buildChannelConfigSchema,
  DEFAULT_ACCOUNT_ID,
  deleteAccountFromConfigSection,
  formatPairingApproveHint,
  migrateBaseNameToDefaultAccount,
  normalizeAccountId,
  PAIRING_APPROVED_MESSAGE,
  setAccountEnabledInConfigSection,
} from "openclaw/plugin-sdk";
import {
  listLinqAccountIds,
  resolveDefaultLinqAccountId,
  resolveLinqAccount,
  type ResolvedLinqAccount,
} from "./accounts.js";
import { LinqConfigSchema } from "./config-schema.js";
import { monitorLinqProvider, resolveLinqMessageId, resolveWebhookPathFromConfig } from "./monitor.js";
import { sendLinqMessage, sendLinqMedia, sendLinqMessageToChat } from "./send.js";
import { normalizeLinqHandle, linqFetch } from "./types.js";

const meta = {
  id: "linq",
  label: "Linq",
  selectionLabel: "Linq (iMessage / RCS / SMS)",
  detailLabel: "Linq",
  blurb: "iMessage, RCS & SMS via the Linq cloud API.",
  aliases: ["lq"],
  order: 70,
  preferOver: ["imessage"],
};

export const linqPlugin: ChannelPlugin<ResolvedLinqAccount> = {
  id: "linq",
  meta,
  capabilities: {
    chatTypes: ["direct", "group"],
    media: true,
    reactions: true,
    edit: false,
    unsend: false,
    reply: true,
    effects: true,
    groupManagement: true,
  },
  threading: {
    buildToolContext: ({ context, hasRepliedRef }) => ({
      currentChannelId: context.To?.trim() || undefined,
      currentThreadTs: context.ReplyToIdFull ?? context.ReplyToId,
      hasRepliedRef,
    }),
  },
  reload: { configPrefixes: ["channels.linq"] },
  configSchema: buildChannelConfigSchema(LinqConfigSchema),
  config: {
    listAccountIds: (cfg) => listLinqAccountIds(cfg),
    resolveAccount: (cfg, accountId) => resolveLinqAccount({ cfg, accountId }),
    defaultAccountId: (cfg) => resolveDefaultLinqAccountId(cfg),
    setAccountEnabled: ({ cfg, accountId, enabled }) =>
      setAccountEnabledInConfigSection({
        cfg,
        sectionKey: "linq",
        accountId,
        enabled,
        allowTopLevel: true,
      }),
    deleteAccount: ({ cfg, accountId }) =>
      deleteAccountFromConfigSection({
        cfg,
        sectionKey: "linq",
        accountId,
        clearBaseFields: ["apiKey", "webhookSecret", "fromNumber", "name", "webhookPath"],
      }),
    isConfigured: (account) => account.configured,
    describeAccount: (account): ChannelAccountSnapshot => ({
      accountId: account.accountId,
      name: account.name,
      enabled: account.enabled,
      configured: account.configured,
    }),
    resolveAllowFrom: ({ cfg, accountId }) =>
      (resolveLinqAccount({ cfg, accountId }).config.allowFrom ?? []).map((e) => String(e)),
    formatAllowFrom: ({ allowFrom }) =>
      allowFrom
        .map((e) => String(e).trim())
        .filter(Boolean)
        .map((e) => e.replace(/^linq:/i, ""))
        .map((e) => normalizeLinqHandle(e)),
  },
  security: {
    resolveDmPolicy: ({ cfg, accountId, account }) => {
      const resolvedAccountId = accountId ?? account.accountId ?? DEFAULT_ACCOUNT_ID;
      const useAccountPath = Boolean((cfg.channels as any)?.linq?.accounts?.[resolvedAccountId]);
      const basePath = useAccountPath
        ? `channels.linq.accounts.${resolvedAccountId}.`
        : "channels.linq.";
      return {
        policy: account.config.dmPolicy ?? "pairing",
        allowFrom: account.config.allowFrom ?? [],
        policyPath: `${basePath}dmPolicy`,
        allowFromPath: basePath,
        approveHint: formatPairingApproveHint("linq"),
        normalizeEntry: (raw) => normalizeLinqHandle(raw.replace(/^linq:/i, "")),
      };
    },
    collectWarnings: ({ account }) => {
      const groupPolicy = account.config.groupPolicy ?? "allowlist";
      if (groupPolicy !== "open") return [];
      return [
        `- Linq groups: groupPolicy="open" allows any member to trigger the bot. Set channels.linq.groupPolicy="allowlist" + channels.linq.groupAllowFrom to restrict senders.`,
      ];
    },
  },
  messaging: {
    normalizeTarget: (target) => {
      const trimmed = target?.trim();
      if (!trimmed) return "";
      // Strip linq: prefix
      const stripped = trimmed.replace(/^linq:/i, "");
      return normalizeLinqHandle(stripped);
    },
    targetResolver: {
      looksLikeId: (str) => {
        const trimmed = str.trim();
        // Phone number (E.164)
        if (/^\+?\d{10,15}$/.test(trimmed.replace(/[\s\-()]/g, ""))) return true;
        // Email
        if (trimmed.includes("@")) return true;
        // UUID (chat ID)
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) return true;
        return false;
      },
      hint: "<phone_e164|email|chat_uuid>",
    },
    formatTargetDisplay: ({ target, display }) => {
      const trimmedDisplay = display?.trim();
      if (trimmedDisplay && !trimmedDisplay.startsWith("linq:")) return trimmedDisplay;
      const raw = trimmedDisplay?.replace(/^linq:/i, "") ?? target?.trim() ?? "";
      return normalizeLinqHandle(raw) || raw;
    },
  },
  setup: {
    resolveAccountId: ({ accountId }) => normalizeAccountId(accountId),
    applyAccountName: ({ cfg, accountId, name }) =>
      applyAccountNameToChannelSection({
        cfg,
        channelKey: "linq",
        accountId,
        name,
      }),
    validateInput: ({ input }) => {
      if (!input.apiKey) return "Linq requires --api-key (Partner API bearer token).";
      if (!input.fromNumber) return "Linq requires --from-number (E.164 phone number).";
      return null;
    },
    applyAccountConfig: ({ cfg, accountId, input }) => {
      const namedConfig = applyAccountNameToChannelSection({
        cfg,
        channelKey: "linq",
        accountId,
        name: input.name,
      });
      const next =
        accountId !== DEFAULT_ACCOUNT_ID
          ? migrateBaseNameToDefaultAccount({ cfg: namedConfig, channelKey: "linq" })
          : namedConfig;
      const base = accountId === DEFAULT_ACCOUNT_ID ? "channels.linq" : `channels.linq.accounts.${accountId}`;
      if (accountId === DEFAULT_ACCOUNT_ID) {
        return {
          ...next,
          channels: {
            ...next.channels,
            linq: {
              ...(next.channels as any)?.linq,
              enabled: true,
              ...(input.apiKey ? { apiKey: input.apiKey } : {}),
              ...(input.fromNumber ? { fromNumber: input.fromNumber } : {}),
              ...(input.webhookSecret ? { webhookSecret: input.webhookSecret } : {}),
              ...(input.webhookPath ? { webhookPath: input.webhookPath } : {}),
            },
          },
        } as OpenClawConfig;
      }
      return {
        ...next,
        channels: {
          ...next.channels,
          linq: {
            ...(next.channels as any)?.linq,
            enabled: true,
            accounts: {
              ...(next.channels as any)?.linq?.accounts,
              [accountId]: {
                ...(next.channels as any)?.linq?.accounts?.[accountId],
                enabled: true,
                ...(input.apiKey ? { apiKey: input.apiKey } : {}),
                ...(input.fromNumber ? { fromNumber: input.fromNumber } : {}),
                ...(input.webhookSecret ? { webhookSecret: input.webhookSecret } : {}),
                ...(input.webhookPath ? { webhookPath: input.webhookPath } : {}),
              },
            },
          },
        },
      } as OpenClawConfig;
    },
  },
  pairing: {
    idLabel: "linqSenderId",
    normalizeAllowEntry: (entry) => normalizeLinqHandle(entry.replace(/^linq:/i, "")),
    notifyApproval: async ({ cfg, id }) => {
      await sendLinqMessage(id, PAIRING_APPROVED_MESSAGE, { cfg });
    },
  },
  outbound: {
    deliveryMode: "direct",
    textChunkLimit: 4000,
    resolveTarget: ({ to }) => {
      const trimmed = to?.trim();
      if (!trimmed) {
        return {
          ok: false,
          error: new Error("Delivering to Linq requires --to <phone|email|chat_uuid>"),
        };
      }
      return { ok: true, to: trimmed };
    },
    sendText: async ({ cfg, to, text, accountId, replyToId }) => {
      const rawReplyToId = typeof replyToId === "string" ? replyToId.trim() : "";
      const replyToMessageId = rawReplyToId
        ? resolveLinqMessageId(rawReplyToId, { requireKnownShortId: true })
        : "";
      const result = await sendLinqMessage(to, text, {
        cfg,
        accountId: accountId ?? undefined,
        replyToMessageId: replyToMessageId || undefined,
      });
      return { channel: "linq", ...result };
    },
    sendMedia: async (ctx) => {
      const { cfg, to, text, mediaUrl, accountId, replyToId } = ctx;
      const { caption } = ctx as { caption?: string };
      const result = await sendLinqMedia({
        cfg,
        to,
        mediaUrl,
        caption: caption ?? text,
        accountId: accountId ?? undefined,
        replyToMessageId: typeof replyToId === "string" ? replyToId : undefined,
      });
      return { channel: "linq", ...result };
    },
  },
  status: {
    defaultRuntime: {
      accountId: DEFAULT_ACCOUNT_ID,
      running: false,
      lastStartAt: null,
      lastStopAt: null,
      lastError: null,
    },
    collectStatusIssues: (accounts) => {
      const issues: Array<{ channel: string; accountId: string; kind: string; message: string }> = [];
      for (const account of accounts) {
        if (!account.configured) {
          issues.push({
            channel: "linq",
            accountId: account.accountId,
            kind: "config",
            message: "Linq apiKey or fromNumber is not configured.",
          });
        }
      }
      return issues;
    },
    buildChannelSummary: ({ snapshot }) => ({
      configured: snapshot.configured ?? false,
      running: snapshot.running ?? false,
      lastStartAt: snapshot.lastStartAt ?? null,
      lastStopAt: snapshot.lastStopAt ?? null,
      lastError: snapshot.lastError ?? null,
    }),
    probeAccount: async ({ account }) => {
      const apiKey = account.config.apiKey?.trim();
      if (!apiKey) return { ok: false, error: "no apiKey" };
      try {
        const res = await linqFetch("/chats?limit=1", apiKey, {}, 5000);
        return { ok: res.ok, status: res.status };
      } catch (err) {
        return { ok: false, error: String(err) };
      }
    },
    buildAccountSnapshot: ({ account, runtime, probe }) => {
      const running = runtime?.running ?? false;
      const probeOk = (probe as { ok?: boolean } | undefined)?.ok;
      return {
        accountId: account.accountId,
        name: account.name,
        enabled: account.enabled,
        configured: account.configured,
        running,
        connected: probeOk ?? running,
        lastStartAt: runtime?.lastStartAt ?? null,
        lastStopAt: runtime?.lastStopAt ?? null,
        lastError: runtime?.lastError ?? null,
        probe,
        lastInboundAt: runtime?.lastInboundAt ?? null,
        lastOutboundAt: runtime?.lastOutboundAt ?? null,
      };
    },
  },
  gateway: {
    startAccount: async (ctx) => {
      const account = ctx.account;
      const webhookPath = resolveWebhookPathFromConfig(account.config);
      ctx.setStatus({ accountId: account.accountId });
      ctx.log?.info(`[${account.accountId}] starting Linq provider (webhook=${webhookPath})`);
      return monitorLinqProvider({
        account,
        config: ctx.cfg,
        runtime: ctx.runtime,
        abortSignal: ctx.abortSignal,
        statusSink: (patch) => ctx.setStatus({ accountId: ctx.accountId, ...patch }),
        webhookPath,
      });
    },
  },
};
