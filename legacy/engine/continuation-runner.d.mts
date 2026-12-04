import { ContinuationStore } from "./continuation-store.mjs";
import { type Observation, type Watch } from "./continuation-contracts.mjs";
export interface ContinuationBrowser {
    observe(watch: Watch): Promise<Observation>;
    send(watch: Watch, turnId: string, prompt: string, stoppedResponseId?: string): Promise<void>;
    observeStopped?(watch: Watch): Promise<Observation>;
    reconnect?(watch: Watch): Promise<void>;
    retryLoad?(watch: Watch): Promise<void>;
}
/** The browser broker calls this independently of model/tool activity. */
export declare function checkContinuation(store: ContinuationStore, browser: ContinuationBrowser, id: string): Promise<Watch>;
export declare function continueStoppedTurn(store: ContinuationStore, browser: ContinuationBrowser, id: string, turnRef: string, responseRef: string): Promise<Watch>;
