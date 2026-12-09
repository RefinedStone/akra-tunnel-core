import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { CHAT_TAG_PATTERN } from "./continuation-chat-tag.mjs";
import { checkpointSchema, cloudResponseRef, startWatchSchema, watchIdSchema, watchRecordSchema, observationSchema, continuationError, isAkraManagedObservation } from "./continuation-contracts.mjs";
export const FAILURE_SAMPLE_MS = 10_000;
export const MAX_ACTIVE_WATCHES = 4;
export const OBSERVATION_MAX_AGE_MS = 25_000;
export const DISCONNECT_STALE_MS = 60_000;
export const RECONNECT_SETTLE_MS = 20_000;
// A ChatGPT turn whose page shows a disconnection can keep calling tunnel tools server-side.
export const TUNNEL_ACTIVE_MS = 5 * 60_000;
// An active watch that never reached an actionable page state frees its slot after this time.
export const STALE_WATCH_MS = 24 * 60 * 60_000;
const ACTIONABLE_PHASES = ["running", "failed", "disconnected", "complete", "stopped", "blocked", "load_failed"];
const PENDING_SEND = ["sending", "host_acknowledged", "api_returned", "send_uncertain", "message_observed"];
const MAX_SAMPLE_GAP_MS = 45_000;
const RETRY_MS = [60_000, 180_000];
function noteBrowserObservation(watch, event) {
    const history = watch.observationHistory ?? [];
    const previous = history.at(-1);
    if (previous?.phase === event.phase && previous.turnRef === event.turnRef)
        previous.lastObservedAt = event.observedAt;
    else
        watch.observationHistory = [...history.slice(-15), event];
}
const normalizedTurn = (id) => id.replace(/^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}):user$/i, "$1");
const turnRef = (watch, id) => createHash("sha256").update(JSON.stringify([watch.id, normalizedTurn(id)])).digest("hex").slice(0, 24);
const matchesContext = (watch, observation) => observation.chatUrl === watch.chatUrl &&
    (!watch.expectedAccount || observation.account?.toLowerCase() === watch.expectedAccount.toLowerCase());
export function browserObservationEvidence(watch, observation) {
    if (!matchesContext(watch, observation))
        return null;
    return {
        phase: observation.phase,
        observedAt: observation.observedAt,
        ...(observation.turnId ? { turnRef: turnRef(watch, observation.turnId) } : {}),
    };
}
function recordCloudOutcome(watch, rendered, snapshot) {
    if (!snapshot || !matchesContext(watch, rendered) || snapshot.observedAt > rendered.observedAt ||
        rendered.observedAt - snapshot.observedAt > OBSERVATION_MAX_AGE_MS)
        return;
    const evidence = { phase: snapshot.phase, turnRef: turnRef(watch, snapshot.turnId),
        responseRef: cloudResponseRef(watch.id, snapshot.responseId), observedAt: snapshot.observedAt };
    const history = watch.cloudHistory ?? [];
    const last = history.at(-1);
    const previousAt = last?.lastObservedAt ?? last?.observedAt;
    const same = last?.phase === evidence.phase && last.turnRef === evidence.turnRef && last.responseRef === evidence.responseRef;
    if (previousAt !== undefined && (snapshot.observedAt < previousAt || (snapshot.observedAt === previousAt && !same)))
        return;
    if (last && same)
        last.lastObservedAt = snapshot.observedAt;
    else
        watch.cloudHistory = [...history.slice(-15), evidence];
    if (!rendered.turnId || normalizedTurn(rendered.turnId) !== snapshot.turnId ||
        ["running", "blocked", "load_failed", "stopped"].includes(rendered.phase))
        return;
    // A stored error is diagnostic evidence. Automatic recovery still needs
    // an independently observed failure in the current conversation.
    if (snapshot.phase === "failed" && rendered.phase !== "failed") {
        if (rendered.phase === "complete") {
            rendered.phase = "unknown";
            rendered.reason = "cloud_snapshot_conflict";
            rendered.outcomeEvidence = "cloud_snapshot";
        }
        return;
    }
    // A conflicting terminal snapshot never authorizes a replay. A current
    // running control can belong to a regenerated response to the same message.
    if (rendered.runningControl || (snapshot.phase === "complete" && ["failed", "disconnected"].includes(rendered.phase))) {
        if (["failed", "disconnected"].includes(rendered.phase)) {
            rendered.phase = "unknown";
            rendered.reason = "cloud_snapshot_conflict";
            rendered.outcomeEvidence = "cloud_snapshot";
        }
        return;
    }
    rendered.phase = snapshot.phase;
    rendered.reason = "cloud_snapshot";
    rendered.outcomeEvidence = "cloud_snapshot";
}
/** One authenticated browser broker owns writes; clients never edit these records. */
export class ContinuationStore {
    home;
    now;
    watches = new Map();
    queue = Promise.resolve();
    // Memory only. A call with a chat tag belongs to that chat; a call without one could be any chat.
    lastAnyCallAt = 0;
    lastUntaggedCallAt = 0;
    lastCallAtByTag = new Map();
    constructor(home, now = () => Date.now()) {
        this.home = home;
        this.now = now;
    }
    noteTunnelCall(chatTag) {
        const now = this.now();
        this.lastAnyCallAt = Math.max(this.lastAnyCallAt, now);
        if (typeof chatTag !== "string" || !CHAT_TAG_PATTERN.test(chatTag)) {
            this.lastUntaggedCallAt = Math.max(this.lastUntaggedCallAt, now);
            return;
        }
        this.lastCallAtByTag.delete(chatTag);
        this.lastCallAtByTag.set(chatTag, now);
        if (this.lastCallAtByTag.size > 256)
            this.lastCallAtByTag.delete(this.lastCallAtByTag.keys().next().value);
    }
    // A bound watch waits only for its own chat or for calls that name no chat. An unbound watch waits for any call.
    tunnelActive(w, now) {
        const recent = (at = 0) => at > 0 && now >= at && now - at < TUNNEL_ACTIVE_MS;
        if (!w.chatTags?.length)
            return recent(this.lastAnyCallAt);
        return recent(this.lastUntaggedCallAt) || w.chatTags.some(tag => recent(this.lastCallAtByTag.get(tag)));
    }
    /** Completes active watches that showed no actionable page state for STALE_WATCH_MS. */
    async expireStale() {
        const now = this.now();
        // History is bounded to 16 entries, so lastActionableAt is the durable source. History covers older records.
        const lastActionable = (w) => Math.max(w.createdAt, w.lastActionableAt ?? 0, ...(w.observationHistory ?? [])
            .filter(e => ACTIONABLE_PHASES.includes(e.phase)).map(e => e.lastObservedAt ?? e.observedAt));
        const stale = (w) => w.enabled && w.checkpoint.stage === "active" && !w.attempts.some(a => PENDING_SEND.includes(a.status)) &&
            now - lastActionable(w) >= STALE_WATCH_MS;
        if (![...this.watches.values()].some(stale))
            return [];
        return await this.change(() => [...this.watches.values()].filter(stale).map(w => {
            // Completing (not pausing) lets discovery enroll a later turn of the same chat.
            w.enabled = false;
            w.failure = null;
            w.reason = "expired_inactive";
            w.checkpoint = { stage: "complete", summary: "Expired: no actionable page state for 24 hours.", nextAction: "" };
            return w;
        }));
    }
    async load() {
        await mkdir(this.home, { recursive: true, mode: 0o700 });
        let records;
        try {
            records = JSON.parse(await readFile(path.join(this.home, "watches.json"), "utf8"));
        }
        catch (error) {
            if (error.code === "ENOENT")
                return;
            continuationError("WATCH_STATE_INVALID");
        }
        if (!Array.isArray(records) || records.length > 20)
            continuationError("WATCH_STATE_INVALID");
        for (const raw of records) {
            const parsed = watchRecordSchema.safeParse(raw);
            if (!parsed.success)
                continuationError("WATCH_STATE_INVALID");
            const w = parsed.data;
            if ((w.stopped && w.enabled) || this.watches.has(w.id) || (w.checkpoint.stage !== "complete" && !w.stopped && [...this.watches.values()].some(other => other.chatUrl === w.chatUrl && other.checkpoint.stage !== "complete" && !other.stopped)))
                continuationError("WATCH_STATE_INVALID");
            // A process crash during transmission must not replay the prompt.
            for (const a of w.attempts)
                if (a.status === "sending")
                    a.status = "send_uncertain";
            if (w.observation && !w.observation.outcomeEvidence)
                noteBrowserObservation(w, browserObservationEvidence(w, w.observation) ?? { phase: "unknown", observedAt: w.observation.observedAt });
            w.failure = null;
            w.observation = null;
            // Preserve the reload budget across restarts, but require fresh quiet time.
            if (w.recovery) {
                w.recovery.since = this.now();
                w.recovery.sampledAt = this.now();
            }
            if (w.pageRecovery) {
                w.pageRecovery.samples = 0;
                w.pageRecovery.sampledAt = this.now();
            }
            w.reason = w.stopped ? "stopped" : w.checkpoint.stage === "complete" ? "task_complete" : w.enabled ? "observer_unavailable" : "paused";
            this.watches.set(w.id, w);
        }
        if ([...this.watches.values()].filter(w => w.enabled).length > MAX_ACTIVE_WATCHES)
            continuationError("WATCH_STATE_INVALID");
        await this.save();
    }
    async save() {
        const file = path.join(this.home, "watches.json");
        const temp = file + "." + randomBytes(8).toString("hex") + ".tmp";
        const handle = await open(temp, "wx", 0o600);
        try {
            await handle.writeFile(JSON.stringify([...this.watches.values()]));
            await handle.sync();
        }
        finally {
            await handle.close();
        }
        try {
            await rename(temp, file);
        }
        catch (error) {
            await rm(temp, { force: true });
            throw error;
        }
    }
    async change(fn) {
        const operation = this.queue.then(async () => {
            const before = JSON.stringify([...this.watches.values()]);
            try {
                const result = fn();
                await this.save();
                return structuredClone(result);
            }
            catch (error) {
                this.watches = new Map(JSON.parse(before).map(w => [w.id, w]));
                throw error;
            }
        });
        this.queue = operation.catch(() => { });
        return await operation;
    }
    get(id) { watchIdSchema.parse(id); const w = this.watches.get(id); if (!w)
        continuationError("WATCH_NOT_FOUND"); return w; }
    list() { return structuredClone([...this.watches.values()]); }
    status(id) { return structuredClone(this.get(id)); }
    async start(input) {
        return this.startWithRetention(input, false);
    }
    async startAutomatically(input) {
        return this.startWithRetention(input, true);
    }
    async startWithRetention(input, automatic) {
        const args = startWatchSchema.parse(input);
        return await this.change(() => {
            const existing = [...this.watches.values()].find(w => w.chatUrl === args.chatUrl && w.checkpoint.stage !== "complete" && !w.stopped);
            if (existing) {
                if (automatic)
                    return existing; // Never resume or replace a manual/paused watch.
                if (JSON.stringify(startWatchSchema.parse(existing)) !== JSON.stringify(args))
                    continuationError("WATCH_ALREADY_REGISTERED");
                return existing;
            }
            if ([...this.watches.values()].filter(w => w.enabled).length >= MAX_ACTIVE_WATCHES)
                continuationError("WATCH_CAPACITY");
            // Manual starts rotate too: a full history of completed watches once blocked them with no active watch.
            if (this.watches.size >= 20) {
                const oldest = [...this.watches.values()].filter(w => w.checkpoint.stage === "complete" && !w.enabled && !w.stopped).sort((a, b) => a.createdAt - b.createdAt)[0];
                if (oldest)
                    this.watches.delete(oldest.id);
            }
            if (this.watches.size >= 20)
                continuationError("WATCH_CAPACITY");
            const w = { ...args, id: randomBytes(16).toString("hex"), enabled: true, stopped: false, createdAt: this.now(), checkpoint: { stage: "active", summary: "", nextAction: "" }, baselineSet: false, baselineTurnId: null, observation: null, failure: null, attempts: [], plugins: args.requiredPlugins, recovery: null, pageRecovery: null, reason: "awaiting_observation" };
            this.watches.set(w.id, w);
            return w;
        });
    }
    async control(id, action) {
        return await this.change(() => {
            const w = this.get(id);
            if (action === "resume" && w.checkpoint.stage === "complete")
                continuationError("TASK_COMPLETE");
            if (action === "resume" && [...this.watches.values()].some(other => other.id !== id && other.chatUrl === w.chatUrl && other.checkpoint.stage !== "complete" && !other.stopped))
                continuationError("WATCH_ALREADY_REGISTERED");
            if (action === "resume" && !w.enabled && [...this.watches.values()].filter(other => other.enabled).length >= MAX_ACTIVE_WATCHES)
                continuationError("WATCH_CAPACITY");
            w.enabled = action === "resume";
            if (action !== "pause")
                w.stopped = action === "stop";
            w.failure = null;
            w.reason = action === "stop" ? "stopped" : action === "pause" ? "paused" : "awaiting_observation";
            return w;
        });
    }
    async checkpoint(id, input) {
        const checkpoint = checkpointSchema.parse(input);
        return await this.change(() => {
            const w = this.get(id);
            w.checkpoint = checkpoint;
            if (checkpoint.stage === "complete")
                w.enabled = false;
            w.reason = checkpoint.stage === "complete" ? "task_complete" : checkpoint.stage;
            return w;
        });
    }
    async unavailable(id) {
        await this.change(() => {
            const w = this.get(id);
            w.observation = null;
            w.failure = null;
            w.reason = "observer_unavailable";
            noteBrowserObservation(w, { phase: "unavailable", observedAt: this.now() });
            if (w.recovery) {
                w.recovery.since = this.now();
                w.recovery.sampledAt = this.now();
            }
            if (w.pageRecovery)
                w.pageRecovery.samples = 0;
        });
    }
    async observe(id, input) {
        const { cloudSnapshot, ...rendered } = observationSchema.parse(input);
        return await this.change(() => {
            const w = this.get(id), now = this.now();
            const observation = { ...rendered, observedAt: now };
            noteBrowserObservation(w, browserObservationEvidence(w, observation) ?? { phase: "unknown", observedAt: now });
            recordCloudOutcome(w, observation, cloudSnapshot);
            w.observation = observation;
            // Delivery and terminal evidence must belong to the registered account.
            // In particular, neither a marker nor completion controls override it.
            if (observation.chatUrl === w.chatUrl && w.expectedAccount && !matchesContext(w, observation)) {
                w.failure = null;
                w.reason = this.blockReason(w, now) ?? "account_unconfirmed";
                return w;
            }
            if (observation.chatUrl === w.chatUrl && ACTIONABLE_PHASES.includes(observation.phase))
                w.lastActionableAt = now;
            // Tags come from the page's own conversation response, so they belong to this chat.
            if (observation.chatUrl === w.chatUrl && observation.chatTags?.length)
                w.chatTags = [...new Set([...observation.chatTags, ...(w.chatTags ?? [])])].slice(0, 4);
            if (observation.phase === "load_failed" && observation.chatUrl === w.chatUrl) {
                if (!w.pageRecovery)
                    w.pageRecovery = { samples: 1, sampledAt: now, retries: 0, retriedAt: null };
                else {
                    const r = w.pageRecovery;
                    if (!r.samples || now < r.sampledAt || now - r.sampledAt > MAX_SAMPLE_GAP_MS) {
                        r.samples = 1;
                        r.sampledAt = now;
                    }
                    else if (now - r.sampledAt >= FAILURE_SAMPLE_MS) {
                        r.samples++;
                        r.sampledAt = now;
                    }
                }
            }
            else if (w.pageRecovery)
                w.pageRecovery.samples = 0;
            if (observation.chatUrl === w.chatUrl && observation.turnId) {
                if (observation.plugins?.length)
                    w.plugins = observation.plugins;
                if (w.recovery && w.recovery.turnId !== observation.turnId)
                    w.recovery = null;
            }
            const pending = w.attempts.find(a => ["sending", "host_acknowledged", "api_returned", "send_uncertain", "message_observed"].includes(a.status));
            if (pending && observation.chatUrl === w.chatUrl && observation.latestUserText?.includes(pending.marker)) {
                pending.status = observation.assistantProgress ? "progress_observed" : "message_observed";
                pending.updatedAt = now;
                w.failure = null;
                w.reason = pending.status;
                if (observation.phase === "complete") {
                    w.enabled = false;
                    w.checkpoint.stage = "complete";
                    w.reason = "task_complete";
                }
                return w;
            }
            if (pending && observation.chatUrl === w.chatUrl && observation.turnId && observation.turnId !== pending.turnId && observation.latestUserText) {
                pending.status = "superseded";
                pending.updatedAt = now;
            }
            if (!w.baselineSet && observation.chatUrl === w.chatUrl && observation.turnId && ["running", "failed", "disconnected", "complete"].includes(observation.phase)) {
                w.baselineSet = true;
                w.baselineTurnId = !w.includeCurrentFailure && ["failed", "disconnected"].includes(observation.phase) ? observation.turnId : null;
            }
            if (observation.chatUrl === w.chatUrl && observation.phase === "complete" && w.baselineSet && w.checkpoint.stage === "active") {
                w.enabled = false;
                w.checkpoint.stage = "complete";
                w.failure = null;
                w.reason = "task_complete";
                return w;
            }
            if (observation.phase === "disconnected" && observation.chatUrl === w.chatUrl && observation.turnId) {
                const key = observation.progressKey || "";
                const r = w.recovery;
                if (!r)
                    w.recovery = { turnId: observation.turnId, progressKey: key, since: now, sampledAt: now, reloads: 0, reloadedAt: null };
                else {
                    if (key !== r.progressKey || now < r.sampledAt || now - r.sampledAt > MAX_SAMPLE_GAP_MS)
                        r.since = now;
                    r.progressKey = key;
                    r.sampledAt = now;
                }
            }
            else if (w.recovery && observation.phase !== "failed") {
                // A live response, approval, draft or unknown page breaks the quiet window.
                w.recovery.since = now;
                w.recovery.sampledAt = now;
            }
            if (w.recovery && (!observation.composerEmpty || observation.attachments || w.checkpoint.stage !== "active"))
                w.recovery.since = now;
            const blocked = this.blockReason(w, now);
            if (blocked) {
                w.failure = null;
                w.reason = blocked;
                return w;
            }
            const previous = w.failure;
            if (!previous || previous.turnId !== observation.turnId || now < previous.sampledAt || now - previous.sampledAt > MAX_SAMPLE_GAP_MS)
                w.failure = { turnId: observation.turnId, since: now, sampledAt: now, samples: 1 };
            else if (now - previous.sampledAt >= FAILURE_SAMPLE_MS) {
                previous.samples++;
                previous.sampledAt = now;
            }
            w.reason = w.failure.samples >= 2 && now - w.failure.since >= FAILURE_SAMPLE_MS ? "resume_ready" : "confirming_failure";
            return w;
        });
    }
    blockReason(w, now, continueStopped = false) {
        const o = w.observation;
        if (!w.enabled)
            return w.stopped ? "stopped" : "paused";
        if (w.checkpoint.stage !== "active")
            return w.checkpoint.stage;
        if (!o || now < o.observedAt || now - o.observedAt > OBSERVATION_MAX_AGE_MS)
            return "observation_stale";
        if (o.chatUrl !== w.chatUrl)
            return "conversation_changed";
        if (w.expectedAccount && (!o.account || o.account.toLowerCase() !== w.expectedAccount.toLowerCase()))
            return "account_unconfirmed";
        if (isAkraManagedObservation(o))
            return "akra_managed_chat";
        if (o.phase === "stopped" && !continueStopped)
            return "stopped";
        const savedCloudOutcome = w.cloudHistory?.at(-1);
        if (!continueStopped && o.turnId && savedCloudOutcome?.phase === "stopped" &&
            savedCloudOutcome.turnRef === turnRef(w, o.turnId) && ["failed", "disconnected", "unknown"].includes(o.phase))
            return "stopped";
        if (o.phase === "load_failed") {
            const p = w.pageRecovery;
            if (p && p.retries >= 2)
                return "load_retry_exhausted";
            if (!p || p.samples < 2 || (p.retriedAt !== null && now - p.retriedAt < DISCONNECT_STALE_MS))
                return "waiting_page_retry";
            return "page_retry_ready";
        }
        if (o.phase === "unknown" && o.reason === "failure_with_running_control")
            return o.reason;
        if (!o.turnId || (!continueStopped && !w.baselineSet))
            return "unknown";
        if (!continueStopped && o.turnId === w.baselineTurnId)
            return "historical_failure";
        if (!o.composerEmpty || o.attachments)
            return "draft_present";
        // A proven preparation failure never invoked Send. Explicit resume can
        // retry it, preserving the history, cooldown and overall attempt budget.
        if (w.attempts.some(a => a.turnId === o.turnId && a.status !== "not_sent"))
            return "turn_already_attempted";
        if (w.attempts.some(a => ["sending", "host_acknowledged", "api_returned", "send_uncertain", "message_observed"].includes(a.status)))
            return "send_unconfirmed";
        if (w.attempts.length >= w.maxResumes)
            return "resume_limit";
        const last = w.attempts.at(-1);
        if (last && now - last.startedAt < (RETRY_MS[Math.min(w.attempts.length - 1, 1)] ?? 180_000))
            return "cooldown";
        if (o.phase === "disconnected") {
            const r = w.recovery;
            if (!r || now - r.since < DISCONNECT_STALE_MS)
                return "waiting_reconnect";
            if (!r.reloads)
                return "reconnect_ready";
            if (r.reloadedAt === null || now - r.reloadedAt < RECONNECT_SETTLE_MS)
                return "waiting_reconnect";
            // A disconnected Work turn can retain its stop control indefinitely.
            // After two failed reconnects, try only the native send/queue control;
            // the browser must never click Stop to manufacture a sendable composer.
            if (o.runningControl !== false && r.reloads < 2)
                return "reconnect_ready";
            // Reloading only restores the stream. Sending would start a second turn beside a live one.
            return this.tunnelActive(w, now) ? "tunnel_active" : null;
        }
        if (o.phase !== "failed" && !(continueStopped && o.phase === "stopped"))
            return o.phase;
        return o.phase === "failed" && this.tunnelActive(w, now) ? "tunnel_active" : null;
    }
    async claimReconnect(id) {
        return await this.change(() => {
            const w = this.get(id), now = this.now();
            if (w.mode !== "browser_auto" || this.blockReason(w, now) !== "reconnect_ready" || !w.recovery || w.recovery.reloads >= 2)
                continuationError("RECONNECT_NOT_READY");
            w.recovery.reloads++;
            w.recovery.reloadedAt = now;
            w.recovery.since = now;
            w.failure = null;
            w.reason = "reconnecting";
            return w;
        });
    }
    async claimPageRetry(id) {
        return await this.change(() => {
            const w = this.get(id);
            if (w.mode !== "browser_auto" || this.blockReason(w, this.now()) !== "page_retry_ready" || !w.pageRecovery)
                continuationError("PAGE_RETRY_NOT_READY");
            w.pageRecovery.retries++;
            w.pageRecovery.retriedAt = this.now();
            w.pageRecovery.samples = 0;
            w.reason = "retrying_page";
            return w;
        });
    }
    async notSent(id, attemptId, reason) {
        await this.change(() => {
            const w = this.get(id), a = w.attempts.find(a => a.id === attemptId);
            if (a?.status !== "sending")
                return;
            a.status = "not_sent";
            a.updatedAt = this.now();
            w.enabled = false;
            w.failure = null;
            w.reason = /^[A-Z_]{1,80}$/.test(reason) ? reason.toLowerCase() : "send_preparation_failed";
        });
    }
    async claim(id, sender, stoppedTurnRef, stoppedResponseRef) {
        return await this.change(() => {
            const w = this.get(id), now = this.now();
            const continueStopped = stoppedTurnRef !== undefined;
            if (continueStopped) {
                const o = w.observation, cloud = w.cloudHistory?.at(-1);
                const observedAt = cloud?.lastObservedAt ?? cloud?.observedAt;
                if (sender !== "browser" || o?.phase !== "stopped" || !o.turnId || o.runningControl ||
                    cloud?.phase !== "stopped" || cloud.turnRef !== stoppedTurnRef || cloud.turnRef !== turnRef(w, o.turnId) ||
                    !stoppedResponseRef || cloud.responseRef !== stoppedResponseRef ||
                    observedAt === undefined || observedAt > now || now - observedAt > OBSERVATION_MAX_AGE_MS)
                    continuationError("CLOUD_STOP_NOT_CONFIRMED");
            }
            else if (sender === "browser" && w.mode !== "browser_auto")
                continuationError("AUTO_RESUME_DISABLED");
            if (sender === "widget" && (w.requiredPlugins.length || w.plugins.length))
                continuationError("PLUGIN_REQUIRES_BROWSER");
            const reason = this.blockReason(w, now, continueStopped);
            if (reason || (!continueStopped && (w.reason !== "resume_ready" || !w.failure || w.failure.samples < 2)))
                continuationError(reason || "FAILURE_NOT_CONFIRMED");
            const a = { id: randomBytes(16).toString("hex"), turnId: w.observation.turnId, marker: "[AKRA_CONTINUE:" + w.id + ":" + randomBytes(8).toString("hex") + "]", status: "sending", startedAt: now, updatedAt: now };
            w.attempts.push(a);
            w.reason = "sending";
            const requestedBy = continueStopped ? "사용자가 이 응답의 이어가기를 요청했습니다." : "사용자가 등록한 자동 이어가기 요청입니다.";
            const prompt = [a.marker, requestedBy + " 중단 전 체크포인트와 현재 파일·Git·PR·실행 작업 상태를 먼저 확인하세요.", "이미 완료한 작업을 반복하거나 실행 중인 작업을 다시 시작하지 마세요. 실행 중이면 기존 결과를 기다리세요.", "원래 요청의 남은 작업만 이어서 진행하세요. 사용자 승인이나 추가 정보가 필요하면 기다리세요.", "원래 요청: " + w.task, "검증된 체크포인트: " + (w.checkpoint.summary || "미등록. 현재 상태부터 확인하세요."), "다음 작업: " + (w.checkpoint.nextAction || "기존 요청의 남은 범위 확인")].join("\n");
            return { watch: w, attempt: a, prompt };
        });
    }
    async receipt(id, attemptId, status) {
        return await this.change(() => {
            const w = this.get(id), a = w.attempts.find(a => a.id === attemptId);
            if (!a)
                continuationError("ATTEMPT_NOT_FOUND");
            if (a.status === "sending") {
                a.status = status;
                a.updatedAt = this.now();
                w.reason = status;
            }
            return w;
        });
    }
}
