import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chatDom } from "./chat-dom.mjs";
import { pickerDom } from "./chat-picker.mjs";
import { leaseState, syncDirectory, writeSynced } from "./host-lease.mjs";
import { continuationDom } from "./legacy/continuation-dom.mjs";
import { selectPlugins } from "./legacy/continuation-input.mjs";

export { acquireHostLease } from "./host-lease.mjs";

const origin = "https://chatgpt.com";
const conversationUrl = value => typeof value === "string" && /^https:\/\/chatgpt\.com\/c\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
const digest = value => createHash("sha256").update(value).digest("hex");
const checkId = id => {
  if (typeof id !== "string" || !id.trim() || id.length > 256) throw new Error("CHAT_REQUEST_ID_INVALID");
};
const validConnector = value => value === undefined || (typeof value?.name === "string" && typeof value.appId === "string" &&
  /^[\p{L}\p{N}_. -]{1,100}$/u.test(value.name) && /^asdk_app_[a-zA-Z0-9_-]{1,180}$/.test(value.appId));
// A model is a picker row's model-switcher test id or its 1-based position; an effort is a slider position.
const validModel = value => value === undefined || (typeof value === "string" && /^(?:model-switcher-[\w.-]{1,100}|position:[1-9]\d?)$/.test(value));
const validEffort = value => value === undefined || (Number.isSafeInteger(value) && value >= 0 && value <= 10);
const keyCodes = { ArrowLeft: 37, ArrowRight: 39, Escape: 27 };
// Selection errors from the shared legacy picker. Other errors keep the existing failure handling.
const connectorReasons = { PLUGIN_SELECTION_UNAVAILABLE: "connector_not_found", PLUGIN_CONTEXT_MISSING: "connector_unconfirmed",
  DRAFT_CHANGED: "connector_unconfirmed", TARGET_NOT_READY: "connector_unconfirmed" };
const publicObservation = ({ requestId, delivery, phase, reason, evidence, recovery, resumes, chatUrl }) =>
  ({ requestId, delivery, phase, ...(reason ? { reason } : {}), evidence, recovery, resumes, ...(chatUrl ? { chatUrl } : {}) });
// Account cooldown after a rate limit: 5, 15, then 30 minutes until a response completes.
const cooldownSteps = [5 * 60_000, 15 * 60_000, 30 * 60_000];
const systemClock = { now: () => Date.now(), sleep: ms => delay(ms) };

export class ChatSessionService {
  #home;
  #state;
  #pageFor;
  #readyMs;
  #settleMs;
  #clock;
  // shortcut: cooldown lives in memory only, so a host restart forgets it; persist it beside chat-jobs-v1 if restarts hit limits.
  #limits = 0;
  #coolUntil = 0;

  constructor({ home, lease, pageFor, readinessMs = 10_000, settleMs = 2_000, clock = systemClock }) {
    this.#home = home;
    this.#state = leaseState(lease);
    this.#pageFor = pageFor;
    if (!Number.isFinite(readinessMs) || readinessMs < 0 || readinessMs > 60_000) throw new Error("CHAT_READINESS_INVALID");
    if (!Number.isFinite(settleMs) || settleMs < 0 || settleMs > 60_000) throw new Error("CHAT_SETTLE_INVALID");
    this.#readyMs = readinessMs;
    this.#settleMs = settleMs;
    this.#clock = clock;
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

  #run(id, operation) {
    checkId(id);
    const state = this.#state;
    if (!state?.active) return Promise.reject(new Error("CHAT_HOST_BUSY"));
    const result = state.queue.then(async () => {
      this.#assertActive();
      if (await realpath(this.#home) !== state.home) throw new Error("CHAT_HOST_HOME_MISMATCH");
      const directory = path.join(state.home, "chat-jobs-v1");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await syncDirectory(state.home);
      const file = path.join(directory, digest(id) + ".json");
      const record = await readFile(file, "utf8").then(JSON.parse, error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (record && record.requestId !== id) throw new Error("CHAT_RECORD_INVALID");
      const save = async (entry) => {
        const pending = path.join(directory, "." + randomUUID());
        try {
          await writeSynced(pending, JSON.stringify(entry));
          await rename(pending, file);
          await syncDirectory(directory);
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

  submit({ requestId, session, instruction, maxResumes, connector: input, model, effort }) {
    // Snapshot once: validation, fingerprint, selection and send use the same values.
    const connector = input && typeof input === "object" ? { name: input.name, appId: input.appId } : input;
    const choice = model !== undefined || effort !== undefined ? { model, effort } : null;
    const mode = session?.mode;
    const chatUrl = mode === "continue" ? session.chatUrl : undefined;
    if (!["new", "temporary", "continue"].includes(mode) || (mode === "continue" && !conversationUrl(chatUrl)) ||
        typeof instruction !== "string" || !instruction.trim() || instruction.length > 250_000 ||
        !Number.isSafeInteger(maxResumes) || maxResumes < 0 || !validConnector(connector) ||
        !validModel(model) || !validEffort(effort)) throw new Error("CHAT_REQUEST_INVALID");
    const startUrl = chatUrl ?? (origin + (mode === "temporary" ? "/?temporary-chat=true" : "/"));
    // Without a choice the fingerprint stays as before, so stored requests keep matching.
    const fingerprint = digest(JSON.stringify([mode, chatUrl, instruction, maxResumes, ...(connector ? [connector.appId, connector.name] : []),
      ...(choice ? ["model", model ?? null, effort ?? null] : [])]));
    return this.#run(requestId, async (existing, save) => {
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new Error("CHAT_REQUEST_CONFLICT");
        return publicObservation(await this.#settleUncertain(existing, save));
      }
      // Not persisted: the same request ID may be submitted again after the cooldown.
      if (this.status().cooldownMs) return publicObservation({ requestId, delivery: "not_sent", phase: "limited", reason: "cooldown",
        evidence: "none", recovery: "none", resumes: 0, chatUrl });
      const record = { requestId, fingerprint, mode, marker: "[akra-chat:" + randomUUID() + "]", delivery: "not_sent",
        phase: "unknown", evidence: "none", recovery: "none", resumes: 0, maxResumes, chatUrl };
      // Reserve the ID before any page operation. A later submit never injects
      // a second draft, even if this process died before dispatch.
      await save(record);
      const draft = record.marker + "\n\n" + instruction;
      let page;
      try {
        page = await this.#pageFor(requestId);
        this.#assertActive(page);
        // A full load costs dozens of backend requests; stay when already in the conversation.
        // New and temporary jobs always load, so earlier turns never block the bootstrap.
        if (mode !== "continue" || await page.url() !== startUrl) await page.load(startUrl);
        const deadline = this.#clock.now() + this.#readyMs;
        const focus = async () => {
          this.#assertActive(page);
          await page.focus();
          this.#assertActive(page);
          return page.evaluate(chatDom, { action: "focus", marker: record.marker, expectedUrl: startUrl, bootstrap: mode !== "continue" });
        };
        let ready;
        do {
          ready = await focus();
          if (ready.ready || ["blocked", "limited"].includes(ready.phase) || this.#clock.now() >= deadline) break;
          await this.#clock.sleep(Math.min(200, Math.max(0, deadline - this.#clock.now())));
        } while (true);
        if (!ready.ready) {
          record.phase = ready.phase ?? "unknown";
          if (ready.reason) record.reason = ready.reason;
          if (["blocked", "limited", "load_failed"].includes(record.phase)) record.evidence = "dom";
          this.#noteLimit(record);
        } else if (choice && (record.reason = await this.#selectModel(page, choice, startUrl, !!connector, focus))) {
          // Nothing is typed before the choice is confirmed, so nothing can be sent.
        } else if (connector && (record.reason = await this.#selectConnector(page, connector, startUrl))) {
          // The draft is never inserted, so nothing can be sent.
        } else {
          this.#assertActive(page);
          // After a chip the marker needs its own line to stay observable.
          await page.insertText(connector ? "\n" + draft : draft);
          // The durable write must precede the click, never the other way round.
          record.delivery = "sending";
          await save(record);
          this.#assertActive(page);
          const sent = await page.evaluate(chatDom, { action: "send", marker: record.marker, draft, expectedUrl: startUrl, bootstrap: mode !== "continue", chip: connector });
          record.delivery = sent.clicked === true ? "host_acknowledged" : sent.clicked === false ? "not_sent" : "send_uncertain";
          if (sent.clicked !== true && sent.phase) {
            record.phase = sent.phase;
            if (sent.reason) record.reason = sent.reason;
            this.#noteLimit(sent);
          }
        }
      } catch {
        if (record.delivery === "sending") record.delivery = "send_uncertain";
        else record.phase = "load_failed";
      }
      await save(record);
      return publicObservation(record);
    });
  }

  // Reuses the legacy mention picker on the idle composer. Returns a reason when the chip is not confirmed.
  async #selectConnector(page, connector, expectedUrl) {
    const { turnId } = await page.evaluate(continuationDom, { expectedUrl });
    // allowStopped accepts any idle last turn (or none), not only a failed one.
    const args = { expectedUrl, expectedTurnId: turnId, allowStopped: true, menuOnly: true };
    try {
      await selectPlugins({
        read: (action, extra) => page.evaluate(continuationDom, { ...args, action, ...extra }),
        insertText: text => page.insertText(text),
        assertActive: () => this.#assertActive(page),
      }, [connector]);
    } catch (error) {
      if (!Object.hasOwn(connectorReasons, error.message)) throw error;
      return connectorReasons[error.message];
    }
  }

  // Picks the model row and effort level with trusted input, confirms both in one read and closes the picker.
  // Returns a reason when the choice is not confirmed; then nothing is typed or sent.
  async #selectModel(page, choice, expectedUrl, tools, focus) {
    if (!page.cdp) return "model_unavailable";
    this.#assertActive(page);
    if (!page.cdp.isAttached()) page.cdp.attach("1.3");
    const reason = await this.#pick(page, choice, expectedUrl, tools);
    if (!(await this.#closePicker(page, expectedUrl))) return reason ?? "model_unconfirmed";
    if (reason) return reason;
    // The picker took the focus; the draft goes back into the empty composer.
    return (await focus()).ready ? undefined : "model_unconfirmed";
  }

  async #pick(page, { model, effort }, expectedUrl, tools) {
    let state = await this.#openPicker(page, expectedUrl);
    if (!state) return "model_unavailable";
    const row = next => next?.rows?.find(item => item.id === model);
    if (model !== undefined && !row(state)) return "model_unavailable";
    if (model !== undefined && !row(state).selected) {
      // A power picker keeps its rows behind a view toggle.
      if (!row(state).point && state.toggle) {
        await this.#click(page, state.toggle);
        state = await this.#until(page, expectedUrl, next => !!row(next)?.point);
      }
      if (!row(state)?.point) return "model_unavailable";
      await this.#click(page, row(state).point);
      // Some menus close on a pick; reopen them to confirm the row and reach the effort.
      state = await this.#until(page, expectedUrl, next => next.open === false || !!row(next)?.selected);
      if (state?.open === false) state = await this.#openPicker(page, expectedUrl);
      if (!row(state)?.selected) return "model_unconfirmed";
    }
    if (effort !== undefined) {
      state = await this.#until(page, expectedUrl, next => !!next.effort);
      const level = state?.effort;
      if (!level || effort < level.min || effort > level.max || !level.available[effort - level.min]) return "model_unavailable";
      if (level.value !== effort && !(await this.#read(page, expectedUrl, "focus_effort")).focused) return "model_unconfirmed";
      // One key per step, each read back: the slider moves by position, never by a level name.
      while (state.effort.value !== effort) {
        const from = state.effort.value, to = from + (effort > from ? 1 : -1);
        await this.#key(page, to > from ? "ArrowRight" : "ArrowLeft");
        state = await this.#until(page, expectedUrl, next => next.effort?.value !== from);
        if (state?.effort?.value !== to) return "model_unconfirmed";
      }
    }
    // Both parts of the choice are confirmed together in one last read.
    state = await this.#read(page, expectedUrl);
    const chosen = state.rows?.find(item => item.selected);
    if (!state.open || (model !== undefined && chosen?.id !== model) || (effort !== undefined && state.effort?.value !== effort)) return "model_unconfirmed";
    // Q-37-6: Pro only for turns without tools.
    // shortcut: Pro is recognized by its visible label only for this refusal, so a renamed Pro passes it; use a structural mark once the page has one.
    if (tools && /\bpro\b/i.test(`${chosen?.label ?? ""} ${state.effort?.label ?? ""}`)) return "model_unavailable";
  }

  async #read(page, expectedUrl, action = "read") {
    this.#assertActive(page);
    return page.evaluate(pickerDom, { action, expectedUrl });
  }

  // Reads the picker until `test` passes, or null after the readiness time.
  async #until(page, expectedUrl, test) {
    const deadline = this.#clock.now() + this.#readyMs;
    do {
      const state = await this.#read(page, expectedUrl);
      if (test(state)) return state;
      if (this.#clock.now() >= deadline) return null;
      await this.#clock.sleep(Math.min(200, Math.max(0, deadline - this.#clock.now())));
    } while (true);
  }

  async #openPicker(page, expectedUrl) {
    // A fresh or hydrating page mounts the picker late; wait for it within the readiness time.
    const state = await this.#until(page, expectedUrl, next => next.open === true || !!next.control);
    if (!state) return null;
    if (state.open) return state;
    await this.#click(page, state.control);
    return this.#until(page, expectedUrl, next => next.open === true);
  }

  // False when the picker stays open.
  async #closePicker(page, expectedUrl) {
    if (!(await this.#read(page, expectedUrl)).open) return true;
    await this.#key(page, "Escape");
    return !!(await this.#until(page, expectedUrl, next => next.open !== true));
  }

  async #click(page, { x, y }) {
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      this.#assertActive(page);
      await page.cdp.sendCommand("Input.dispatchMouseEvent", type === "mouseMoved" ? { type, x, y } : { type, x, y, button: "left", clickCount: 1 });
    }
  }

  // Arrow and Escape keys only; text never goes through CDP input.
  async #key(page, key) {
    for (const type of ["keyDown", "keyUp"]) {
      this.#assertActive(page);
      await page.cdp.sendCommand("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: keyCodes[key] });
    }
  }

  // Reads the selectable model rows and effort levels on the request's page. It clicks only to open and close the picker.
  models(requestId) {
    return this.#run(requestId, async () => {
      const page = await this.#pageFor(requestId);
      if (!page.cdp) return null;
      this.#assertActive(page);
      if (!page.cdp.isAttached()) page.cdp.attach("1.3");
      if (!String(await page.url()).startsWith(origin + "/")) await page.load(origin + "/");
      const expectedUrl = await page.url();
      const state = await this.#openPicker(page, expectedUrl);
      if (!(await this.#closePicker(page, expectedUrl)) || !state) return null;
      const effort = state.effort;
      return {
        models: state.rows.map(({ id, label, selected }) => ({ id, label, selected })),
        efforts: effort ? effort.available.map((available, index) => ({ value: effort.min + index, available, selected: effort.min + index === effort.value,
          ...(effort.min + index === effort.value && effort.label ? { label: effort.label } : {}) })) : [],
      };
    });
  }

  async #settleUncertain(record, save) {
    if (record.delivery === "sending") {
      record.delivery = "send_uncertain";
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
    if (url !== origin + "/" && url !== origin + "/?temporary-chat=true" && !conversationUrl(url)) return { phase: "blocked" };
    return page.evaluate(chatDom, { action: "observe", marker: record.marker, expectedUrl: url });
  }

  // Complete only when a second look after the settle time shows the same finished answer.
  async #settle(page, record, first) {
    if (first.phase !== "complete" || !this.#settleMs) return first;
    await this.#clock.sleep(this.#settleMs);
    const second = await this.#sample(page, record, false).catch(() => ({ phase: "load_failed" }));
    // The first look already proved delivery and its URL; keep them for recovery, never its result.
    const next = { ...second, markerObserved: first.markerObserved || second.markerObserved,
      assistantProgress: first.assistantProgress || second.assistantProgress, chatUrl: second.chatUrl ?? first.chatUrl };
    if (next.phase !== "complete" || next.result === first.result) return next;
    const { result: _changed, ...changed } = next;
    return { ...changed, phase: "running" };
  }

  async #observe(page, record, save, recover) {
    const apply = observation => {
      record.phase = observation.phase;
      record.reason = observation.reason;
      this.#noteLimit(observation);
      record.evidence = observation.markerObserved || ["blocked", "limited"].includes(observation.phase) ? "dom" : "none";
      if (observation.markerObserved) {
        record.delivery = observation.assistantProgress || record.delivery === "progress_observed" ? "progress_observed" : "message_observed";
        if (record.mode !== "temporary" && conversationUrl(observation.chatUrl)) record.chatUrl = observation.chatUrl;
      }
      if (observation.result) record.result = observation.result;
      if (observation.phase === "complete") record.recovery = "none";
    };
    let current = await this.#settle(page, record, await this.#sample(page, record, true).catch(() => ({ phase: "load_failed" })));
    apply(current);
    if (recover && ["load_failed", "disconnected"].includes(current.phase)) {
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
        record.recovery = ["load_failed", "disconnected"].includes(current.phase)
          ? record.resumes >= record.maxResumes ? "exhausted" : "in_progress" : "none";
      }
    }
    await save(record);
  }

  observe(requestId) {
    return this.#run(requestId, async (record, save) => {
      if (!record) return null;
      await this.#settleUncertain(record, save);
      if (record.delivery !== "not_sent" && !["complete", "stopped"].includes(record.phase)) {
        let page;
        try { page = await this.#pageFor(requestId); }
        catch { record.phase = "load_failed"; record.evidence = "none"; await save(record); }
        if (page) await this.#observe(page, record, save, true);
      }
      return publicObservation(record);
    });
  }

  readResult(requestId) {
    return this.#run(requestId, record => record?.phase === "complete" ? record.result ?? null : null);
  }

  stop(requestId) {
    return this.#run(requestId, async (record, save) => {
      if (!record) return null;
      await this.#settleUncertain(record, save);
      if (record.delivery === "not_sent") {
        record.phase = "stopped";
        await save(record);
      } else if (!["complete", "stopped"].includes(record.phase)) {
        const page = await this.#pageFor(requestId);
        await this.#observe(page, record, save, false);
        if (record.phase === "running") {
          const url = await page.url();
          this.#assertActive(page);
          const result = await page.evaluate(chatDom, { action: "stop", marker: record.marker, expectedUrl: url });
          if (result.clicked) {
            record.phase = "stopped";
            record.recovery = "none";
            await save(record);
          }
        }
      }
      return publicObservation(record);
    });
  }
}
