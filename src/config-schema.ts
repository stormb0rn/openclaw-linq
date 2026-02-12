import { MarkdownConfigSchema, ToolPolicySchema } from "openclaw/plugin-sdk";
import { z } from "zod";

const allowFromEntry = z.union([z.string(), z.number()]);

const linqGroupConfigSchema = z.object({
  requireMention: z.boolean().optional(),
  tools: ToolPolicySchema,
});

const linqAccountSchema = z.object({
  name: z.string().optional(),
  enabled: z.boolean().optional(),
  markdown: MarkdownConfigSchema,
  apiKey: z.string().optional(),
  webhookSecret: z.string().optional(),
  webhookPath: z.string().optional(),
  fromNumber: z.string().optional(),
  preferredService: z.enum(["iMessage", "RCS", "SMS"]).optional(),
  dmPolicy: z.enum(["pairing", "allowlist", "open", "disabled"]).optional(),
  allowFrom: z.array(allowFromEntry).optional(),
  groupAllowFrom: z.array(allowFromEntry).optional(),
  groupPolicy: z.enum(["open", "disabled", "allowlist"]).optional(),
  historyLimit: z.number().int().min(0).optional(),
  dmHistoryLimit: z.number().int().min(0).optional(),
  textChunkLimit: z.number().int().positive().optional(),
  blockStreaming: z.boolean().optional(),
  sendReadReceipts: z.boolean().optional(),
  groups: z.object({}).catchall(linqGroupConfigSchema).optional(),
});

export const LinqConfigSchema = linqAccountSchema.extend({
  accounts: z.object({}).catchall(linqAccountSchema).optional(),
});
