import type { ChatBoundStopAuthority, ChatBoundStopReceipt, ChatBoundStopRequest, ChatRequest, ChatSessionService, PagePort } from "../chat.js";

declare const service: ChatSessionService;
declare const page: PagePort;
declare const permit: AbortSignal;

const authority = {
  verify: (_binding, _stage) => permit,
  activePage: (_binding) => page,
  submissionPage: (_binding, signal) => signal.aborted ? null : page,
  cancelPendingApproval: (_binding, _cardId, permit) => !permit.signal.aborted && Date.now() < permit.expiresAtMs,
} satisfies ChatBoundStopAuthority;
void authority;

const request: ChatBoundStopRequest = {
  requestId: "one",
  scope: { version: 1, webHostId: "fixture-host", accountFingerprint: "0".repeat(64), threadId: "thread-one", turnId: "one" },
  expiresAtMs: 5_000,
};
const submit: ChatRequest = { requestId: request.requestId, session: { mode: "new" }, instruction: "fixture", maxResumes: 0, boundStopScope: request.scope };
void submit;
const out: Promise<ChatBoundStopReceipt> = service.stopBound(request);
void out;
