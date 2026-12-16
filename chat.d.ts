export interface CdpPort {
  attach(version: string): void;
  isAttached(): boolean;
  sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, listener: (...args: any[]) => void): unknown;
  /** Removes a listener added with `on`. Attachments need it. */
  off?(event: string, listener: (...args: any[]) => void): unknown;
}

export interface PagePort {
  evaluate<A, R>(fn: (args: A) => R, args: A): Promise<Awaited<R>>;
  /**
   * Opt-in dispatch for the bound Stop DOM action. Enforce the revocable
   * permit's signal and absolute deadline, same page/registration, and takeover
   * at execution, even if queued or a timer has not fired.
   * No fallback to evaluate when unsupported or revoked.
   */
  evaluateBoundStop?<A, R>(fn: (args: A) => R, args: A, permit: ChatBoundStopPermit): Promise<Awaited<R>>;
  insertText(text: string): void | Promise<void>;
  focus(): void | Promise<void>;
  load(url: string): Promise<void>;
  url(): string | Promise<string>;
  assertActive?(): void;
  /** Fixed picker stages only. Never includes page text or request data. */
  pickerFailure?(stage: string, reason: "model_unavailable" | "model_unconfirmed"): void;
  cdp?: CdpPort;
}

export interface HostLease {
  readonly active: boolean;
  release(): Promise<void>;
}

export function acquireHostLease(home: string): Promise<HostLease | null>;

export type ChatHomeSelection =
  | { state: "busy"; blockedBy: "source" | "destination" }
  | { state: "shared"; home: string; lease: HostLease; reason: "unfinished_work" | "destination_busy"; incompleteStages: string[] }
  | { state: "migrated"; home: string; lease: HostLease; incompleteStages: string[] };

/** Select the chat home before creating a driver. Release the lease on shutdown. */
export function selectChatHome(options: {
  sourceHome: string;
  destinationHome: string;
  /** Same-volume rename without replacement. On Windows it must use a native write-through move. */
  renameNoReplace(from: string, to: string): Promise<void>;
}): Promise<ChatHomeSelection>;

export type ChatSession =
  | { mode: "new" | "temporary" }
  | { mode: "continue"; chatUrl: string };

/** Internal WebHost binding, not a wire/API request or a claim of permission. */
export interface ChatBoundStopScope {
  readonly version: 1;
  readonly webHostId: string;
  /** Lowercase SHA-256 fingerprint. Use the trusted account source, never a client assertion. */
  readonly accountFingerprint: string;
  readonly threadId: string;
  /** Must equal the Core requestId; the job's URL and marker come from Core. */
  readonly turnId: string;
}

export interface ChatBoundStopPermit {
  readonly signal: AbortSignal;
  /** The trusted frontend and the isolated renderer check this absolute deadline at the effect. */
  readonly expiresAtMs: number;
}

export interface ChatBoundStopAuthority {
  /**
   * Check the registered host/lease and current browser account. Return a
   * permit revoked on identity drift or takeover, or null if unconfirmed.
   * Must not enter this service's lease queue.
   */
  verify(scope: ChatBoundStopScope, stage: "bind" | "submit_effect" | "admit" | "effect"): Promise<AbortSignal | null> | AbortSignal | null;
  /** Return only the existing page for this active job, without allocating, navigating or recovering it. */
  activePage(scope: ChatBoundStopScope): PagePort | null | Promise<PagePort | null>;
  /**
   * Required to opt in at submit. Return a page whose navigation, input,
   * CDP and renderer effects enforce the bound account and revocable
   * signal at dispatch. Never return the unguarded page as a fallback.
   */
  submissionPage?(scope: ChatBoundStopScope, signal: AbortSignal): PagePort | null | Promise<PagePort | null>;
  /**
   * Cancel only this job/card's pending native prompt (or confirm none is pending).
   * Synchronous, checks signal and absolute deadline at the action, never clicks a card or waits on the service.
   */
  cancelPendingApproval?(scope: ChatBoundStopScope, cardId: string, permit: ChatBoundStopPermit): boolean;
}

export interface ChatBoundStopRequest {
  requestId: string;
  scope: ChatBoundStopScope;
  /** Absolute epoch milliseconds, at most 30 seconds in the future. */
  expiresAtMs: number;
}

export interface ChatBoundStopReceipt {
  state: "unsupported" | "denied" | "expired" | "stale" | "replayed" | "stopped" | "approval_cancelled" | "unconfirmed";
}

export interface ChatRequest {
  requestId: string;
  session: ChatSession;
  instruction: string;
  maxResumes: number;
  /** Opt in at submission. Existing unbound jobs cannot adopt this scope later. */
  boundStopScope?: ChatBoundStopScope;
  /** Selects this app through the native mention picker before sending. Omit to send without an app. */
  connector?: ChatConnector;
  /**
   * Picks this row of the page's model picker before typing: an `id` from `models()`. Omit to keep the page's model.
   * Needs `PagePort.cdp`. Pro is refused on a turn with a connector.
   * Also accepts legacy:gpt-6 for the exact GPT-6 entry in Older models.
   */
  model?: string;
  /** Moves the effort slider to this position from `models()` before typing. Omit to keep the page's effort. Needs `PagePort.cdp`. */
  effort?: number;
  /**
   * Images to upload before typing, at most 10, each a file of at most 20 MiB. The file name (letters, digits, `_`, `.`, `-`,
   * ending in .png, .jpg, .jpeg, .webp or .gif) must be unique and must match `mimeType`. The page shows this name; it is part
   * of the request fingerprint. Needs `PagePort.cdp` with `off`, and the DOM and Network domains.
   */
  attachments?: ChatAttachment[];
}

export interface ChatAttachment {
  /** Absolute path of the file to upload. */
  path: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
}

export interface ChatModelChoices {
  /** `id` is the row's `model-switcher-*` test id, or `position:<n>` counted from 1. The label is for display only. */
  models: { id: string; label: string; selected: boolean }[];
  /** Effort slider positions. Only the selected one has the page's label. */
  efforts: { value: number; available: boolean; selected: boolean; label?: string }[];
}

export interface ChatConnector {
  name: string;
  appId: string;
}

export type ChatPhase = "running" | "complete" | "stopped" | "failed" | "disconnected" | "blocked" | "limited" | "unknown" | "load_failed";
/** Why a job is `blocked`, `limited` or `failed`, when the page showed a known cause. */
export type ChatReason =
  | "login" | "cloudflare" | "session_expired" | "approval" | "work_mode" | "bound_submit_unverified"
  | "chat_work_handoff" | "chat_work_handoff_stalled"
  | "rate_limited" | "cooldown"
  | "message_too_long" | "response_error" | "warning" | "duplicate_marker"
  /** With `not_sent`: the connector was not in the open mention menu, or its chip was not confirmed. */
  | "connector_not_found" | "connector_unconfirmed"
  /** With `not_sent`: the model or effort cannot be picked (no picker, no `cdp`, unknown or locked, or Pro with a connector), or the pick was not confirmed. */
  | "model_unavailable" | "model_unconfirmed"
  /**
   * With `not_sent`: the composer has no image input or `cdp` cannot upload (`attachment_unavailable`), ChatGPT refused an
   * upload or its processing (`attachment_failed`), hit its upload limit (`upload_limited`), or no processed upload and
   * preview was seen for every file in time (`attachment_unconfirmed`). This job's previews are removed again.
   */
  | "attachment_unavailable" | "attachment_failed" | "upload_limited" | "attachment_unconfirmed";
export type ChatDelivery = "not_sent" | "sending" | "host_acknowledged" | "message_observed" | "progress_observed" | "send_uncertain";

export interface ChatObservation {
  requestId: string;
  delivery: ChatDelivery;
  phase: ChatPhase;
  reason?: ChatReason;
  evidence: "none" | "dom";
  recovery: "none" | "in_progress" | "exhausted";
  resumes: number;
  chatUrl?: string;
  /** The current turn's tool approval card, with phase `blocked` and reason `approval`. Not persisted. */
  approval?: ChatApproval;
  /** Durable refusal of all approvals after stop/cancellation of this request. */
  approvalCancelled?: true;
}

export interface ChatApproval {
  /** Stable for one card element. A new card, even for the same tool, has a new id. */
  id: string;
  app: string;
  tool?: string;
  details?: string;
}

export type ChatApprovalDecision = "allow_once" | "deny";

export interface ChatApprovalResult {
  /** True once a click gesture starts; approval_unconfirmed can mean its release was suppressed. Never more than one per card. */
  clicked: boolean;
  reason?: "approval_changed" | "approval_repeated" | "approval_timeout" | "approval_ambiguous" | "approval_unconfirmed" | "approval_cancelled" | "cdp_unavailable";
  observation: ChatObservation;
}

export class ChatSessionService {
  constructor(options: {
    home: string;
    lease: HostLease | null;
    pageFor(requestId: string): PagePort | Promise<PagePort>;
    readinessMs?: number;
    /** A complete answer must stay the same for this long. Default 2000. */
    settleMs?: number;
    clock?: { now(): number; sleep(ms: number): Promise<void> };
    /** Time to decide on an approval card after it is first observed. Default 60000. */
    approvalMs?: number;
    /** The page view is never shown and draws a frame only on input. The send point is then read after hovers. Default false. */
    inputDrivenFrames?: boolean;
    /** Unavailable unless the host can vouch for account, registration and page at the point of effect. */
    boundStop?: ChatBoundStopAuthority;
  });
  /** `cooldownMs` is the time left before a submit may touch the page after a rate limit. */
  status(): { host: boolean; reason?: "chat_host_busy" | "chat_rate_limited"; cooldownMs?: number };
  submit(request: ChatRequest): Promise<ChatObservation>;
  /** Non-owners read only the last persisted observation; only the owner polls or recovers the page. */
  observe(requestId: string): Promise<ChatObservation | null>;
  readResult(requestId: string): Promise<string | null>;
  /** Result and its durable user-message identity, if present on the record. */
  readResultEvidence(requestId: string): Promise<{ text: string; marker?: string } | null>;
  /** Persist approval cancellation even if the caller cannot operate the page. */
  cancelApproval(requestId: string): Promise<boolean>;
  /** Clicks Allow once or Deny of the observed card through `PagePort.cdp`, after Stop disappears. */
  resolveApproval(requestId: string, choice: { cardId: string; decision: ChatApprovalDecision }): Promise<ChatApprovalResult | null>;

  /** Opens the model picker on the `pageFor(requestId)` page with `cdp`, reads it and closes it. Null when there is no readable picker. */
  models(requestId: string): Promise<ChatModelChoices | null>;
  stop(requestId: string): Promise<ChatObservation | null>;
  /** Refusal changes nothing; once admitted the scope is consumed even if the effect is unconfirmed. */
  stopBound(request: ChatBoundStopRequest): Promise<ChatBoundStopReceipt>;
}
