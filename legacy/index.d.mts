import type { CdpPort, PagePort } from "../chat.js";
import type { Observation } from "./engine/index.mjs";

export interface LegacyCdpPort extends CdpPort {
  detach(): void;
  once(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
}

/** Event-aware observation page. The text-only PagePort remains unchanged. */
export interface LegacyPagePort extends PagePort {
  cdp: LegacyCdpPort;
  url(): string;
  isDestroyed(): boolean;
  isLoading(): boolean;
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
}

export interface LegacyFrontendPort {
  newView(): LegacyPagePort;
  showView(page: LegacyPagePort): void;
  parkView(page: LegacyPagePort): void;
  closeView(page: LegacyPagePort): void;
  isShown(page: LegacyPagePort | undefined): boolean;
  start(): void;
  stop(): void;
}

export interface CloudTurnSnapshot {
  turnId: string;
  responseId: string;
  phase: "complete" | "stopped" | "failed" | "running";
  observedAt: number;
}
export interface CloudSnapshotReader {
  (): CloudTurnSnapshot | undefined;
  /** Unsubscribe without disconnecting a CDP session owned by the frontend. */
  dispose(): void;
}
export function observeCloudConversation(page: LegacyPagePort, chatUrl: string, now?: () => number): CloudSnapshotReader;
export function sameCloudTurn(turnId: string, snapshot?: CloudTurnSnapshot): boolean;
export function observeDiscoveryRateLimits(
  page: LegacyPagePort,
  onRateLimit: (retryAfter?: string) => void,
  onPush?: { socket(): void; frame(frame: unknown): void },
  onConversation?: (chatUrl: string, data: unknown) => unknown,
  onDiagnostic?: (event: Record<string, unknown>) => void,
): Promise<() => void>;

export interface ContinuationInputPort {
  focus?(): void | Promise<void>;
  wait?(ms: number): Promise<void>;
  insertText(text: string): void | Promise<void>;
  assertActive(): void;
  read(action: string, extra?: Record<string, unknown>): Promise<any>;
}
export interface ContinuationPlugin { name: string; appId: string }
export function sendContinuationInput(
  port: ContinuationInputPort,
  input: { prompt: string; plugins: ContinuationPlugin[] },
): Promise<void>;
export function selectPlugins(
  port: ContinuationInputPort,
  plugins: ContinuationPlugin[],
): Promise<void>;
export function continuationDom(args: Record<string, unknown>): Observation | Record<string, unknown>;
export function continuationDiscoveryDom(args: { limit?: number }): { urls: string[]; reason: string };

export interface ContinuationHost {
  start(): Promise<{ host: boolean; reason?: "chat_host_busy" }>;
  stop(): Promise<void>;
  hide(): void;
}
export function createContinuationHost(options: {
  home: string;
  frontend: LegacyFrontendPort;
  /** Local classification policy only. Parsed conversation data never leaves this callback. */
  usedTunnelApp?: (conversation: unknown, appIds: string[]) => boolean;
  onStatus?: (status: { watchId: string; reason: string }) => void;
  discoveryTiming?: { navigationMs: number; sidebarMs: number; revisitMs: number; rateLimitMs: number; hintRevisitMs: number };
  /** Compatibility seam for existing adapters; omitted values use the shared engine. */
  runtime?: Record<string, unknown>;
}): ContinuationHost;
