import { cloudResponseRef } from "./continuation-contracts.mjs";
/** The browser broker calls this independently of model/tool activity. */
export async function checkContinuation(store, browser, id) {
    const initial = store.status(id);
    if (!initial.enabled)
        return initial;
    let updated;
    try {
        updated = await store.observe(id, await browser.observe(initial));
    }
    catch {
        await store.unavailable(id);
        return store.status(id);
    }
    if (updated.reason === "page_retry_ready" && updated.mode === "browser_auto" && browser.retryLoad) {
        try {
            updated = await store.observe(id, await browser.observe(updated));
            if (updated.reason === "page_retry_ready")
                await browser.retryLoad(await store.claimPageRetry(id));
        }
        catch {
            await store.unavailable(id);
        }
        return store.status(id);
    }
    if (updated.reason === "reconnect_ready" && updated.mode === "browser_auto" && browser.reconnect) {
        // Re-read before reloading so a draft, new message or active checkpoint wins.
        try {
            updated = await store.observe(id, await browser.observe(updated));
            if (updated.reason === "reconnect_ready")
                await browser.reconnect(await store.claimReconnect(id));
        }
        catch {
            await store.unavailable(id);
        }
        return store.status(id);
    }
    if (updated.reason !== "resume_ready" || updated.mode !== "browser_auto")
        return updated;
    // Observe once more before reserving; an intervening user message or draft wins.
    try {
        updated = await store.observe(id, await browser.observe(updated));
    }
    catch {
        await store.unavailable(id);
        return store.status(id);
    }
    if (updated.reason !== "resume_ready")
        return updated;
    let claim;
    try {
        claim = await store.claim(id, "browser");
    }
    catch {
        return store.status(id);
    }
    return await deliverClaim(store, browser, claim);
}
export async function continueStoppedTurn(store, browser, id, turnRef, responseRef) {
    const watch = store.status(id);
    if (!watch.enabled)
        throw new Error("WATCH_PAUSED");
    const saved = watch.cloudHistory?.at(-1);
    if (saved?.phase !== "stopped" || saved.turnRef !== turnRef || saved.responseRef !== responseRef)
        throw new Error("CLOUD_STOP_NOT_CONFIRMED");
    const observation = await (browser.observeStopped?.(watch) ?? browser.observe(watch));
    await store.observe(id, observation);
    const snapshot = observation.cloudSnapshot;
    if (snapshot?.phase !== "stopped" || cloudResponseRef(id, snapshot.responseId) !== responseRef)
        throw new Error("CLOUD_STOP_NOT_CONFIRMED");
    const claim = await store.claim(id, "browser", turnRef, responseRef);
    return await deliverClaim(store, browser, claim, snapshot.responseId);
}
async function deliverClaim(store, browser, claim, stoppedResponseId) {
    const id = claim.watch.id;
    try {
        if (stoppedResponseId)
            await browser.send(claim.watch, claim.attempt.turnId, claim.prompt, stoppedResponseId);
        else
            await browser.send(claim.watch, claim.attempt.turnId, claim.prompt);
        // A successful click is not proof that ChatGPT received the request.
        const updated = await store.observe(id, await browser.observe(claim.watch));
        if (!["message_observed", "progress_observed"].includes(updated.attempts.at(-1)?.status || ""))
            await store.receipt(id, claim.attempt.id, "send_uncertain");
    }
    catch (error) {
        const e = error;
        if (e.beforeSend)
            await store.notSent(id, claim.attempt.id, e.message || "SEND_PREPARATION_FAILED");
        else
            await store.receipt(id, claim.attempt.id, "send_uncertain");
    }
    return store.status(id);
}
