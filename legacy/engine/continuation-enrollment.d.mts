import * as z from "zod/v4";
import { type Observation, type Watch } from "./continuation-contracts.mjs";
import { type ContinuationStore } from "./continuation-store.mjs";
interface PushFrame {
    type: string | null;
    conversationIds: string[];
    shape?: string;
}
export declare const enrollmentPolicySchema: z.ZodObject<{
    enabled: z.ZodBoolean;
    plugins: z.ZodArray<z.ZodObject<{
        name: z.ZodString;
        appId: z.ZodString;
    }, z.core.$strip>>;
    mode: z.ZodDefault<z.ZodEnum<{
        observe: "observe";
        browser_auto: "browser_auto";
    }>>;
    maxResumes: z.ZodDefault<z.ZodNumber>;
    locale: z.ZodDefault<z.ZodEnum<{
        ko: "ko";
        en: "en";
    }>>;
    recentLimit: z.ZodDefault<z.ZodNumber>;
}, z.core.$strip>;
export type EnrollmentPolicy = z.infer<typeof enrollmentPolicySchema>;
export declare const DISCOVERY_TIMING: {
    navigationMs: number;
    sidebarMs: number;
    revisitMs: number;
    rateLimitMs: number;
    hintRevisitMs: number;
};
export declare const DISCOVERY_HOME = "https://chatgpt.com/";
/** Only the browser broker writes this bounded, private enrollment ledger. */
export declare class ContinuationEnrollment {
    readonly home: string;
    private readonly now;
    private readonly timing;
    private state;
    private queue;
    private discovery;
    private hints;
    private push;
    constructor(home: string, now?: () => number, timing?: {
        navigationMs: number;
        sidebarMs: number;
        revisitMs: number;
        rateLimitMs: number;
        hintRevisitMs: number;
    });
    load(): Promise<void>;
    status(): {
        policy: {
            enabled: boolean;
            plugins: {
                name: string;
                appId: string;
            }[];
            mode: "observe" | "browser_auto";
            maxResumes: number;
            locale: "ko" | "en";
            recentLimit: number;
        } | null;
        decisions: {
            chatUrl: string;
            turnId: string | null;
            reason: "stopped" | "paused" | "registered" | "already_registered" | "completed" | "no_tunnel_mention" | "continuation_turn" | "akra_managed_chat" | "page_not_ready" | "watch_capacity";
            checkedAt: number;
            watchId?: string | undefined;
        }[];
        discovery: {
            reason: string;
            nextNavigationAt: number;
            rateLimitedUntil: number;
            push: {
                hints: number;
                sockets: number;
                frames: number;
                conversationFrames: number;
                lastFrameAt: number;
                lastConversationAt: number;
                types: string[];
                shapes: string[];
            };
            tagBindings: number;
            tagDiagnostics: {
                responses: Record<string, number>;
                bodies: Record<string, number>;
                paths: string[];
                byChat: Array<{
                    chatUrl: string;
                    outcome: string;
                    bytes?: number;
                    at: number;
                }>;
            };
            checkedAt: number;
            candidates: number;
        };
    };
    private addHint;
    /** Records that a conversation's tool results carry these tags. */
    bindTags(chatUrl: string, tags: string[]): Promise<void>;
    /** A tagged tool call names its chat exactly once the tag is bound: discovery opens that chat first. */
    noteTaggedCall(tag: unknown): boolean;
    private tagDiagnostics;
    noteTagDiagnostic(event: {
        kind?: unknown;
        outcome?: unknown;
        path?: unknown;
        chatUrl?: unknown;
        bytes?: unknown;
    }): void;
    notePushSocket(): void;
    /** Records one received push frame. Returns true when it named a chat that discovery should open next. */
    notePushFrame(frame: PushFrame): boolean;
    canDiscover(): boolean;
    noteDiscovery(reason: "disabled" | "awaiting_discovery" | "scanning" | "recent_chats_observed" | "no_recent_chats" | "login_required" | "browser_unavailable" | "watch_capacity" | "waiting_to_revisit", candidates?: number): void;
    reserveDiscoveryPage(urls: string[], watches: Watch[]): Promise<string | null>;
    rateLimited(retryAfter?: string): Promise<void>;
    private change;
    configure(input: EnrollmentPolicy): Promise<{
        policy: {
            enabled: boolean;
            plugins: {
                name: string;
                appId: string;
            }[];
            mode: "observe" | "browser_auto";
            maxResumes: number;
            locale: "ko" | "en";
            recentLimit: number;
        } | null;
        decisions: {
            chatUrl: string;
            turnId: string | null;
            reason: "stopped" | "paused" | "registered" | "already_registered" | "completed" | "no_tunnel_mention" | "continuation_turn" | "akra_managed_chat" | "page_not_ready" | "watch_capacity";
            checkedAt: number;
            watchId?: string | undefined;
        }[];
        discovery: {
            reason: string;
            nextNavigationAt: number;
            rateLimitedUntil: number;
            push: {
                hints: number;
                sockets: number;
                frames: number;
                conversationFrames: number;
                lastFrameAt: number;
                lastConversationAt: number;
                types: string[];
                shapes: string[];
            };
            tagBindings: number;
            tagDiagnostics: {
                responses: Record<string, number>;
                bodies: Record<string, number>;
                paths: string[];
                byChat: Array<{
                    chatUrl: string;
                    outcome: string;
                    bytes?: number;
                    at: number;
                }>;
            };
            checkedAt: number;
            candidates: number;
        };
    }>;
    unavailable(chatUrl: string): Promise<void>;
    consider(store: ContinuationStore, value: Observation): Promise<{
        chatUrl: string;
        turnId: string | null;
        reason: "stopped" | "paused" | "registered" | "already_registered" | "completed" | "no_tunnel_mention" | "continuation_turn" | "akra_managed_chat" | "page_not_ready" | "watch_capacity";
        checkedAt: number;
        watchId?: string | undefined;
    } | null>;
}
export {};
