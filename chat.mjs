import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { attachmentDom, MAX_ATTACHMENT_BYTES, observeUploads, readAttachments } from "./chat-attachments.mjs";
import { chatDom } from "./chat-dom.mjs";
import { pickerDom } from "./chat-picker.mjs";
import { leaseState, syncDirectory, writeSynced } from "./host-lease.mjs";
import { continuationDom } from "./legacy/continuation-dom.mjs";
import { selectPlugins } from "./legacy/continuation-input.mjs";

export { acquireHostLease } from "./host-lease.mjs";
export { selectChatHome } from "./chat-home-migration.mjs";

const origin = "https://chatgpt.com";
const temporaryQuery = "?temporary-chat=true";
const temporaryStartUrl = origin + "/" + temporaryQuery;
const conversationUrl = value => typeof value === "string" && /^https:\/\/chatgpt\.com\/c\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const digest = value => createHash("sha256").update(value).digest("hex");
const checkId = id => {
  if (typeof id !== "string" || !id.trim() || id.length > 256) throw new Error("CHAT_REQUEST_ID_INVALID");
};
const BOUND_STOP_TTL_MS = 30_000;
const scopeId = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,256}$/.test(value);
const stopScope = (value, requestId) => {
  if (!value || typeof value !== "object") return null;
  const { version, webHostId, threadId, turnId, accountFingerprint } = value;
  if (version !== 1 || !scopeId(webHostId) || !scopeId(threadId) || !scopeId(turnId) || turnId !== requestId ||
      typeof accountFingerprint !== "string" || !/^[0-9a-f]{64}$/.test(accountFingerprint)) return null;
  return Object.freeze({ version, webHostId, threadId, turnId, accountFingerprint });
};
const scopeDigest = scope => digest(JSON.stringify(["bound-stop-v1", scope.webHostId, scope.accountFingerprint, scope.threadId, scope.turnId]));
// A frontend deadline bounds lease occupancy. Read-only work may finish
// late; an effect provider must enforce the same revoked permit at execution.
async function withinStopPermit(signal, run) {
  if (signal.aborted) throw new Error("CHAT_BOUND_STOP_REVOKED");
  let revoke;
  const expiry = new Promise((_, reject) => {
    revoke = () => reject(new Error("CHAT_BOUND_STOP_REVOKED"));
    signal.addEventListener("abort", revoke, { once: true });
  });
  try { return await Promise.race([expiry, run()]); }
  finally { signal.removeEventListener("abort", revoke); }
}
const boundCollisionCount = seen =>
  seen?.phase === "failed" && seen.reason === "duplicate_marker" && seen.state === "ambiguous" &&
    seen.markerObserved === true && seen.ready === false && seen.clicked === false &&
    Number.isSafeInteger(seen.markerCount) && seen.markerCount >= 2 ? seen.markerCount : 0;
function quarantineMarkerCollision(record, count) {
  record.markerCount = Math.max(record.markerCount ?? 0, count);
  record.phase = "failed";
  record.reason = "duplicate_marker";
  record.recovery = "none";
  delete record.result;
}
const validConnector = value => value === undefined || (typeof value?.name === "string" && typeof value.appId === "string" &&
  /^[\p{L}\p{N}_. -]{1,100}$/u.test(value.name) && /^asdk_app_[a-zA-Z0-9_-]{1,180}$/.test(value.appId));
// A model is a picker row's model-switcher test id or its 1-based position; an effort is a slider position.
const validModel = value => value === undefined || (typeof value === "string" && /^(?:legacy:gpt-6|model-switcher-[\w.-]{1,100}|position:[1-9]\d?)$/.test(value));
const validEffort = value => value === undefined || (Number.isSafeInteger(value) && value >= 0 && value <= 10);
const keyCodes = { ArrowLeft: 37, ArrowRight: 39, Escape: 27 };
// Selection errors from the shared legacy picker. Other errors keep the existing failure handling.
const connectorReasons = { PLUGIN_SELECTION_UNAVAILABLE: "connector_not_found", PLUGIN_CONTEXT_MISSING: "connector_unconfirmed",
  DRAFT_CHANGED: "connector_unconfirmed", TARGET_NOT_READY: "connector_unconfirmed" };
const publicObservation = ({ requestId, delivery, phase, reason, evidence, recovery, resumes, chatUrl, approvalCancelled, markerCount }) =>
  ({ requestId, delivery, phase: markerCount > 1 ? "failed" : phase,
    ...(markerCount > 1 ? { reason: "duplicate_marker" } : reason ? { reason } : {}), evidence, recovery, resumes,
    ...(chatUrl ? { chatUrl } : {}), ...(approvalCancelled ? { approvalCancelled: true } : {}) });
// Account cooldown after a rate limit: 5, 15, then 30 minutes until a response completes.
const cooldownSteps = [5 * 60_000, 15 * 60_000, 30 * 60_000];
// Time for the handoff card to close after "Stay in Chat".
const handoffMs = 1_000;
// The send point must hold across two reads this far apart, within this many reads.
const SEND_SETTLE_MS = 150;
const SEND_SETTLE_READS = 10;
// Upload and processing of all attachments must finish within this time; previews are read this often.
const ATTACH_MS = 120_000;
const ATTACH_POLL_MS = 250;
// Cleanup of an unsent job's previews: at most this long, and done after this many clear reads in a row.
const DETACH_MS = 30_000;
const DETACH_CLEAR_READS = 3;
const samePoint = (a, b) => !!a && !!b && a.x === b.x && a.y === b.y;
const interruptedDelivery = record => record.sendAttempts === 0 ? "not_sent" : "send_uncertain";
// Card text goes only to the caller that observes it; the job file keeps the card id.
const withApproval = (observation, live) => live?.approval && observation.phase === "blocked" && observation.reason === "approval" ? { ...observation, approval: live.approval } : observation;
const systemClock = { now: () => Date.now(), sleep: ms => delay(ms) };
// Keep each card's first decision window and click journal even when the renderer
// loses a sample, briefly removes a card, or shows another card before this one.
function rememberApproval(record, approval, now) {
  const history = record.approvalHistory ??= [];
  // Older records have only the latest approval; migrate it without resetting time.
  if (record.approval && !history.some(entry => entry.id === record.approval.id)) history.push(record.approval);
  if (!approval) return undefined;
  let entry = history.find(item => item.id === approval.id);
  if (!entry) {
    entry = { id: approval.id, seenAt: now };
    history.push(entry);
  }
  return entry;
}


export class ChatSessionService {
  #home;
  #state;
  #pageFor;
  #readyMs;
  #settleMs;
  #clock;
  #approvalMs;
  #inputDrivenFrames;
  #boundStop;
  // shortcut: cooldown lives in memory only, so a host restart forgets it; persist it beside chat-jobs-v1 if restarts hit limits.
  #limits = 0;
  #coolUntil = 0;

  // inputDrivenFrames: the page view is never shown and draws a frame only on input (a hidden Electron view).
  constructor({ home, lease, pageFor, readinessMs = 10_000, settleMs = 2_000, clock = systemClock, approvalMs = 60_000, inputDrivenFrames = false, boundStop }) {
    this.#home = home;
    this.#state = leaseState(lease);
    this.#pageFor = pageFor;
    if (!Number.isFinite(readinessMs) || readinessMs < 0 || readinessMs > 60_000) throw new Error("CHAT_READINESS_INVALID");
    if (!Number.isFinite(settleMs) || settleMs < 0 || settleMs > 60_000) throw new Error("CHAT_SETTLE_INVALID");
    if (!Number.isFinite(approvalMs) || approvalMs < 0 || approvalMs > 600_000) throw new Error("CHAT_APPROVAL_INVALID");
    this.#approvalMs = approvalMs;
    this.#readyMs = readinessMs;
    this.#settleMs = settleMs;
    this.#clock = clock;
    this.#inputDrivenFrames = inputDrivenFrames === true;
    if (boundStop !== undefined) {
      const { verify, activePage, submissionPage, cancelPendingApproval } = boundStop ?? {};
      if (typeof verify !== "function" || typeof activePage !== "function" ||
          (submissionPage !== undefined && typeof submissionPage !== "function") ||
          (cancelPendingApproval !== undefined && typeof cancelPendingApproval !== "function")) {
        throw new Error("CHAT_BOUND_STOP_AUTHORITY_INVALID");
      }
      this.#boundStop = {
        verify: verify.bind(boundStop), activePage: activePage.bind(boundStop),
        submissionPage: submissionPage?.bind(boundStop),
        cancelPendingApproval: cancelPendingApproval?.bind(boundStop),
      };
    }
  }

  status() {
    if (!this.#state?.active) return { host: false, reason: "chat_host_busy" };
    const cooldownMs = this.#coolUntil - this.#clock.now();
    return cooldownMs > 0 ? { host: true, reason: "chat_rate_limited", cooldownMs } : { host: true };
  }

  #noteLimit({ phase, reason }) {
    if (phase === "complete") this.#limits = 0;
    // A limit seen while still cooling is the same episode; it never extends the wait.
    if ((phase !== "limited" && reason !== "rate_limited") || this.#clock.now() < this.#coolUntil) return;
    this.#coolUntil = this.#clock.now() + cooldownSteps[Math.min(this.#limits, cooldownSteps.length - 1)];
    this.#limits++;
  }

  // A non-owner may read the last atomic snapshot, never drive a page,
  // settle an uncertain send, or create files on behalf of the owner.
  async #readSnapshot(id) {
    checkId(id);
    const home = await realpath(this.#home).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (home === null) return null;
    if (this.#state && home !== this.#state.home) throw new Error("CHAT_HOST_HOME_MISMATCH");
    const record = await readFile(path.join(home, "chat-jobs-v1", digest(id) + ".json"), "utf8")
      .then(JSON.parse, error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
    if (record && record.requestId !== id) throw new Error("CHAT_RECORD_INVALID");
    return record;
  }

  #run(id, operation, existingOnly = false) {
    checkId(id);
    const state = this.#state;
    if (!state?.active) return Promise.reject(new Error("CHAT_HOST_BUSY"));
    const result = state.queue.then(async () => {
      this.#assertActive();
      if (await realpath(this.#home) !== state.home) throw new Error("CHAT_HOST_HOME_MISMATCH");
      const directory = path.join(state.home, "chat-jobs-v1");
      if (!existingOnly) {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await syncDirectory(state.home);
      }
      const file = path.join(directory, digest(id) + ".json");
      const record = await readFile(file, "utf8").then(JSON.parse, error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (record && record.requestId !== id) throw new Error("CHAT_RECORD_INVALID");
      const save = async (entry, beforePublish) => {
        const pending = path.join(directory, "." + randomUUID());
        try {
          await writeSynced(pending, JSON.stringify(entry));
          if (beforePublish && (!(await beforePublish.check()) || !beforePublish.current())) return false;
          await rename(pending, file);
          await syncDirectory(directory);
          return true;
        } finally { await rm(pending, { force: true }); }
      };
      return operation(record, save);
    });
    state.queue = result.catch(() => {});
    return result;
  }

  #assertActive(page) {
    if (!this.#state?.active) throw new Error("CHAT_HOST_BUSY");
    page?.assertActive?.();
  }

  submit({ requestId, session, instruction, maxResumes, connector: input, model, effort, attachments: files, boundStopScope }) {
    // Snapshot once: validation, fingerprint, selection and send use the same values.
    const connector = input && typeof input === "object" ? { name: input.name, appId: input.appId } : input;
    const choice = model !== undefined || effort !== undefined ? { model, effort } : null;
    const attachments = readAttachments(files);
    const mode = session?.mode;
    const chatUrl = mode === "continue" ? session.chatUrl : undefined;
    const scope = boundStopScope === undefined ? undefined : stopScope(boundStopScope, requestId);
    if (scope === null || (scope && (!this.#boundStop?.submissionPage || mode === "temporary"))) throw new Error("CHAT_BOUND_STOP_SCOPE_INVALID");
    const stopBinding = scope ? scopeDigest(scope) : undefined;
    if (!["new", "temporary", "continue"].includes(mode) || (mode === "continue" && !conversationUrl(chatUrl)) ||
        typeof instruction !== "string" || !instruction.trim() || instruction.length > 250_000 ||
        !Number.isSafeInteger(maxResumes) || maxResumes < 0 || !validConnector(connector) ||
        !validModel(model) || !validEffort(effort) || !attachments) throw new Error("CHAT_REQUEST_INVALID");
    const startUrl = chatUrl ?? (mode === "temporary" ? temporaryStartUrl : origin + "/");
    // Without a choice or files the fingerprint stays as before, so stored requests keep matching.
    const fingerprint = digest(JSON.stringify([mode, chatUrl, instruction, maxResumes, ...(connector ? [connector.appId, connector.name] : []),
      ...(choice ? ["model", model ?? null, effort ?? null] : []),
      ...(attachments.length ? ["attachments", ...attachments.map(file => file.name)] : []),
      ...(stopBinding ? ["bound-stop-v1", stopBinding] : [])]));
    return this.#run(requestId, async (existing, save) => {
      const bindingProof = scope ? await this.#verifyBoundStop(scope, "bind") : undefined;
      if (scope && !bindingProof) throw new Error("CHAT_BOUND_STOP_UNVERIFIED");
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new Error("CHAT_REQUEST_CONFLICT");
        return publicObservation(await this.#settleUncertain(existing, save));
      }
      for (const file of attachments) {
        const info = await stat(file.path).catch(() => null);
        if (!info?.isFile() || info.size === 0 || info.size > MAX_ATTACHMENT_BYTES) throw new Error("CHAT_REQUEST_INVALID");
      }
      // Not persisted: the same request ID may be submitted again after the cooldown.
      if (bindingProof?.aborted) throw new Error("CHAT_BOUND_STOP_UNVERIFIED");
      if (this.status().cooldownMs) return publicObservation({ requestId, delivery: "not_sent", phase: "limited", reason: "cooldown",
        evidence: "none", recovery: "none", resumes: 0, chatUrl });
      const record = { requestId, fingerprint, mode, marker: "[akra-chat:" + randomUUID() + "]", delivery: "not_sent",
        phase: "unknown", evidence: "none", recovery: "none", resumes: 0, maxResumes, chatUrl,
        sendAttempts: 0, markerCount: 0, approvalHistory: [], observationCount: 0,
        ...(stopBinding ? { stopBinding } : {}) };
      // Reserve the ID before any page operation. A later submit never injects
      // a second draft, even if this process died before dispatch.
      await save(record);
      // No generic page fallback for an opted-in job. The frontend enforces
      // the revocable identity at its actual page/input dispatch boundary.
      const submission = scope ? AbortSignal.any([bindingProof, this.#state.revocation.signal]) : undefined;
      const requireBoundInput = scope ? async () => {
        const verified = await this.#verifyBoundStop(scope, "submit_effect", submission);
        if (!verified || submission.aborted) {
          throw Object.assign(new Error("CHAT_BOUND_SUBMIT_UNVERIFIED"), {
            chatObservation: { phase: "blocked", reason: "bound_submit_unverified" },
          });
        }
      } : undefined;
      const draft = record.marker + "\n\n" + instruction;
      let page;
      // Set once this job's files reached the input. A job that ends unsent removes their previews.
      let attached = false;
      let cleanupConnector;
      try {
        if (requireBoundInput) {
          await requireBoundInput();
          page = await withinStopPermit(submission, () => this.#boundStop.submissionPage(scope, submission));
          if (!page) throw new Error("CHAT_BOUND_SUBMIT_UNVERIFIED");
        } else {
          page = await this.#pageFor(requestId);
        }
        this.#assertActive(page);
        // A full load costs dozens of backend requests; stay when already in the conversation.
        // New and temporary jobs always load, so earlier turns never block the bootstrap.
        if (mode !== "continue" || await page.url() !== startUrl) {
          if (requireBoundInput) await requireBoundInput();
          await page.load(startUrl);
        }
        const deadline = this.#clock.now() + this.#readyMs;
        const focus = async () => {
          this.#assertActive(page);
          if (requireBoundInput) await requireBoundInput();
          await page.focus();
          this.#assertActive(page);
          return this.#dom(page, record, { action: "focus", expectedUrl: startUrl, bootstrap: mode !== "continue" });
        };
        let ready;
        do {
          ready = await focus();
          if (ready.ready || ["blocked", "limited"].includes(ready.phase) || this.#clock.now() >= deadline) break;
          await this.#clock.sleep(Math.min(200, Math.max(0, deadline - this.#clock.now())));
        } while (true);
        if (ready.ready && requireBoundInput) await requireBoundInput();
        if (!ready.ready) {
          record.phase = ready.phase ?? "unknown";
          if (ready.reason) record.reason = ready.reason;
          if (["blocked", "limited", "load_failed"].includes(record.phase)) record.evidence = "dom";
          this.#noteLimit(record);
        } else if (choice && (record.reason = await this.#selectModel(page, choice, startUrl, !!connector, focus, record.marker))) {
          // Nothing is typed before the choice is confirmed, so nothing can be sent.
        } else if (connector && (record.reason = await this.#selectConnector(page, connector, startUrl, record.marker, cleanup => { cleanupConnector = cleanup; }))) {
          // The draft is never inserted, so nothing can be sent.
        } else if (attachments.length && (record.reason = await this.#attach(page, attachments, startUrl, record.marker, () => { attached = true; }))) {
          // The draft is never inserted, so nothing can be sent.
        } else if (page.cdp) {
          this.#assertActive(page);
          // Attaching cannot submit a message. Fail before inserting a draft or marking it sending.
          if (!page.cdp.isAttached()) await page.cdp.attach("1.3");
          if (!page.cdp.isAttached()) throw new Error("CHAT_CDP_UNAVAILABLE");
          this.#assertActive(page);
          const args = { marker: record.marker, draft, expectedUrl: startUrl, bootstrap: mode !== "continue", chip: connector,
            files: attachments.map(file => file.name) };
          if (requireBoundInput) await requireBoundInput();
          let prepared = await this.#dom(page, record, { ...args, action: "prepare" });
          // The send button can appear a moment after the draft. Wait for it, then drop the draft if it never came.
          const sendBy = this.#clock.now() + this.#readyMs;
          while (!prepared.point && prepared.inserted && this.#clock.now() < sendBy) {
            await this.#clock.sleep(Math.min(200, Math.max(0, sendBy - this.#clock.now())));
            this.#assertActive(page);
            prepared = await this.#dom(page, record, { ...args, action: "confirm" });
          }
          // The composer can still move after the draft (2026-12-06), and a press at a moving point stops the click
          // half way. Press only at a point that held across two reads; drop the draft if it never holds.
          // A never-shown view advances that move only on input, so there each read follows a hover, never a press.
          for (let reads = 1; prepared.point; reads++) {
            const held = prepared.point;
            if (this.#inputDrivenFrames) {
              this.#assertActive(page);
              if (await page.url() !== startUrl) throw new Error("CHAT_TARGET_CHANGED");
              await page.cdp.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x: held.x, y: held.y });
            }
            await this.#clock.sleep(SEND_SETTLE_MS);
            this.#assertActive(page);
            prepared = await this.#dom(page, record, { ...args, action: "confirm" });
            if (samePoint(prepared.point, held)) break;
            // Only a point that kept moving becomes a dropped draft; any other observation stays as it was read.
            if (reads === SEND_SETTLE_READS && prepared.point) prepared = { inserted: true };
          }
          const settled = prepared.point;
          if (!prepared.point && prepared.inserted) {
            this.#assertActive(page);
            await this.#dom(page, record, { ...args, action: "clear" });
          }
          if (!prepared.point) {
            if (prepared.phase) {
              record.phase = prepared.phase;
              if (prepared.reason) record.reason = prepared.reason;
              this.#noteLimit(prepared);
            }
          } else {
            // The durable write must precede the click, never the other way round.
            record.delivery = "sending";
            await save(record);
            this.#assertActive(page);
            const confirmed = await this.#dom(page, record, { ...args, action: "confirm" });
            if (!samePoint(confirmed.point, settled)) {
              record.delivery = "not_sent";
              // A send point that moved again after it held is never pressed; this job's unchanged draft goes too.
              if (confirmed.point) {
                this.#assertActive(page);
                await this.#dom(page, record, { ...args, action: "clear" });
              }
              if (confirmed.phase) record.phase = confirmed.phase;
              if (confirmed.reason) record.reason = confirmed.reason;
              this.#noteLimit(confirmed);
            } else {
              await this.#clickOnce(page, record, args, confirmed.point, save, requireBoundInput);
              record.delivery = await this.#accepted(page, record) ? "host_acknowledged" : "send_uncertain";
            }
          }
        } else {
          this.#assertActive(page);
          if (connector) await this.#assertChatInput(page, record.marker, startUrl);
          // After a chip the marker needs its own line to stay observable.
          if (requireBoundInput) await requireBoundInput();
          await page.insertText(connector ? "\n" + draft : draft);
          // The durable write must precede the click, never the other way round.
          record.delivery = "sending";
          await save(record);
          this.#assertActive(page);
          if (requireBoundInput) await requireBoundInput();
          record.sendAttempts = 1;
          await save(record);
          if (requireBoundInput) {
            try { await requireBoundInput(); }
            catch (error) { record.sendAttempts = 0; throw error; }
          }
          const sent = await this.#dom(page, record, { action: "send", draft, expectedUrl: startUrl, bootstrap: mode !== "continue", chip: connector });
          record.delivery = sent.clicked === true ? "host_acknowledged" : sent.clicked === false ? "not_sent" : "send_uncertain";
          if (sent.clicked !== true && sent.phase) {
            record.phase = sent.phase;
            if (sent.reason) record.reason = sent.reason;
            this.#noteLimit(sent);
          }
        }
      } catch (error) {
        if (record.delivery === "sending") record.delivery = interruptedDelivery(record);
        else if (error?.chatObservation) {
          record.phase = error.chatObservation.phase ?? "unknown";
          record.reason = error.chatObservation.reason;
          record.evidence = ["blocked", "limited"].includes(record.phase) ? "dom" : "none";
          this.#noteLimit(record);
        } else record.phase = "load_failed";
      }
      if (attached && record.delivery === "not_sent") await this.#detach(page, attachments, startUrl).catch(() => {});
      if (cleanupConnector && record.delivery === "not_sent") await cleanupConnector().catch(() => {});
      record.submissionFinished = true;
      await save(record);
      return publicObservation(record);
    });
  }

  // Puts this job's files into the composer's image input and waits until ChatGPT reports each upload
  // processed and shows a preview for each. Returns a reason when they are not confirmed; nothing is typed then.
  async #attach(page, attachments, expectedUrl, marker, onAttached) {
    const cdp = page.cdp;
    if (!cdp || typeof cdp.off !== "function") return "attachment_unavailable";
    this.#assertActive(page);
    if (!cdp.isAttached()) await cdp.attach("1.3");
    if (!cdp.isAttached()) return "attachment_unavailable";
    await this.#assertChatInput(page, marker, expectedUrl);
    const names = attachments.map(file => file.name);
    const token = randomUUID();
    const marked = await page.evaluate(attachmentDom, { action: "mark", expectedUrl, token });
    if (!marked?.marked) return "attachment_unavailable";
    const uploads = await observeUploads(cdp, names);
    let processed = false;
    uploads.ready.then(() => { processed = true; }, () => {});
    try {
      const { root } = await cdp.sendCommand("DOM.getDocument", { depth: 0 });
      const { nodeId } = await cdp.sendCommand("DOM.querySelector", { nodeId: root.nodeId, selector: `input[data-akra-upload="${token}"]` });
      if (!nodeId) return "attachment_unavailable";
      this.#assertActive(page);
      onAttached();
      await cdp.sendCommand("DOM.setFileInputFiles", { nodeId, files: attachments.map(file => file.path) });
      const deadline = this.#clock.now() + ATTACH_MS;
      while (true) {
        if (uploads.failure) return uploads.failure;
        this.#assertActive(page);
        const state = await page.evaluate(attachmentDom, { action: "state", expectedUrl, names });
        if (processed && state?.matched === names.length && !state.progress) return undefined;
        if (this.#clock.now() >= deadline) return "attachment_unconfirmed";
        await this.#clock.sleep(ATTACH_POLL_MS);
      }
    } finally {
      uploads.dispose();
    }
  }

  // Removes this job's previews until none is left and no upload is in progress for several reads in a row.
  // Another file of the batch can still be uploading, so a preview that appears later is removed too.
  async #detach(page, attachments, expectedUrl) {
    const names = attachments.map(file => file.name);
    const deadline = this.#clock.now() + DETACH_MS;
    let clear = 0;
    while (this.#clock.now() < deadline) {
      this.#assertActive(page);
      const state = await page.evaluate(attachmentDom, { action: "state", expectedUrl, names });
      if (state?.matched) await page.evaluate(attachmentDom, { action: "remove", expectedUrl, names });
      clear = state?.matched || state?.progress ? 0 : clear + 1;
      if (clear >= DETACH_CLEAR_READS) return;
      await this.#clock.sleep(ATTACH_POLL_MS);
    }
  }

  // The shared picker has its own DOM evaluator, so recheck chat gates at each boundary.
  async #assertChatInput(page, marker, expectedUrl) {
    this.#assertActive(page);
    const observed = await page.evaluate(chatDom, { action: "chat_mode", marker, expectedUrl });
    if (observed.ready !== true) {
      const error = new Error("CHAT_INPUT_BLOCKED");
      error.chatObservation = observed;
      throw error;
    }
  }

  // One trusted click (oracle, MIT). It is never repeated, whatever follows.
  async #clickOnce(page, record, args, { x, y }, save, requireBoundInput) {
    const cdp = page.cdp;
    const verifyTarget = async () => {
      this.#assertActive(page);
      if (await page.url() !== args.expectedUrl) throw new Error("CHAT_TARGET_CHANGED");
      this.#assertActive(page);
      // Each CDP round trip can yield to navigation, takeover or a composer edit.
      const current = await this.#dom(page, record, { ...args, action: "confirm" });
      this.#assertActive(page);
      if (!current.point || current.point.x !== x || current.point.y !== y ||
          await page.url() !== args.expectedUrl) throw new Error("CHAT_TARGET_CHANGED");
      this.#assertActive(page);
    };
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await verifyTarget();
      if (type === "mousePressed") {
        // A hover can move the target but cannot send the draft. Journal the press before handing it to CDP.
        record.sendAttempts = 1;
        try {
          await save(record);
          // Persistence can give the renderer or operator time to change the target again.
          await verifyTarget();
          if (requireBoundInput) await requireBoundInput();
          this.#assertActive(page);
        } catch (error) {
          record.sendAttempts = 0;
          throw error;
        }
      } else {
        if (requireBoundInput) await requireBoundInput();
        this.#assertActive(page);
      }
      await cdp.sendCommand("Input.dispatchMouseEvent", { type, x, y,
        ...(type === "mouseMoved" ? {} : { button: "left", clickCount: 1 }) });
    }
  }

  // Duplicate request markers make the result and every click target ambiguous. Each DOM action
  // keeps the strongest count it saw, so a later redraw or host restart cannot hide it.
  async #dom(page, record, args) {
    const seen = await page.evaluate(chatDom, { ...args, marker: record.marker });
    if (seen?.reason === "duplicate_marker") {
      quarantineMarkerCollision(record, Number.isSafeInteger(seen.markerCount) ? seen.markerCount : 2);
    }
    return seen;
  }

  // A trusted click reports no result, so acceptance is the marker in a user turn before the readiness deadline.
  async #accepted(page, record) {
    const deadline = this.#clock.now() + this.#readyMs;
    do {
      this.#assertActive(page);
      const seen = await this.#dom(page, record, { action: "observe" }).catch(() => ({}));
      if (seen.markerObserved) return true;
      if (this.#clock.now() >= deadline) return false;
      await this.#clock.sleep(Math.min(200, Math.max(0, deadline - this.#clock.now())));
    } while (true);
  }

  // Reuses the legacy mention picker on the idle composer. Returns a reason when the chip is not confirmed.
  async #selectConnector(page, connector, expectedUrl, marker, onInput) {
    await this.#assertChatInput(page, marker, expectedUrl);
    const { turnId } = await page.evaluate(continuationDom, { expectedUrl });
    // allowStopped accepts any idle last turn (or none), not only a failed one.
    const args = { expectedUrl, expectedTurnId: turnId, allowStopped: true, menuOnly: true, akraOwned: true };
    let query = "";
    const cleanup = async () => {
      await this.#assertChatInput(page, marker, expectedUrl);
      const result = await page.evaluate(continuationDom, { ...args, action: "clear_connector", query, plugin: connector });
      // ChatGPT persists drafts asynchronously. Let the empty edit settle before navigation.
      if (result.cleared) await this.#clock.sleep(2000);
    };
    try {
      await selectPlugins({
        read: async (action, extra) => {
          await this.#assertChatInput(page, marker, expectedUrl);
          // Defer cleanup to the guarded not_sent path, including unexpected picker failures.
          if (action === "clear_query") return { cleared: false };
          return page.evaluate(continuationDom, { ...args, action, ...extra });
        },
        insertText: async text => {
          await this.#assertChatInput(page, marker, expectedUrl);
          onInput(cleanup);
          await page.insertText(text);
          query += text;
        },
        assertActive: () => this.#assertActive(page),
      }, [connector]);
    } catch (error) {
      if (!Object.hasOwn(connectorReasons, error.message)) throw error;
      return connectorReasons[error.message];
    }
  }

  // Picks the model row and effort level with trusted input, confirms both in one read and closes the picker.
  // Returns a reason when the choice is not confirmed; then nothing is typed or sent.
  async #selectModel(page, choice, expectedUrl, tools, focus, marker) {
    const context = { expectedUrl, marker, stage: "attach" };
    const fail = reason => {
      try { page.pickerFailure?.(context.stage, reason); } catch { /* Diagnostics cannot affect delivery. */ }
      return reason;
    };
    if (!page.cdp) return fail("model_unavailable");
    try {
      this.#assertActive(page);
      if (!page.cdp.isAttached()) await page.cdp.attach("1.3");
      if (!page.cdp.isAttached()) return fail("model_unavailable");
      const reason = await this.#pick(page, choice, context, tools);
      if (!reason) context.stage = "close";
      const closed = await this.#closePicker(page, context);
      if (reason) return fail(reason);
      if (!closed) return fail("model_unconfirmed");
      context.stage = "composer_focus";
      // The picker took the focus; the draft goes back into the empty composer.
      return (await focus()).ready ? undefined : fail("model_unconfirmed");
    } catch (error) {
      if (error.message === "CHAT_PICKER_CHANGED") return fail("model_unconfirmed");
      throw error;
    }
  }

  async #pick(page, { model, effort }, context, tools) {
    context.stage = "open";
    let state = await this.#openPicker(page, context);
    if (!state) return "model_unavailable";
    const row = next => next?.rows?.find(item => item.id === model);
    const legacy = model === "legacy:gpt-6";
    if (legacy) {
      if (!state.legacySelected) {
        context.stage = "older_models";
        if (!state.olderModels && state.toggle) {
          await this.#click(page, context, state.toggle, next => next.toggle);
          state = await this.#until(page, context, next => !!next.olderModels);
        }
        if (!state?.olderModels) return "model_unavailable";
        context.stage = "legacy_row";
        if (!state.submenuOpen) await this.#click(page, context, state.olderModels, next => next.olderModels);
        state = await this.#until(page, context, next => !!next.legacyRow);
        if (!state) return "model_unavailable";
        context.stage = "legacy_selection";
        await this.#click(page, context, state.legacyRow, next => next.legacyRow);
        state = await this.#until(page, context, next => next.open === false || next.legacySelected);
        if (state?.open === false) state = await this.#openPicker(page, context);
        if (!state?.legacySelected) return "model_unconfirmed";
      }
    } else if (model !== undefined && !row(state)?.selected) {
      context.stage = "model_row";
      if (!row(state)) return "model_unavailable";
      // A power picker keeps its rows behind a view toggle.
      if (!row(state).point && state.toggle) {
        await this.#click(page, context, state.toggle, next => next.toggle);
        state = await this.#until(page, context, next => !!row(next)?.point);
      }
      if (!row(state)?.point) return "model_unavailable";
      await this.#click(page, context, row(state).point, next => row(next)?.point);
      // Some menus close on a pick; reopen them to confirm the row and reach the effort.
      state = await this.#until(page, context, next => next.open === false || !!row(next)?.selected);
      if (state?.open === false) state = await this.#openPicker(page, context);
      if (!row(state)?.selected) return "model_unconfirmed";
    }
    if (effort !== undefined) {
      context.stage = "effort";
      state = await this.#until(page, context, next => !!next.effort);
      const level = state?.effort;
      if (!level || effort < level.min || effort > level.max || !level.available[effort - level.min]) return "model_unavailable";
      if (level.value !== effort) {
        const focused = await this.#read(page, context, "focus_effort");
        if (!focused.focused || focused.targetId !== level.targetId) return "model_unconfirmed";
      }
      // One key per step, each read back: the slider moves by position, never by a level name.
      while (state.effort.value !== effort) {
        const from = state.effort.value, to = from + (effort > from ? 1 : -1);
        await this.#key(page, context, to > from ? "ArrowRight" : "ArrowLeft", { targetId: state.effort.targetId, from });
        state = await this.#until(page, context, next => next.effort?.value !== from);
        if (state?.effort?.value !== to) return "model_unconfirmed";
      }
    }
    context.stage = "selection_check";
    // Both parts of the choice are confirmed together in one last read.
    state = await this.#read(page, context);
    if (legacy && !state.legacySelected) return "model_unconfirmed";
    // The compact picker announces "6 High" and displays "6" alongside that announcement.
    if (legacy && effort === 2 && !/^(?:(?:GPT-)?6 )?(?:High|높음|높게)$/i.test(state.effort?.label)) {
      context.stage = "legacy_high";
      return "model_unconfirmed";
    }
    const chosen = legacy ? { id: model } : state.rows?.find(item => item.selected);
    if (!state.open || (model !== undefined && chosen?.id !== model) || (effort !== undefined && state.effort?.value !== effort)) return "model_unconfirmed";
    // Q-37-6: Pro only for turns without tools.
    // shortcut: Pro is recognized by its visible label only for this refusal, so a renamed Pro passes it; use a structural mark once the page has one.
    if (tools && /\bpro\b/i.test((chosen?.label ?? "") + " " + (state.effort?.label ?? ""))) return "model_unavailable";
  }

  async #read(page, context, action = "read") {
    this.#assertActive(page);
    if (await page.url() !== context.expectedUrl) throw new Error("CHAT_PICKER_CHANGED");
    await this.#assertChatInput(page, context.marker, context.expectedUrl);
    this.#assertActive(page);
    return page.evaluate(pickerDom, { action, expectedUrl: context.expectedUrl });
  }

  // Reads the picker until the condition passes, or null after the readiness time.
  async #until(page, context, test) {
    const deadline = this.#clock.now() + this.#readyMs;
    do {
      const state = await this.#read(page, context);
      if (test(state)) return state;
      if (this.#clock.now() >= deadline) return null;
      await this.#clock.sleep(Math.min(200, Math.max(0, deadline - this.#clock.now())));
    } while (true);
  }

  async #openPicker(page, context) {
    // A fresh or hydrating page mounts the picker late; wait for it within the readiness time.
    const state = await this.#until(page, context, next => next.open === true || !!next.control);
    if (!state) return null;
    if (state.open) return state;
    // Some pickers open on the press, so only the release may find the menu open.
    await this.#click(page, context, state.control, (next, type) => (type === "mouseReleased" || !next.open) && next.control);
    return this.#until(page, context, next => next.open === true);
  }

  // Confirm that the same trigger's menu is closed before restoring composer focus.
  async #closePicker(page, context) {
    const state = await this.#read(page, context);
    if (state.open !== true) return state.open === false;
    const { menuId, controlId } = state;
    await this.#key(page, context, "Escape", { menuId, controlId });
    if (state.submenuOpen) {
      const next = await this.#until(page, context, item => !item.submenuOpen);
      if (next?.open && next.menuId === menuId) await this.#key(page, context, "Escape", { menuId, controlId });
    }
    return !!(await this.#until(page, context, next => next.open === false && next.controlId === controlId));
  }

  async #click(page, context, { targetId }, target) {
    const deadline = this.#clock.now() + this.#readyMs;
    const current = async type => {
      const next = target(await this.#read(page, context), type);
      if (!next || next.targetId !== targetId || await page.url() !== context.expectedUrl) throw new Error("CHAT_PICKER_CHANGED");
      this.#assertActive(page);
      return { x: next.x, y: next.y };
    };
    const mouse = (type, at) => page.cdp.sendCommand("Input.dispatchMouseEvent",
      type === "mouseMoved" ? { type, ...at } : { type, ...at, button: "left", clickCount: 1 });
    // The same element can still move while the page settles: its label changes width (2026-12-12).
    // A hover picks nothing, so it follows the element; the press needs a point that held across a hover.
    let at = await current("mouseMoved");
    while (true) {
      await mouse("mouseMoved", at);
      const held = await current("mousePressed");
      if (samePoint(held, at)) break;
      if (this.#clock.now() >= deadline) throw new Error("CHAT_PICKER_CHANGED");
      await this.#clock.sleep(Math.min(200, Math.max(0, deadline - this.#clock.now())));
      at = await current("mouseMoved");
    }
    await mouse("mousePressed", at);
    // A menu that opens on the press can redraw the trigger a fraction of a pixel away (2026-12-12).
    // The release goes to the same element, hit at its re-read point.
    await mouse("mouseReleased", await current("mouseReleased"));
  }

  // Arrow and Escape keys only; each dispatch stays bound to its picker and focused effort owner.
  async #key(page, context, key, target) {
    for (const type of ["keyDown", "keyUp"]) {
      const state = await this.#read(page, context);
      const matches = key === "Escape"
        ? !!target.controlId && state.controlId === target.controlId
          && (state.open === true ? state.menuId === target.menuId : state.open === false && type === "keyUp")
        : state.open && state.effort?.targetId === target.targetId && state.effort.focused &&
          (type === "keyUp" || state.effort.value === target.from);
      if (!matches || await page.url() !== context.expectedUrl) throw new Error("CHAT_PICKER_CHANGED");
      this.#assertActive(page);
      await page.cdp.sendCommand("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: keyCodes[key] });
    }
  }

  // Reads the selectable model rows and effort levels on the request's page. It clicks only to open and close the picker.
  models(requestId) {
    return this.#run(requestId, async record => {
      const page = await this.#pageFor(requestId);
      if (!page.cdp) return null;
      this.#assertActive(page);
      if (!page.cdp.isAttached()) await page.cdp.attach("1.3");
      if (!page.cdp.isAttached()) return null;
      const currentUrl = await page.url();
      this.#assertActive(page);
      if (!String(currentUrl).startsWith(origin + "/")) await page.load(origin + "/");
      this.#assertActive(page);
      const context = { expectedUrl: await page.url(), marker: record?.marker };
      try {
        const state = await this.#openPicker(page, context);
        if (!(await this.#closePicker(page, context)) || !state) return null;
        const effort = state.effort;
        return {
          models: state.rows.map(({ id, label, selected }) => ({ id, label, selected })),
          efforts: effort ? effort.available.map((available, index) => ({ value: effort.min + index, available, selected: effort.min + index === effort.value,
            ...(effort.min + index === effort.value && effort.label ? { label: effort.label } : {}) })) : [],
        };
      } catch (error) {
        if (error.message === "CHAT_PICKER_CHANGED" || error.chatObservation) return null;
        throw error;
      }
    });
  }

  async #settleUncertain(record, save) {
    if (record.delivery === "sending") {
      record.delivery = interruptedDelivery(record);
      if (record.delivery === "not_sent") record.submissionFinished = true;
      await save(record);
    }
    return record;
  }

  async #sample(page, record, allowRestore) {
    const url = await page.url();
    if (record.chatUrl && url !== record.chatUrl) {
      if (!allowRestore || !["", "about:blank"].includes(url)) return { phase: "unknown" };
      // Reopening after restart is itself a recovery attempt.
      return { phase: "load_failed" };
    }
    // Temporary chats can gain a conversation ID after sending. Observe the live page
    // with the original query intact, without using that address for a later reload.
    const temporaryConversation = record.mode === "temporary" && url.endsWith(temporaryQuery)
      && conversationUrl(url.slice(0, -temporaryQuery.length));
    if (url !== origin + "/" && url !== temporaryStartUrl && !conversationUrl(url) && !temporaryConversation) return { phase: "blocked" };
    const temporaryRail = temporaryConversation && record.delivery === "host_acknowledged" && record.sendAttempts === 1;
    return this.#dom(page, record, { action: "observe", expectedUrl: url, ...(temporaryRail && { temporaryRail }) });
  }

  // Complete only when a second look after the settle time shows the same finished answer.
  async #settle(page, record, first) {
    if (first.phase !== "complete" || !this.#settleMs) return first;
    await this.#clock.sleep(this.#settleMs);
    const second = await this.#sample(page, record, false).catch(() => ({ phase: "load_failed" }));
    // The first look already proved delivery and its URL; keep them for recovery, never its result.
    const next = { ...second, markerObserved: first.markerObserved || second.markerObserved,
      ...(Number.isSafeInteger(first.markerCount) && Number.isSafeInteger(second.markerCount)
        ? { markerCount: Math.max(first.markerCount, second.markerCount) } : {}),
      assistantProgress: first.assistantProgress || second.assistantProgress, chatUrl: second.chatUrl ?? first.chatUrl };
    if (next.phase !== "complete" || next.result === first.result) return next;
    const { result: _changed, ...changed } = next;
    return { ...changed, phase: "running" };
  }

  async #observe(page, record, save, recover) {
    // Duplicate evidence is durable: a later redraw hiding one turn cannot make it unique.
    if (record.markerCount > 1) return { phase: "failed", reason: "duplicate_marker" };
    const apply = observation => {
      record.phase = observation.phase;
      record.reason = observation.reason;
      this.#noteLimit(observation);
      record.evidence = observation.markerObserved || ["blocked", "limited"].includes(observation.phase) ? "dom" : "none";
      if (observation.markerObserved) {
        // Only a fresh DOM sample from this lease can prove post-restart observation.
        // Old records stay without send-attempt evidence rather than fabricating it.
        if (Number.isSafeInteger(observation.markerCount) && observation.markerCount > 0) {
          record.markerCount = Math.max(record.markerCount ?? 0, observation.markerCount);
          record.observationCount = (record.observationCount ?? 0) + 1;
          record.observedGeneration = this.#state.generation;
        }
        record.delivery = observation.assistantProgress || record.delivery === "progress_observed" ? "progress_observed" : "message_observed";
        if (record.mode !== "temporary" && conversationUrl(observation.chatUrl)) record.chatUrl = observation.chatUrl;
      }
      if (record.markerCount > 1) {
        record.phase = "failed";
        record.reason = "duplicate_marker";
        record.recovery = "none";
        delete record.result;
        delete record.approval;
        return;
      }
      if (observation.result) record.result = observation.result;
      record.approval = rememberApproval(record, observation.approval, this.#clock.now());
      if (observation.phase === "complete") record.recovery = "none";
    };
    let current = await this.#settle(page, record, await this.#sample(page, record, true).catch(() => ({ phase: "load_failed" })));
    if (recover && !(current.markerCount > 1)) current = await this.#stayInChat(page, record, save, current);
    apply(current);
    if (recover && !(record.markerCount > 1) && ["load_failed", "disconnected"].includes(current.phase)) {
      if (!record.chatUrl || record.resumes >= record.maxResumes) record.recovery = "exhausted";
      else {
        record.recovery = "in_progress";
        record.resumes++;
        await save(record);
        try {
          this.#assertActive(page);
          await page.load(record.chatUrl);
          current = await this.#settle(page, record, await this.#sample(page, record, false));
        } catch { current = { phase: "load_failed" }; }
        apply(current);
        record.recovery = !(record.markerCount > 1) && ["load_failed", "disconnected"].includes(current.phase)
          ? record.resumes >= record.maxResumes ? "exhausted" : "in_progress" : "none";
      }
    }
    await save(record);
    return current;
  }

  // "Stay in Chat" is clicked at most once per request, with trusted CDP mouse input and never
  // a key. It counts only when the card is gone and the page is still in Chat mode.
  async #stayInChat(page, record, save, current) {
    if (current.phase !== "blocked" || current.reason !== "chat_work_handoff" || !current.stay || !page.cdp || record.stayClicked) return current;
    const { stay: _previousTarget, ...blocked } = current;
    let journaled = false, pressAttempted = false;
    const reject = async () => {
      // Before a press is attempted, a failed revalidation proves no click began.
      // After dispatch starts, keep the journal even when its reply is lost.
      if (journaled && !pressAttempted) {
        delete record.stayClicked;
        journaled = false;
        await save(record);
      }
      return blocked;
    };
    try {
      const cdp = page.cdp;
      const observedUrl = await page.url();
      if (current.chatUrl && current.chatUrl !== observedUrl) return blocked;
      this.#assertActive(page);
      // An attachment failure must not consume the one permitted click.
      if (!cdp.isAttached()) await cdp.attach("1.3");
      if (!cdp.isAttached()) return blocked;
      const readTarget = async () => {
        this.#assertActive(page);
        if (await page.url() !== observedUrl) return null;
        const seen = await this.#dom(page, record, { action: "observe", expectedUrl: observedUrl });
        this.#assertActive(page);
        return seen;
      };
      const confirmed = await readTarget();
      if (!confirmed) return blocked;
      if (confirmed.phase !== "blocked" || confirmed.reason !== "chat_work_handoff" || !confirmed.stay) {
        return await this.#settle(page, record, confirmed);
      }
      const { stay, handoffId } = confirmed;
      if (!handoffId) return blocked;
      const sameTarget = seen => seen?.phase === "blocked" && seen.reason === "chat_work_handoff"
        && seen.handoffId === handoffId && seen.stay?.x === stay.x && seen.stay?.y === stay.y;
      // The durable write must precede the first mouse dispatch.
      record.stayClicked = true;
      journaled = true;
      await save(record);
      for (const type of ["mousePressed", "mouseReleased"]) {
        // Saving and CDP calls yield to the renderer. URL alone cannot detect a
        // redrawn/reused button, so bind every dispatch to its identity and point.
        if (!sameTarget(await readTarget())) return await reject();
        this.#assertActive(page);
        if (type === "mousePressed") pressAttempted = true;
        await cdp.sendCommand("Input.dispatchMouseEvent", { type, x: stay.x, y: stay.y, button: "left", clickCount: 1 });
      }
      await this.#clock.sleep(handoffMs);
      const url = await page.url();
      const mode = await this.#dom(page, record, { action: "chat_mode", expectedUrl: url });
      if (mode.ready === true) return await this.#settle(page, record, await this.#sample(page, record, false));
    } catch { return await reject(); }
    return blocked;
  }

  observe(requestId) {
    if (!this.#state?.active) return this.#readSnapshot(requestId).then(record =>
      record ? publicObservation(record) : null);
    return this.#run(requestId, async (record, save) => {
      if (!record) return null;
      await this.#settleUncertain(record, save);
      let live;
      if (record.delivery !== "not_sent" && !(record.markerCount > 1) && !["complete", "stopped"].includes(record.phase)) {
        let page;
        try { page = await this.#pageFor(requestId); }
        catch { record.phase = "load_failed"; record.evidence = "none"; await save(record); }
        if (page) live = await this.#observe(page, record, save, true);
      }
      // An admitted stop fences approvals even before the provider confirms
      // its effect. Do not offer a card resolveApproval cannot apply.
      return withApproval(publicObservation(record), record.boundStopAdmitted ? undefined : live);
    });
  }

  readResult(requestId) {
    return this.readResultEvidence(requestId).then(result => result?.text ?? null);
  }

  // The marker is the durable, unique identity of the user message which
  // produced the collected result. Consumers must not match only prompt text.
  readResultEvidence(requestId) {
    const result = record => record?.phase === "complete" && !(record.markerCount > 1) && typeof record.result === "string"
      ? { text: record.result, ...(record.marker ? { marker: record.marker } : {}) } : null;
    if (!this.#state?.active) return this.#readSnapshot(requestId).then(result);
    return this.#run(requestId, result);
  }

  async #cancelApproval(record, save) {
    if (!record.approvalCancelled) {
      record.approvalCancelled = true;
      await save(record);
    }
  }

  // Persist cancellation before a caller attempts (or cannot attempt) page Stop.
  // A failed Stop or a new host must never re-enable approvals for this request.
  cancelApproval(requestId) {
    return this.#run(requestId, async (record, save) => {
      if (!record) return false;
      if (record.stopBinding !== undefined) throw new Error("CHAT_BOUND_STOP_REQUIRED");
      await this.#cancelApproval(record, save);
      return true;
    });
  }

  // One click on Allow once or Deny of the card last observed. Never Always allow or settings.
  resolveApproval(requestId, { cardId, decision } = {}) {
    if (typeof cardId !== "string" || !cardId || cardId.length > 64 || !["allow_once", "deny"].includes(decision)) {
      throw new Error("CHAT_REQUEST_INVALID");
    }
    return this.#run(requestId, async (record, save) => {
      if (!record) return null;
      const refuse = reason => ({ clicked: false, reason, observation: publicObservation(record) });
      if (record.approvalCancelled) return refuse("approval_cancelled");
      if (record.markerCount > 1) return refuse("approval_ambiguous");
      if (record.boundStopAdmitted) return refuse("approval_changed");
      if (record.approval?.id !== cardId) return refuse("approval_changed");
      record.approval = rememberApproval(record, record.approval, this.#clock.now());
      // Persisted before the click: a card is clicked at most once, also across restarts.
      if (record.approval.clicked) return refuse("approval_repeated");
      const page = await this.#pageFor(requestId);
      const cdp = page.cdp;
      if (!cdp) return refuse("cdp_unavailable");
      // Bind every sample to the observed conversation, never to whichever URL is current later.
      const expectedUrl = record.chatUrl ?? await page.url();
      if (await page.url() !== expectedUrl) return refuse("approval_changed");
      const deadline = record.approval.seenAt + this.#approvalMs;
      if (this.#clock.now() >= deadline) return refuse("approval_timeout");
      this.#assertActive(page);
      try {
        if (!cdp.isAttached()) await cdp.attach("1.3");
        if (!cdp.isAttached()) return refuse("cdp_unavailable");
      } catch { return refuse("cdp_unavailable"); }
      const look = async () => {
        this.#assertActive(page);
        const url = await page.url();
        this.#assertActive(page);
        if (url !== expectedUrl) return { state: "changed" };
        const seen = await this.#dom(page, record, { action: "approve", expectedUrl, cardId, choice: decision === "deny" ? "deny" : "allow" });
        if (seen.reason === "duplicate_marker") await save(record);
        return seen;
      };
      let target;
      // A click while Stop is visible can fail with "Invalid conversation body" (codex-chatgpt-web).
      while ((target = await look()).state === "busy" && this.#clock.now() < deadline) {
        await this.#clock.sleep(Math.min(200, Math.max(0, deadline - this.#clock.now())));
      }
      if (this.#clock.now() >= deadline) return refuse("approval_timeout");
      if (target.state === "changed") return refuse("approval_changed");
      if (target.state !== "ready") return refuse("approval_ambiguous");
      record.approval.clicked = true;
      await save(record);
      let pressed;
      for (const type of ["mousePressed", "mouseReleased"]) {
        // Persistence and CDP calls yield to navigation and renderer changes. Re-read both times.
        target = await look();
        const expired = this.#clock.now() >= deadline;
        const moved = pressed && (target.x !== pressed.x || target.y !== pressed.y);
        if (expired || target.state !== "ready" || moved) {
          if (pressed) return { clicked: true, reason: "approval_unconfirmed", observation: publicObservation(record) };
          // No input was dispatched. The same card may be reconsidered within its original deadline.
          delete record.approval.clicked;
          await save(record);
          return refuse(expired ? "approval_timeout" : target.state === "changed" ? "approval_changed" : "approval_ambiguous");
        }
        this.#assertActive(page);
        if (type === "mousePressed") pressed = { x: target.x, y: target.y };
        await cdp.sendCommand("Input.dispatchMouseEvent", { type, x: target.x, y: target.y, button: "left", clickCount: 1 });
      }
      const until = this.#clock.now() + 5_000;
      let gone = false;
      while (!(gone = (await look()).state === "changed") && this.#clock.now() < until) await this.#clock.sleep(200);
      const live = await this.#observe(page, record, save, false);
      return { clicked: true, ...(gone ? {} : { reason: "approval_unconfirmed" }), observation: withApproval(publicObservation(record), live) };
    });
  }

  async #verifyBoundStop(scope, stage, deadline) {
    try {
      this.#assertActive();
      const verificationTimeout = AbortSignal.timeout(5_000);
      const limit = AbortSignal.any([deadline ?? this.#state.revocation.signal, verificationTimeout]);
      const signal = await withinStopPermit(limit, () => this.#boundStop.verify(scope, stage));
      this.#assertActive();
      return signal instanceof AbortSignal && !signal.aborted && !limit.aborted ? signal : null;
    } catch { return null; }
  }

  // A refusal before save changes nothing. After admission, the consume-once
  // record remains even if identity, expiry, target or the click receipt is lost.
  stopBound(value) {
    if (!this.#boundStop) return Promise.resolve({ state: "unsupported" });
    const requestId = value?.requestId;
    const scope = stopScope(value?.scope, requestId);
    if (!scope) return Promise.resolve({ state: "denied" });
    const expiresAtMs = value.expiresAtMs;
    const fresh = () => {
      if (!Number.isSafeInteger(expiresAtMs)) return false;
      const remaining = expiresAtMs - this.#clock.now();
      return remaining > 0 && remaining <= BOUND_STOP_TTL_MS;
    };
    if (!fresh()) return Promise.resolve({ state: "expired" });
    return this.#run(requestId, async (record, save) => {
      if (!fresh()) return { state: "expired" };
      if (!record || record.stopBinding !== scopeDigest(scope)) return { state: "denied" };
      const deadline = AbortSignal.timeout(expiresAtMs - this.#clock.now());
      const expired = () => deadline.aborted || !fresh();
      const lease = this.#state.revocation.signal;
      const window = AbortSignal.any([deadline, lease]);
      const initial = await this.#verifyBoundStop(scope, "admit", window);
      if (expired()) return { state: "expired" };
      if (!initial) return { state: "denied" };
      if (record.boundStopAdmitted) return { state: "replayed" };
      if (record.markerCount > 1) return { state: "stale" };
      if (record.approvalCancelled || !conversationUrl(record.chatUrl) ||
          !["host_acknowledged", "message_observed", "progress_observed"].includes(record.delivery) ||
          !(record.phase === "running" || (record.phase === "blocked" && record.reason === "approval"))) return { state: "stale" };

      const target = { expectedUrl: record.chatUrl, marker: record.marker, cardId: record.approval?.id };
      let collision = 0;
      const rememberCollision = (result, permit) => {
        if (!permit.aborted) collision = Math.max(collision, boundCollisionCount(result));
      };
      const persistCollision = async (current, state) => {
        // An authenticated renderer proved ambiguity. This is an integrity
        // update only, irrespective of whether the stop was admitted.
        quarantineMarkerCollision(current, collision);
        delete current.approval;
        await save(current, { check: () => !lease.aborted, current: () => !lease.aborted });
        return { state };
      };
      const inspect = async (page, permit) => {
        this.#assertActive(page);
        const result = await withinStopPermit(permit, () => page.evaluate(chatDom, { ...target, action: "boundStopProbe" }));
        this.#assertActive(page);
        rememberCollision(result, permit);
        return result?.state;
      };
      let page, before;
      try {
        // No fallback: this must be the existing page of the trusted active job.
        const preview = AbortSignal.any([window, initial]);
        page = await withinStopPermit(preview, () => this.#boundStop.activePage(scope));
        if (!page) return { state: "stale" };
        before = await inspect(page, preview);
      } catch { return { state: expired() ? "expired" : initial.aborted || lease.aborted ? "denied" : "stale" }; }
      if (collision) return persistCollision(record, "stale");
      if (before !== "running" && before !== "approval") return { state: "stale" };
      // Keep native approval cancellation nonblocking and job/card-specific. The
      // frontend supplies this synchronous hook outside its approval queue.
      if (before === "approval" ? !this.#boundStop.cancelPendingApproval :
          typeof page.evaluateBoundStop !== "function") return { state: "unsupported" };
      const admitted = await this.#verifyBoundStop(scope, "admit", window);
      if (expired()) return { state: "expired" };
      if (!admitted) return { state: "denied" };
      const admission = AbortSignal.any([initial, admitted, window]);
      const canPublish = () => expired() ? "expired" : admission.aborted ? "denied" : null;
      const refuse = canPublish();
      if (refuse) return { state: refuse };

      const reservation = { ...record, boundStopAdmitted: true };
      // A staged file is private and removed on refusal. Re-read the target
      // after the staging I/O and commit only with the same live authority.
      const published = await save(reservation, {
        async check() {
          if (canPublish()) return false;
          try { return await inspect(page, admission) === before; } catch { return false; }
        },
        current: () => !canPublish(),
      });
      if (!published) return collision ? persistCollision(record, "stale") : { state: canPublish() ?? "stale" };

      try {
        if (admission.aborted || expired()) return { state: "unconfirmed" };
        const effect = await this.#verifyBoundStop(scope, "effect", admission);
        if (!effect || admission.aborted || expired()) return { state: "unconfirmed" };
        // The frontend enforces this permit at execution time, not merely
        // while queuing a frame. DOM identity and the click share one evaluation.
        const signal = AbortSignal.any([admission, effect]);
        if (before === "approval" && await inspect(page, signal) !== "approval") {
          return collision ? persistCollision(reservation, "unconfirmed") : { state: "unconfirmed" };
        }
        if (signal.aborted || expired()) return { state: "unconfirmed" };
        this.#assertActive(page);
        if (signal.aborted || expired()) return { state: "unconfirmed" };
        const permit = Object.freeze({ signal, expiresAtMs });
        if (before === "approval") {
          const aborted = this.#boundStop.cancelPendingApproval(scope, target.cardId, permit);
          if (aborted !== true) return { state: "unconfirmed" };
          reservation.approvalCancelled = true;
          await save(reservation);
          return { state: "approval_cancelled" };
        }
        const result = await withinStopPermit(signal, () =>
          page.evaluateBoundStop(chatDom, { ...target, action: "boundStopClick", expiresAtMs }, permit));
        rememberCollision(result, signal);
        if (collision) return persistCollision(reservation, "unconfirmed");
        if (result?.clicked !== true || Object.keys(result).length !== 1) return { state: "unconfirmed" };
      } catch { return { state: "unconfirmed" }; }
      // The click is only a request. Without a seen end the job stays running, so `observe` can still find it.
      reservation.approvalCancelled = true;
      await save(reservation);
      const ended = await this.#turnEnded(page, reservation, admission, expired);
      collision = reservation.markerCount > 1 ? reservation.markerCount : 0;
      if (collision) return persistCollision(reservation, "unconfirmed");
      if (!ended) return { state: "unconfirmed" };
      reservation.phase = "stopped";
      reservation.recovery = "none";
      await save(reservation);
      return { state: "stopped" };
    }, true);
  }

  // Reads only. The end must hold for `settleMs`, because a redraw can hide the Stop control for a moment.
  async #turnEnded(page, record, permit, expired) {
    let since;
    while (!permit.aborted && !expired()) {
      const seen = await withinStopPermit(permit, () => this.#sample(page, record, false)).catch(() => null);
      if (seen?.markerCount > 1) return false;
      const now = this.#clock.now();
      if (!seen?.markerObserved || !["complete", "stopped", "failed", "unknown"].includes(seen.phase)) since = undefined;
      else if (since === undefined) since = now;
      else if (now - since >= this.#settleMs) return !permit.aborted && !expired();
      await this.#clock.sleep(200);
    }
    return false;
  }

  stop(requestId) {
    return this.#run(requestId, async (record, save) => {
      if (!record) return null;
      if (record.stopBinding !== undefined) throw new Error("CHAT_BOUND_STOP_REQUIRED");
      await this.#cancelApproval(record, save);
      await this.#settleUncertain(record, save);
      if (record.delivery === "not_sent") {
        record.phase = "stopped";
        await save(record);
      } else if (!(record.markerCount > 1) && !["complete", "stopped"].includes(record.phase)) {
        const page = await this.#pageFor(requestId);
        await this.#observe(page, record, save, false);
        if (record.phase === "running") {
          const url = await page.url();
          this.#assertActive(page);
          const result = await this.#dom(page, record, { action: "stop", expectedUrl: url });
          if (result.clicked) {
            record.phase = "stopped";
            record.recovery = "none";
          }
          await save(record);
        }
      }
      return publicObservation(record);
    });
  }
}
