import { z } from 'zod';
import type { MCPConfig } from '../../config/mcpConfig.js';
import {
  CloudConnectorsSchema,
  type CloudConnectorConfig,
  type CloudConnectorPlan,
  type verifyCloudConnectorEvents,
} from './claudeAiConnectors.js';
import { MAX_CLOUD_OUTPUT_BYTES, cloudOutputName } from './cloudOutputs.js';
import {
  CLAUDE_ARTIFACT_ID,
  CLAUDE_ARTIFACT_URL,
} from './cloudDeliverables.js';

export const COWORK_CLOUD_CONTROL_PROTOCOL = 'mst.cowork-cloud-control/v1';
/** Includes the JSONL newline. Oversized evidence fails rather than truncates. */
export const COWORK_CLOUD_CONTROL_MAX_FRAME_BYTES = 16 * 1024 * 1024;
const header = {
  protocol: z.literal(COWORK_CLOUD_CONTROL_PROTOCOL),
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
};
const sessionId = z
  .string()
  .regex(/^cse_[0-9A-Za-z_]+$/)
  .max(256);
/** An Artifact or doc an observed session published (see cloudDeliverables.ts). */
const frameRef = {
  sessionId,
  url: z.string().max(128).regex(CLAUDE_ARTIFACT_URL),
  artifactId: z.string().regex(CLAUDE_ARTIFACT_ID),
};
const base64 = (maxBytes: number) =>
  z
    .string()
    .max(Math.ceil((maxBytes * 4) / 3) + 4)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/);
const reason = z.string().max(1024);
export const CoworkCloudControlRequestSchema = z.discriminatedUnion('method', [
  z.object({ ...header, method: z.literal('prepare') }).strict(),
  z
    .object({
      ...header,
      method: z.literal('beginTask'),
      prompt: z.string().max(1_000_000),
    })
    .strict(),
  z.object({ ...header, method: z.literal('bindTask'), sessionId }).strict(),
  z.object({ ...header, method: z.literal('confirmTaskComplete') }).strict(),
  // After a case is over: end its task from claude.ai, then prove completion.
  z.object({ ...header, method: z.literal('settleTask') }).strict(),
  z.object({ ...header, method: z.literal('verify') }).strict(),
  z.object({ ...header, method: z.literal('restore') }).strict(),
  z.object({ ...header, method: z.literal('listSessions') }).strict(),
  z.object({ ...header, method: z.literal('events'), sessionId }).strict(),
  // One output file of an observed session (see cloudOutputs.ts).
  z
    .object({
      ...header,
      method: z.literal('file'),
      sessionId,
      path: z
        .string()
        .max(512)
        .refine((path) => cloudOutputName(path) !== undefined, {
          message: 'Not a Cowork output file path.',
        }),
    })
    .strict(),
  // A published Artifact's served files, or a created doc's markup.
  z.object({ ...header, method: z.literal('artifact'), ...frameRef }).strict(),
  z.object({ ...header, method: z.literal('doc'), ...frameRef }).strict(),
]);
/**
 * The source's answer to `artifact`. Its files' bytes total at most
 * MAX_CLOUD_OUTPUT_BYTES, so the answer fits one frame.
 */
export const CoworkCloudArtifactReadSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('ok'),
      title: z.string().max(1024).optional(),
      servedVersion: z
        .string()
        .max(256)
        .regex(/^[0-9A-Za-z-]+$/),
      coworkSessions: z.array(z.string().max(256)).max(1000),
      files: z
        .array(
          z
            .object({
              path: z.string().max(1024),
              content: base64(MAX_CLOUD_OUTPUT_BYTES).optional(),
              reason: reason.optional(),
            })
            .strict()
        )
        .max(200),
    })
    .strict(),
  z.object({ status: z.literal('error'), reason }).strict(),
]);
/** The source's answer to `doc`: its markup and revision, or why not. */
export const CoworkCloudDocReadSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('ok'),
      rev: z.number().int().nonnegative(),
      doc: z.string().max(MAX_CLOUD_OUTPUT_BYTES),
    })
    .strict(),
  z.object({ status: z.literal('error'), reason }).strict(),
]);
/** The source's answer to `file`: base64 bytes, or why there are none. */
export const CoworkCloudFileReadSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('saved'),
      content: base64(MAX_CLOUD_OUTPUT_BYTES),
    })
    .strict(),
  z.object({ status: z.enum(['missing', 'not_a_file', 'too_large']) }).strict(),
]);
export type CoworkCloudControlRequest = z.infer<
  typeof CoworkCloudControlRequestSchema
>;
export const CoworkCloudControlResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ...header, ok: z.literal(true), result: z.unknown() }).strict(),
  z
    .object({ ...header, ok: z.literal(false), error: z.string().max(1024) })
    .strict(),
]);
export type CoworkCloudControlResponse = z.infer<
  typeof CoworkCloudControlResponseSchema
>;
export type CoworkCloudControlCommand =
  CoworkCloudControlRequest extends infer Request
    ? Request extends CoworkCloudControlRequest
      ? Omit<Request, 'protocol' | 'id'>
      : never
    : never;

export interface CoworkAccountIdentity {
  accountId: string;
  organizationId: string;
}
export interface CoworkCloudPreparation {
  plan: CloudConnectorPlan;
  serverLabels: Record<string, string>;
  remoteServerNames: string[];
  requestedConnectors?: CloudConnectorConfig;
  effectiveConnectors: CloudConnectorConfig;
  servers: MCPConfig[];
  writes?: Readonly<Record<string, 'unguarded' | 'live'>>;
  model?: string;
}
export type CoworkCloudVerification = ReturnType<
  typeof verifyCloudConnectorEvents
>;

/** Validate the source reply before using its policy for worker HITL. */
export const CoworkCloudPreparationSchema = z
  .object({
    plan: z
      .object({
        accountId: z.string().min(1),
        organizationId: z.string().min(1),
        patch: z.record(z.string(), z.boolean().nullable()),
        allowedTools: z.array(z.string()),
        blockedTools: z.array(z.string()),
        managedServers: z.array(z.string()),
        // A source from before this field blocked no uninventoried server.
        uninventoriedServers: z.array(z.string()).default([]),
        serverDisplayNames: z.record(z.string(), z.string()),
        failOnApproval: z.boolean(),
        // A source from before this setting sends none; it checked strictly.
        catalogDrift: z.enum(['fail', 'record']).default('fail'),
      })
      .strict(),
    serverLabels: z.record(z.string(), z.string()),
    remoteServerNames: z.array(z.string()),
    requestedConnectors: CloudConnectorsSchema.optional(),
    effectiveConnectors: CloudConnectorsSchema,
    servers: z.array(
      z
        .object({
          transport: z.literal('http'),
          serverUrl: z.string(),
          label: z.string().optional(),
        })
        .strict()
    ),
    writes: z.record(z.string(), z.enum(['unguarded', 'live'])).optional(),
    model: z.string().optional(),
  })
  .strict();
