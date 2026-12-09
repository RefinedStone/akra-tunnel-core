import * as z from "zod/v4";
export declare const CONTINUATION_PROTOCOL = "AKRA_CONTINUATION_V1";
export declare const CONTINUATION_RESOURCE = "ui://akra-tunnel/continuation-v1.html";
export declare const watchIdSchema: z.ZodString;
export declare const continuationPluginSchema: z.ZodObject<{
    name: z.ZodString;
    appId: z.ZodString;
}, z.core.$strip>;
export type ContinuationPlugin = z.infer<typeof continuationPluginSchema>;
export declare const chatUrlSchema: z.ZodString;
export declare function isAkraManagedObservation(observation: { reason: string; latestUserText?: string | undefined }): boolean;
export declare const startWatchSchema: z.ZodObject<{
    chatUrl: z.ZodString;
    task: z.ZodString;
    mode: z.ZodDefault<z.ZodEnum<{
        observe: "observe";
        browser_auto: "browser_auto";
    }>>;
    includeCurrentFailure: z.ZodDefault<z.ZodBoolean>;
    expectedAccount: z.ZodOptional<z.ZodString>;
    maxResumes: z.ZodDefault<z.ZodNumber>;
    locale: z.ZodDefault<z.ZodEnum<{
        ko: "ko";
        en: "en";
    }>>;
    requiredPlugins: z.ZodDefault<z.ZodArray<z.ZodObject<{
        name: z.ZodString;
        appId: z.ZodString;
    }, z.core.$strip>>>;
}, z.core.$strip>;
export type StartWatch = z.infer<typeof startWatchSchema>;
export declare const observationPhaseSchema: z.ZodEnum<{
    unknown: "unknown";
    failed: "failed";
    disconnected: "disconnected";
    load_failed: "load_failed";
    running: "running";
    complete: "complete";
    stopped: "stopped";
    blocked: "blocked";
}>;
export declare const turnRefSchema: z.ZodString;
export declare const browserObservationEventSchema: z.ZodObject<{
    phase: z.ZodUnion<readonly [z.ZodEnum<{
        unknown: "unknown";
        failed: "failed";
        disconnected: "disconnected";
        load_failed: "load_failed";
        running: "running";
        complete: "complete";
        stopped: "stopped";
        blocked: "blocked";
    }>, z.ZodLiteral<"unavailable">]>;
    turnRef: z.ZodOptional<z.ZodString>;
    observedAt: z.ZodNumber;
    lastObservedAt: z.ZodOptional<z.ZodNumber>;
}, z.core.$strip>;
export type BrowserObservationEvent = z.infer<typeof browserObservationEventSchema>;
declare const storedCloudOutcomeSchema: z.ZodObject<{
    observedAt: z.ZodNumber;
    lastObservedAt: z.ZodOptional<z.ZodNumber>;
    turnRef: z.ZodString;
    responseRef: z.ZodOptional<z.ZodString>;
    phase: z.ZodEnum<{
        failed: "failed";
        running: "running";
        complete: "complete";
        stopped: "stopped";
    }>;
}, z.core.$strip>;
export declare function cloudResponseRef(watchId: string, responseId: string): string;
export declare const observationSchema: z.ZodObject<{
    chatUrl: z.ZodString;
    turnId: z.ZodNullable<z.ZodString>;
    phase: z.ZodEnum<{
        unknown: "unknown";
        failed: "failed";
        disconnected: "disconnected";
        load_failed: "load_failed";
        running: "running";
        complete: "complete";
        stopped: "stopped";
        blocked: "blocked";
    }>;
    composerEmpty: z.ZodBoolean;
    attachments: z.ZodBoolean;
    account: z.ZodNullable<z.ZodString>;
    reason: z.ZodString;
    latestUserText: z.ZodOptional<z.ZodString>;
    assistantProgress: z.ZodOptional<z.ZodBoolean>;
    runningControl: z.ZodOptional<z.ZodBoolean>;
    progressKey: z.ZodOptional<z.ZodString>;
    plugins: z.ZodOptional<z.ZodArray<z.ZodObject<{
        name: z.ZodString;
        appId: z.ZodString;
    }, z.core.$strip>>>;
    cloudSnapshot: z.ZodOptional<z.ZodObject<{
        turnId: z.ZodString;
        responseId: z.ZodString;
        phase: z.ZodEnum<{
            failed: "failed";
            running: "running";
            complete: "complete";
            stopped: "stopped";
        }>;
        observedAt: z.ZodNumber;
    }, z.core.$strip>>;
    chatTags: z.ZodOptional<z.ZodArray<z.ZodString>>;
    tunnelUsed: z.ZodOptional<z.ZodBoolean>;
}, z.core.$strip>;
declare const storedObservationSchema: z.ZodObject<{
    chatUrl: z.ZodString;
    phase: z.ZodEnum<{
        unknown: "unknown";
        failed: "failed";
        disconnected: "disconnected";
        load_failed: "load_failed";
        running: "running";
        complete: "complete";
        stopped: "stopped";
        blocked: "blocked";
    }>;
    turnId: z.ZodNullable<z.ZodString>;
    composerEmpty: z.ZodBoolean;
    attachments: z.ZodBoolean;
    account: z.ZodNullable<z.ZodString>;
    reason: z.ZodString;
    latestUserText: z.ZodOptional<z.ZodString>;
    assistantProgress: z.ZodOptional<z.ZodBoolean>;
    runningControl: z.ZodOptional<z.ZodBoolean>;
    progressKey: z.ZodOptional<z.ZodString>;
    plugins: z.ZodOptional<z.ZodArray<z.ZodObject<{
        name: z.ZodString;
        appId: z.ZodString;
    }, z.core.$strip>>>;
    chatTags: z.ZodOptional<z.ZodArray<z.ZodString>>;
    tunnelUsed: z.ZodOptional<z.ZodBoolean>;
    observedAt: z.ZodNumber;
    outcomeEvidence: z.ZodOptional<z.ZodLiteral<"cloud_snapshot">>;
}, z.core.$strip>;
export declare const checkpointSchema: z.ZodObject<{
    stage: z.ZodEnum<{
        complete: "complete";
        active: "active";
        waiting_process: "waiting_process";
        waiting_user: "waiting_user";
    }>;
    summary: z.ZodString;
    nextAction: z.ZodDefault<z.ZodString>;
}, z.core.$strip>;
export type Checkpoint = z.infer<typeof checkpointSchema>;
export type Observation = z.infer<typeof observationSchema>;
export interface Attempt {
    id: string;
    turnId: string;
    marker: string;
    status: "sending" | "host_acknowledged" | "api_returned" | "message_observed" | "progress_observed" | "send_uncertain" | "superseded" | "not_sent";
    startedAt: number;
    updatedAt: number;
}
export interface Watch extends StartWatch {
    id: string;
    enabled: boolean;
    stopped: boolean;
    createdAt: number;
    checkpoint: Checkpoint;
    baselineSet: boolean;
    baselineTurnId: string | null;
    observation: z.infer<typeof storedObservationSchema> | null;
    observationHistory?: BrowserObservationEvent[] | undefined;
    lastActionableAt?: number | undefined;
    chatTags?: string[] | undefined;
    cloudHistory?: z.infer<typeof storedCloudOutcomeSchema>[] | undefined;
    failure: {
        turnId: string;
        since: number;
        samples: number;
        sampledAt: number;
    } | null;
    attempts: Attempt[];
    plugins: ContinuationPlugin[];
    recovery: {
        turnId: string;
        progressKey: string;
        since: number;
        sampledAt: number;
        reloads: number;
        reloadedAt: number | null;
    } | null;
    pageRecovery: {
        samples: number;
        sampledAt: number;
        retries: number;
        retriedAt: number | null;
    } | null;
    reason: string;
}
export declare const watchRecordSchema: z.ZodObject<{
    chatUrl: z.ZodString;
    task: z.ZodString;
    mode: z.ZodDefault<z.ZodEnum<{
        observe: "observe";
        browser_auto: "browser_auto";
    }>>;
    includeCurrentFailure: z.ZodDefault<z.ZodBoolean>;
    expectedAccount: z.ZodOptional<z.ZodString>;
    maxResumes: z.ZodDefault<z.ZodNumber>;
    locale: z.ZodDefault<z.ZodEnum<{
        ko: "ko";
        en: "en";
    }>>;
    requiredPlugins: z.ZodDefault<z.ZodArray<z.ZodObject<{
        name: z.ZodString;
        appId: z.ZodString;
    }, z.core.$strip>>>;
    id: z.ZodString;
    enabled: z.ZodBoolean;
    stopped: z.ZodBoolean;
    createdAt: z.ZodNumber;
    checkpoint: z.ZodObject<{
        stage: z.ZodEnum<{
            complete: "complete";
            active: "active";
            waiting_process: "waiting_process";
            waiting_user: "waiting_user";
        }>;
        summary: z.ZodString;
        nextAction: z.ZodDefault<z.ZodString>;
    }, z.core.$strip>;
    baselineSet: z.ZodBoolean;
    baselineTurnId: z.ZodNullable<z.ZodString>;
    observation: z.ZodNullable<z.ZodObject<{
        chatUrl: z.ZodString;
        phase: z.ZodEnum<{
            unknown: "unknown";
            failed: "failed";
            disconnected: "disconnected";
            load_failed: "load_failed";
            running: "running";
            complete: "complete";
            stopped: "stopped";
            blocked: "blocked";
        }>;
        turnId: z.ZodNullable<z.ZodString>;
        composerEmpty: z.ZodBoolean;
        attachments: z.ZodBoolean;
        account: z.ZodNullable<z.ZodString>;
        reason: z.ZodString;
        latestUserText: z.ZodOptional<z.ZodString>;
        assistantProgress: z.ZodOptional<z.ZodBoolean>;
        runningControl: z.ZodOptional<z.ZodBoolean>;
        progressKey: z.ZodOptional<z.ZodString>;
        plugins: z.ZodOptional<z.ZodArray<z.ZodObject<{
            name: z.ZodString;
            appId: z.ZodString;
        }, z.core.$strip>>>;
        chatTags: z.ZodOptional<z.ZodArray<z.ZodString>>;
        tunnelUsed: z.ZodOptional<z.ZodBoolean>;
        observedAt: z.ZodNumber;
        outcomeEvidence: z.ZodOptional<z.ZodLiteral<"cloud_snapshot">>;
    }, z.core.$strip>>;
    observationHistory: z.ZodOptional<z.ZodArray<z.ZodObject<{
        phase: z.ZodUnion<readonly [z.ZodEnum<{
            unknown: "unknown";
            failed: "failed";
            disconnected: "disconnected";
            load_failed: "load_failed";
            running: "running";
            complete: "complete";
            stopped: "stopped";
            blocked: "blocked";
        }>, z.ZodLiteral<"unavailable">]>;
        turnRef: z.ZodOptional<z.ZodString>;
        observedAt: z.ZodNumber;
        lastObservedAt: z.ZodOptional<z.ZodNumber>;
    }, z.core.$strip>>>;
    lastActionableAt: z.ZodOptional<z.ZodNumber>;
    chatTags: z.ZodOptional<z.ZodArray<z.ZodString>>;
    cloudHistory: z.ZodOptional<z.ZodArray<z.ZodObject<{
        observedAt: z.ZodNumber;
        lastObservedAt: z.ZodOptional<z.ZodNumber>;
        turnRef: z.ZodString;
        responseRef: z.ZodOptional<z.ZodString>;
        phase: z.ZodEnum<{
            failed: "failed";
            running: "running";
            complete: "complete";
            stopped: "stopped";
        }>;
    }, z.core.$strip>>>;
    failure: z.ZodNullable<z.ZodObject<{
        turnId: z.ZodString;
        since: z.ZodNumber;
        samples: z.ZodNumber;
        sampledAt: z.ZodNumber;
    }, z.core.$strip>>;
    attempts: z.ZodArray<z.ZodObject<{
        id: z.ZodString;
        turnId: z.ZodString;
        marker: z.ZodString;
        status: z.ZodEnum<{
            sending: "sending";
            host_acknowledged: "host_acknowledged";
            api_returned: "api_returned";
            message_observed: "message_observed";
            progress_observed: "progress_observed";
            send_uncertain: "send_uncertain";
            superseded: "superseded";
            not_sent: "not_sent";
        }>;
        startedAt: z.ZodNumber;
        updatedAt: z.ZodNumber;
    }, z.core.$strip>>;
    plugins: z.ZodDefault<z.ZodArray<z.ZodObject<{
        name: z.ZodString;
        appId: z.ZodString;
    }, z.core.$strip>>>;
    recovery: z.ZodDefault<z.ZodNullable<z.ZodObject<{
        turnId: z.ZodString;
        progressKey: z.ZodString;
        since: z.ZodNumber;
        sampledAt: z.ZodNumber;
        reloads: z.ZodNumber;
        reloadedAt: z.ZodNullable<z.ZodNumber>;
    }, z.core.$strip>>>;
    pageRecovery: z.ZodDefault<z.ZodNullable<z.ZodObject<{
        samples: z.ZodNumber;
        sampledAt: z.ZodNumber;
        retries: z.ZodNumber;
        retriedAt: z.ZodNullable<z.ZodNumber>;
    }, z.core.$strip>>>;
    reason: z.ZodString;
}, z.core.$strip>;
export declare function continuationHome(home?: string): string;
export declare function continuationPipe(home: string): string;
export declare function continuationError(code: string): never;
export {};
