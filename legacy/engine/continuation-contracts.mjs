import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import * as z from "zod/v4";
import { CHAT_TAG_PATTERN } from "./continuation-chat-tag.mjs";
export const CONTINUATION_PROTOCOL = "AKRA_CONTINUATION_V1";
export const CONTINUATION_RESOURCE = "ui://akra-tunnel/continuation-v1.html";
export const watchIdSchema = z.string().regex(/^[a-f0-9]{32}$/);
export const continuationPluginSchema = z.object({
    name: z.string().trim().min(1).max(100).regex(/^[\p{L}\p{N}_. -]+$/u),
    appId: z.string().regex(/^asdk_app_[a-zA-Z0-9_-]{1,180}$/),
});
export const chatUrlSchema = z.string().url().refine(value => {
    try {
        const url = new URL(value);
        return value === `https://chatgpt.com${url.pathname}` && /^\/c\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(url.pathname);
    }
    catch {
        return false;
    }
}, "Use an exact https://chatgpt.com/c/<conversation UUID> URL.");
export const startWatchSchema = z.object({
    chatUrl: chatUrlSchema,
    task: z.string().trim().min(1).max(6000),
    mode: z.enum(["observe", "browser_auto"]).default("observe"),
    includeCurrentFailure: z.boolean().default(false),
    expectedAccount: z.string().email().optional(),
    maxResumes: z.number().int().min(1).max(5).default(2),
    locale: z.enum(["ko", "en"]).default("ko"),
    requiredPlugins: z.array(continuationPluginSchema).max(8).default([]),
});
export const observationPhaseSchema = z.enum(["failed", "disconnected", "load_failed", "running", "complete", "stopped", "blocked", "unknown"]);
export const turnRefSchema = z.string().regex(/^[a-f0-9]{24}$/);
export const browserObservationEventSchema = z.object({
    phase: z.union([observationPhaseSchema, z.literal("unavailable")]),
    turnRef: turnRefSchema.optional(),
    observedAt: z.number().int().nonnegative(),
    lastObservedAt: z.number().int().nonnegative().optional(),
});
const cloudMessageId = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
const cloudSnapshotSchema = z.object({
    turnId: cloudMessageId,
    responseId: cloudMessageId,
    phase: z.enum(["complete", "stopped", "failed", "running"]),
    observedAt: z.number().int().nonnegative(),
});
const storedCloudOutcomeSchema = browserObservationEventSchema.extend({
    turnRef: turnRefSchema,
    responseRef: turnRefSchema.optional(),
    phase: cloudSnapshotSchema.shape.phase,
});
export function cloudResponseRef(watchId, responseId) {
    return createHash("sha256").update(JSON.stringify([watchId, "response", responseId])).digest("hex").slice(0, 24);
}
export function isAkraManagedObservation(observation) {
    return observation.reason === "akra_managed_chat" ||
        /^\[akra-chat:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\](?:\r?\n|$)/i.test(observation.latestUserText ?? "");
}
export const observationSchema = z.object({
    chatUrl: z.string().url().max(2000), turnId: z.string().min(1).max(512).nullable(),
    phase: observationPhaseSchema,
    composerEmpty: z.boolean(), attachments: z.boolean(), account: z.string().email().nullable(),
    reason: z.string().max(100), latestUserText: z.string().max(12000).optional(), assistantProgress: z.boolean().optional(),
    runningControl: z.boolean().optional(), progressKey: z.string().max(100).optional(),
    plugins: z.array(continuationPluginSchema).max(8).optional(),
    cloudSnapshot: cloudSnapshotSchema.optional(),
    chatTags: z.array(z.string().regex(CHAT_TAG_PATTERN)).max(4).optional(),
    // A stored tool call in this conversation went to the configured tunnel app.
    tunnelUsed: z.boolean().optional(),
});
const storedObservationSchema = observationSchema.omit({ cloudSnapshot: true }).extend({
    observedAt: z.number().int().nonnegative(),
    outcomeEvidence: z.literal("cloud_snapshot").optional(),
});
export const checkpointSchema = z.object({
    stage: z.enum(["active", "waiting_process", "waiting_user", "complete"]),
    summary: z.string().trim().max(4000),
    nextAction: z.string().trim().max(2000).default(""),
});
export const watchRecordSchema = startWatchSchema.extend({
    id: watchIdSchema, enabled: z.boolean(), stopped: z.boolean(), createdAt: z.number().int().nonnegative(),
    checkpoint: checkpointSchema, baselineSet: z.boolean(), baselineTurnId: z.string().min(1).max(512).nullable(),
    observation: storedObservationSchema.nullable(),
    observationHistory: z.array(browserObservationEventSchema).max(16).optional(),
    lastActionableAt: z.number().int().nonnegative().optional(),
    chatTags: z.array(z.string().regex(CHAT_TAG_PATTERN)).max(4).optional(),
    cloudHistory: z.array(storedCloudOutcomeSchema).max(16).optional(),
    failure: z.object({ turnId: z.string().min(1).max(512), since: z.number().int().nonnegative(), samples: z.number().int().min(1), sampledAt: z.number().int().nonnegative() }).nullable(),
    attempts: z.array(z.object({
        id: watchIdSchema, turnId: z.string().min(1).max(512), marker: z.string().regex(/^\[AKRA_CONTINUE:[a-f0-9]{32}:[a-f0-9]{16}\]$/),
        status: z.enum(["sending", "host_acknowledged", "api_returned", "message_observed", "progress_observed", "send_uncertain", "superseded", "not_sent"]),
        startedAt: z.number().int().nonnegative(), updatedAt: z.number().int().nonnegative(),
    })).max(5),
    plugins: z.array(continuationPluginSchema).max(8).default([]),
    recovery: z.object({ turnId: z.string().min(1).max(512), progressKey: z.string().max(100), since: z.number().int().nonnegative(), sampledAt: z.number().int().nonnegative(), reloads: z.number().int().min(0).max(2), reloadedAt: z.number().int().nonnegative().nullable() }).nullable().default(null),
    pageRecovery: z.object({ samples: z.number().int().nonnegative(), sampledAt: z.number().int().nonnegative(), retries: z.number().int().min(0).max(2), retriedAt: z.number().int().nonnegative().nullable() }).nullable().default(null),
    reason: z.string().max(100),
});
export function continuationHome(home) {
    if (home)
        return path.resolve(home);
    if (process.env.AKRA_CONTINUATION_HOME)
        return path.resolve(process.env.AKRA_CONTINUATION_HOME);
    const appHome = process.env.AKRA_TUNNEL_HOME || (process.platform === "win32" ? path.join(process.env.APPDATA || os.homedir(), "AkraTunnel") : process.platform === "darwin" ? path.join(os.homedir(), "Library", "Application Support", "AkraTunnel") : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "akra-tunnel"));
    return path.join(appHome, "continuation");
}
export function continuationPipe(home) {
    return process.platform === "win32" ? "\\\\.\\pipe\\akra-continuation-" + createHash("sha256").update(path.resolve(home)).digest("hex").slice(0, 20) : path.join(home, "browser.sock");
}
export function continuationError(code) { throw Object.assign(new Error(code), { code: code.toUpperCase() }); }
