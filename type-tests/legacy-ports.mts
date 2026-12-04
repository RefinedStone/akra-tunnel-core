import { createContinuationHost, observeCloudConversation, observeDiscoveryRateLimits, type LegacyPagePort } from "akra-tunnel-core/legacy";
import { ContinuationStore, startWatchSchema, checkContinuation } from "akra-tunnel-core/legacy/engine";
declare const page: LegacyPagePort;
const snapshot = observeCloudConversation(page, "https://chatgpt.com/c/00000000-0000-4000-8000-000000000001");
snapshot.dispose();
const cleanup: Promise<() => void> = observeDiscoveryRateLimits(page, retryAfter => { const value: string | undefined = retryAfter; void value; });
const host = createContinuationHost({
  home: "fixture",
  usedTunnelApp: (_conversation, appIds) => appIds.includes("asdk_app_fixture"),
  frontend: { newView: () => page, isShown: () => false, showView() {}, parkView() {}, closeView() {}, start() {}, stop() {} },
});
const store = new ContinuationStore("fixture");
const input = startWatchSchema.parse({});
void input;
void cleanup;
void host;
void store;
void checkContinuation;
