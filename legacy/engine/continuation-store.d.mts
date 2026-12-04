import { type Attempt, type BrowserObservationEvent, type Checkpoint, type Observation, type StartWatch, type Watch } from "./continuation-contracts.mjs";
export declare const FAILURE_SAMPLE_MS = 10000;
export declare const MAX_ACTIVE_WATCHES = 4;
export declare const OBSERVATION_MAX_AGE_MS = 25000;
export declare const DISCONNECT_STALE_MS = 60000;
export declare const RECONNECT_SETTLE_MS = 20000;
export declare const TUNNEL_ACTIVE_MS: number;
export declare const STALE_WATCH_MS: number;
export declare function browserObservationEvidence(watch: Watch, observation: NonNullable<Watch["observation"]>): BrowserObservationEvent | null;
/** One authenticated browser broker owns writes; clients never edit these records. */
export declare class ContinuationStore {
    readonly home: string;
    private readonly now;
    private watches;
    private queue;
    private lastAnyCallAt;
    private lastUntaggedCallAt;
    private lastCallAtByTag;
    constructor(home: string, now?: () => number);
    noteTunnelCall(chatTag?: unknown): void;
    private tunnelActive;
    /** Completes active watches that showed no actionable page state for STALE_WATCH_MS. */
    expireStale(): Promise<Watch[]>;
    load(): Promise<void>;
    private save;
    private change;
    private get;
    list(): Watch[];
    status(id: string): Watch;
    start(input: StartWatch): Promise<Watch>;
    startAutomatically(input: StartWatch): Promise<Watch>;
    private startWithRetention;
    control(id: string, action: "pause" | "resume" | "stop"): Promise<Watch>;
    checkpoint(id: string, input: Checkpoint): Promise<Watch>;
    unavailable(id: string): Promise<void>;
    observe(id: string, input: Observation): Promise<Watch>;
    private blockReason;
    claimReconnect(id: string): Promise<Watch>;
    claimPageRetry(id: string): Promise<Watch>;
    notSent(id: string, attemptId: string, reason: string): Promise<void>;
    claim(id: string, sender: "browser" | "widget", stoppedTurnRef?: string, stoppedResponseRef?: string): Promise<{
        watch: Watch;
        attempt: Attempt;
        prompt: string;
    }>;
    receipt(id: string, attemptId: string, status: "host_acknowledged" | "api_returned" | "send_uncertain"): Promise<Watch>;
}
