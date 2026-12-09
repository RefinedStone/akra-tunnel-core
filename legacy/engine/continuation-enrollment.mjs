import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import * as z from "zod/v4";
import { chatUrlSchema, continuationPluginSchema, isAkraManagedObservation, observationSchema } from "./continuation-contracts.mjs";
import { MAX_ACTIVE_WATCHES } from "./continuation-store.mjs";
import { CHAT_TAG_PATTERN } from "./continuation-chat-tag.mjs";
export const enrollmentPolicySchema = z.object({
    enabled: z.boolean(),
    plugins: z.array(continuationPluginSchema).min(1).max(8),
    mode: z.enum(["observe", "browser_auto"]).default("browser_auto"),
    maxResumes: z.number().int().min(1).max(5).default(2),
    locale: z.enum(["ko", "en"]).default("ko"),
    recentLimit: z.number().int().min(1).max(30).default(12),
});
const decisionSchema = z.object({
    chatUrl: chatUrlSchema, turnId: z.string().max(512).nullable(),
    reason: z.enum(["registered", "already_registered", "paused", "stopped", "completed", "no_tunnel_mention", "continuation_turn", "akra_managed_chat", "page_not_ready", "watch_capacity"]),
    watchId: z.string().regex(/^[a-f0-9]{32}$/).optional(), checkedAt: z.number().int().nonnegative(),
});
export const DISCOVERY_TIMING = { navigationMs: 60_000, sidebarMs: 10 * 60_000, revisitMs: 30 * 60_000, rateLimitMs: 15 * 60_000, hintRevisitMs: 5 * 60_000 };
const MAX_HINTS = 10, MAX_PUSH_TYPES = 10;
export const DISCOVERY_HOME = "https://chatgpt.com/";
const time = z.number().int().nonnegative();
const pacingSchema = z.object({
    nextNavigationAt: time, nextSidebarAt: time, rateLimitedUntil: time,
    visits: z.array(z.object({ chatUrl: chatUrlSchema, at: time })).max(100),
});
const emptyPacing = () => ({ nextNavigationAt: 0, nextSidebarAt: 0, rateLimitedUntil: 0, visits: [] });
// Chat tag -> conversation URL, learned from the page's own conversation response.
const tagBindingSchema = z.object({ tag: z.string().regex(CHAT_TAG_PATTERN), chatUrl: chatUrlSchema, at: time });
const stateSchema = z.object({ policy: enrollmentPolicySchema.nullable(), decisions: z.array(decisionSchema).max(100),
    pacing: pacingSchema.default(emptyPacing), tagBindings: z.array(tagBindingSchema).max(100).default([]) });
/** Only the browser broker writes this bounded, private enrollment ledger. */
export class ContinuationEnrollment {
    home;
    now;
    timing;
    state = { policy: null, decisions: [], pacing: emptyPacing(), tagBindings: [] };
    queue = Promise.resolve();
    discovery = { reason: "disabled", checkedAt: 0, candidates: 0 };
    // Push hints live in memory only: they name chats the page saw activity for, never the activity itself.
    hints = [];
    push = { sockets: 0, frames: 0, conversationFrames: 0, lastFrameAt: 0, lastConversationAt: 0, types: [], shapes: [] };
    constructor(home, now = () => Date.now(), timing = DISCOVERY_TIMING) {
        this.home = home;
        this.now = now;
        this.timing = timing;
    }
    async load() {
        try {
            this.state = stateSchema.parse(JSON.parse(await readFile(path.join(this.home, "enrollment.json"), "utf8")));
        }
        catch (e) {
            if (e.code !== "ENOENT")
                throw new Error("ENROLLMENT_STATE_INVALID");
        }
        this.discovery.reason = this.state.policy?.enabled ? "awaiting_discovery" : "disabled";
    }
    status() {
        const { policy, decisions, pacing } = this.state;
        const reason = policy?.enabled && this.now() < pacing.rateLimitedUntil ? "rate_limited" : this.discovery.reason;
        return structuredClone({ policy, decisions, discovery: { ...this.discovery, reason,
                nextNavigationAt: Math.max(pacing.nextNavigationAt, pacing.rateLimitedUntil), rateLimitedUntil: pacing.rateLimitedUntil,
                push: { ...this.push, hints: this.hints.length }, tagBindings: this.state.tagBindings.length, tagDiagnostics: this.tagDiagnostics } });
    }
    addHint(chatUrl) {
        if (!chatUrlSchema.safeParse(chatUrl).success || this.hints.includes(chatUrl))
            return false;
        this.hints = [chatUrl, ...this.hints].slice(0, MAX_HINTS);
        return true;
    }
    /** Records that a conversation's tool results carry these tags. */
    bindTags(chatUrl, tags) {
        chatUrlSchema.parse(chatUrl);
        const valid = tags.filter(tag => CHAT_TAG_PATTERN.test(tag)).slice(0, 4);
        return this.change(() => {
            if (!valid.length)
                return;
            const now = this.now();
            this.state.tagBindings = [...valid.map(tag => ({ tag, chatUrl, at: now })),
                ...this.state.tagBindings.filter(b => !valid.includes(b.tag))].slice(0, 100);
        });
    }
    /** A tagged tool call names its chat exactly once the tag is bound: discovery opens that chat first. */
    noteTaggedCall(tag) {
        const binding = typeof tag === "string" ? this.state.tagBindings.find(b => b.tag === tag) : undefined;
        return binding ? this.addHint(binding.chatUrl) : false;
    }
    // Memory-only diagnostics for tag binding: outcome counts, author roles, backend path templates.
    tagDiagnostics = { responses: {}, bodies: {}, paths: [],
        // Newest first: the last body outcome per conversation, so a single chat's result can be read.
        byChat: [] };
    noteTagDiagnostic(event) {
        const d = this.tagDiagnostics, word = (v) => typeof v === "string" && /^[\w/{}.:-]{1,80}$/.test(v) ? v : undefined;
        const count = (table, key) => {
            if (key && (key in table || Object.keys(table).length < 16))
                table[key] = (table[key] ?? 0) + 1;
        };
        if (event.kind === "response")
            count(d.responses, word(event.outcome));
        if (event.kind === "body") {
            count(d.bodies, word(event.outcome));
            const outcome = word(event.outcome), chatUrl = typeof event.chatUrl === "string" && chatUrlSchema.safeParse(event.chatUrl).success ? event.chatUrl : undefined;
            if (outcome && chatUrl) {
                const bytes = Number.isSafeInteger(event.bytes) ? event.bytes : undefined;
                d.byChat = [{ chatUrl, outcome, ...(bytes !== undefined ? { bytes } : {}), at: this.now() }, ...d.byChat.filter(c => c.chatUrl !== chatUrl)].slice(0, 30);
            }
        }
        const path = word(event.path);
        if (event.kind === "path" && path)
            d.paths = [path, ...d.paths.filter(p => p !== path)].slice(0, 20);
    }
    notePushSocket() { this.push.sockets++; }
    /** Records one received push frame. Returns true when it named a chat that discovery should open next. */
    notePushFrame(frame) {
        const now = this.now();
        this.push.frames++;
        this.push.lastFrameAt = now;
        if (frame.type && !this.push.types.includes(frame.type) && this.push.types.length < MAX_PUSH_TYPES)
            this.push.types.push(frame.type);
        // Newest distinct shapes first; they show the real frame format without values.
        if (frame.shape)
            this.push.shapes = [frame.shape, ...this.push.shapes.filter(s => s !== frame.shape)].slice(0, MAX_PUSH_TYPES);
        if (!frame.conversationIds.length)
            return false;
        this.push.conversationFrames++;
        this.push.lastConversationAt = now;
        let added = false;
        for (const id of frame.conversationIds)
            added = this.addHint(`https://chatgpt.com/c/${id}`) || added;
        return added;
    }
    canDiscover() {
        return !!this.state.policy?.enabled && this.now() >= this.state.pacing.rateLimitedUntil;
    }
    noteDiscovery(reason, candidates = 0) {
        this.discovery = { reason, checkedAt: this.now(), candidates };
    }
    // Reserve before loadURL. Restarts, repeated MCP calls and failed loads share the same navigation budget.
    reserveDiscoveryPage(urls, watches) {
        return this.change(() => {
            const { policy, decisions, pacing } = this.state;
            const now = this.now();
            if (!policy?.enabled || now < Math.max(pacing.nextNavigationAt, pacing.rateLimitedUntil))
                return null;
            if (watches.filter(watch => watch.enabled).length >= MAX_ACTIVE_WATCHES) {
                this.noteDiscovery("watch_capacity");
                return null;
            }
            const lastSeen = new Map(decisions.map(d => [d.chatUrl, d.checkedAt]));
            for (const v of pacing.visits)
                lastSeen.set(v.chatUrl, Math.max(v.at, lastSeen.get(v.chatUrl) ?? 0));
            const latestWatch = new Map(watches.map(w => [w.chatUrl, w]));
            const openable = (url) => {
                const w = latestWatch.get(url);
                return chatUrlSchema.safeParse(url).success && (!w || (!w.stopped && w.checkpoint.stage === "complete"));
            };
            const visit = (url) => {
                pacing.visits = [{ chatUrl: url, at: now }, ...pacing.visits.filter(v => v.chatUrl !== url && now - v.at < this.timing.revisitMs)].slice(0, 100);
            };
            // A pushed chat goes first. A chat that streams for minutes sends many frames, so it waits out a short cooldown.
            this.hints = this.hints.filter(openable);
            const hintRevisitMs = this.timing.hintRevisitMs ?? DISCOVERY_TIMING.hintRevisitMs;
            const hinted = this.hints.find(url => { const at = lastSeen.get(url); return at === undefined || now - at >= hintRevisitMs; });
            let page = DISCOVERY_HOME;
            if (hinted) {
                this.hints = this.hints.filter(url => url !== hinted);
                page = hinted;
                visit(page);
            }
            else if (now < pacing.nextSidebarAt) {
                const eligible = urls.slice(0, policy.recentLimit).filter(url => {
                    const at = lastSeen.get(url);
                    return openable(url) && (at === undefined || now - at >= this.timing.revisitMs);
                }).sort((a, b) => (lastSeen.get(a) ?? -1) - (lastSeen.get(b) ?? -1));
                if (!eligible[0]) {
                    this.noteDiscovery("waiting_to_revisit", urls.length);
                    return null;
                }
                page = eligible[0];
                visit(page);
            }
            else
                pacing.nextSidebarAt = now + this.timing.sidebarMs;
            pacing.nextNavigationAt = now + this.timing.navigationMs;
            return page;
        });
    }
    rateLimited(retryAfter) {
        return this.change(() => {
            const now = this.now(), value = retryAfter?.trim() ?? "";
            const retryAt = /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);
            this.state.pacing.rateLimitedUntil = Math.max(this.state.pacing.rateLimitedUntil, now + this.timing.rateLimitMs, Number.isSafeInteger(retryAt) ? retryAt : 0);
        });
    }
    async change(fn) {
        const op = this.queue.then(async () => {
            const before = structuredClone(this.state);
            try {
                const result = await fn();
                if (JSON.stringify(before) === JSON.stringify(this.state))
                    return structuredClone(result);
                await mkdir(this.home, { recursive: true, mode: 0o700 });
                const file = path.join(this.home, "enrollment.json"), temp = file + "." + randomBytes(8).toString("hex") + ".tmp";
                const handle = await open(temp, "wx", 0o600);
                try {
                    await handle.writeFile(JSON.stringify(this.state));
                    await handle.sync();
                }
                finally {
                    await handle.close();
                }
                try {
                    await rename(temp, file);
                }
                catch (e) {
                    await rm(temp, { force: true });
                    throw e;
                }
                return structuredClone(result);
            }
            catch (e) {
                this.state = before;
                throw e;
            }
        });
        this.queue = op.catch(() => { });
        return await op;
    }
    configure(input) {
        const policy = enrollmentPolicySchema.parse(input);
        return this.change(() => {
            this.state.policy = policy;
            this.noteDiscovery(policy.enabled ? "awaiting_discovery" : "disabled");
            return this.status();
        });
    }
    unavailable(chatUrl) {
        chatUrlSchema.parse(chatUrl);
        return this.change(() => {
            if (!this.canDiscover())
                return;
            const previous = this.state.decisions.find(d => d.chatUrl === chatUrl);
            // Keep the last verified turn/watch so a temporary page outage cannot
            // erase the completed-turn receipt and later enroll it a second time.
            if (previous?.watchId)
                return;
            const decision = decisionSchema.parse({ chatUrl, turnId: null, reason: "page_not_ready", checkedAt: this.now() });
            this.state.decisions = [decision, ...this.state.decisions.filter(d => d.chatUrl !== chatUrl)].slice(0, 100);
        });
    }
    async consider(store, value) {
        const observation = observationSchema.parse(value);
        chatUrlSchema.parse(observation.chatUrl);
        return this.change(async () => {
            const policy = this.state.policy;
            if (!policy || !this.canDiscover())
                return null;
            for (const d of this.state.decisions) {
                if (d.watchId && store.list().some(w => w.id === d.watchId && w.checkpoint.stage === "complete"))
                    d.reason = "completed";
            }
            const previous = this.state.decisions.find(d => d.chatUrl === observation.chatUrl);
            const existing = store.list().filter(w => w.chatUrl === observation.chatUrl).sort((a, b) => b.createdAt - a.createdAt);
            const live = existing.find(w => !w.stopped && w.checkpoint.stage !== "complete");
            const mentioned = (observation.plugins ?? []).some(p => policy.plugins.some(allowed => allowed.appId === p.appId));
            let reason, watchId;
            if (isAkraManagedObservation(observation))
                reason = "akra_managed_chat";
            else if (live) {
                reason = live.enabled ? "already_registered" : "paused";
                watchId = live.id;
            }
            else if (existing[0]?.stopped) {
                reason = "stopped";
                watchId = existing[0].id;
            }
            else if (!observation.turnId || !observation.latestUserText || observation.phase === "load_failed")
                reason = "page_not_ready";
            else if (observation.latestUserText.includes("[AKRA_CONTINUE:"))
                reason = "continuation_turn";
            // Users mention the app once and keep chatting, so a stored tool call to the tunnel app also counts.
            else if (!mentioned && !observation.tunnelUsed)
                reason = "no_tunnel_mention";
            else if (previous?.turnId === observation.turnId && previous.watchId && (existing.some(w => w.id === previous.watchId && w.checkpoint.stage === "complete") || previous.reason === "completed")) {
                reason = "completed";
                watchId = previous.watchId;
            }
            else {
                try {
                    const watch = await store.startAutomatically({ chatUrl: observation.chatUrl, task: observation.latestUserText.slice(0, 6000),
                        mode: policy.mode, includeCurrentFailure: true, maxResumes: policy.maxResumes, locale: policy.locale,
                        // Without a mention chip, a continuation still selects the configured tunnel app.
                        requiredPlugins: mentioned ? observation.plugins ?? [] : policy.plugins });
                    const updated = await store.observe(watch.id, observation);
                    reason = updated.checkpoint.stage === "complete" ? "completed" : "registered";
                    watchId = watch.id;
                }
                catch (e) {
                    if (e.code !== "WATCH_CAPACITY")
                        throw e;
                    reason = "watch_capacity";
                }
            }
            const decision = decisionSchema.parse({ chatUrl: observation.chatUrl, turnId: observation.turnId, reason, watchId, checkedAt: this.now() });
            this.state.decisions = [decision, ...this.state.decisions.filter(d => d.chatUrl !== observation.chatUrl)].slice(0, 100);
            return decision;
        });
    }
}
