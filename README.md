# Akra Tunnel Core

`akra-tunnel-core/chat` is the Node 22+ text-only API. Its Desktop contract is in `chat.d.ts`.

1. Acquire `await acquireHostLease(home)` in the frontend. Pass the same canonical Akra Tunnel home to `ChatSessionService`. A busy frontend must report `chat_host_busy`. Release the lease during shutdown after draining frontend work.
2. Supply `pageFor(requestId)` using a dedicated browser page per request. Return the same page for subsequent calls while it exists. A replacement page must start blank. The frontend owns the partition, navigation and redirect restrictions, account matching for `continue`, login UI, scheduling and user takeover. Keep credentials and account identifiers in the frontend.
3. Wrap the service operations `status`, `submit`, `observe`, `readResult` and `stop`. Poll `observe` after submission to confirm delivery and collect the final response. A submitted request ID is reserved durably even if it never clicks. A lost click response is `send_uncertain`. Use `observe` on that ID to reconcile it.

`PagePort.evaluate` serializes a self-contained function and its argument and runs it in the page. A frontend must enforce navigation and takeover checks on browser mutations, including mutations submitted to a renderer but not yet executed. `assertActive` can additionally fail closed between calls. Use finite frontend deadlines for port operations. A timeout from an in-flight send must not be treated as proof that the click did not happen.

`submit` sends plain text and never selects an app, unless the request has `connector: { name, appId }`. Then it types `@name` into the empty composer, clicks the one enabled matching entry of the open mention listbox or menu and re-reads the chip. The send step checks the chip name and app ID again in the same page evaluation that clicks Send. Otherwise the result is `not_sent` with `reason` `connector_not_found` or `connector_unconfirmed`. The selection code is shared with the `legacy` entry. Each picker read, picker input and final draft insertion rechecks the chat gate; a Work handoff appearing midway stops further input and keeps the request reserved without replaying it.

When the page has `cdp`, `submit` attaches it before preparing the draft. An attachment failure stays `not_sent` and dispatches no mouse events. The page inserts the draft with `execCommand("insertText")`, never CDP `Input.insertText`; a selected connector chip is preserved and only the text after it is replaced. A draft added by the user after readiness is left untouched. A draft changed by preparation is cleared and stays `not_sent`. ChatGPT draws its send button only after it renders the draft, so an unchanged draft waits up to `readinessMs` for exactly one visible, enabled send button; if none comes, only that unchanged draft is removed and the job stays `not_sent`. Readiness never removes a draft, even one that starts with an Akra marker, because the user may have edited it. A failed input check returns a `diagnostic` with structure only: the check name, composer and send-button counts, and draft lengths, never text.

The page rechecks the destination URL, exact draft, connector identity, takeover state and unobstructed send point before each mouse event. The service durably records the attempt before dispatching the single CDP mouse press and repeats the checks after that write. A check that stops the gesture before dispatch records `not_sent`. An interruption after the press reaches CDP stays `send_uncertain` until the marker can confirm delivery. Both states keep the request ID reserved and prevent replay. Delivery is `host_acknowledged` when the marker appears within `readinessMs`. Without `cdp`, `submit` uses `insertText` and a page click.

`submit` keeps the page's model and effort unless the request has `model` or `effort`. `models(requestId)` opens the picker on that request's page, reads it and closes it. A model is a row `id`: its `model-switcher-*` test id, or `position:<n>` counted from 1. An effort is a slider position. Neither is matched by its label; labels are for display only. With a choice, `submit` needs `PagePort.cdp`. Before any text goes in, it opens the picker with a CDP mouse click, clicks the row (through the view toggle when the rows are behind it) and moves the slider one arrow key at a time, reading the picker back after each step. It confirms the row and the position together in one read, closes the picker with Escape and focuses the composer again. Otherwise the result is `not_sent` with `reason` `model_unavailable` (no picker or `cdp`, unknown or locked choice) or `model_unconfirmed` (a step or the final read did not match, or the picker stayed open). Pro is refused with `model_unavailable` on a turn with a connector (plan 37 Q-37-6); this check alone uses the visible label. Which models and levels to offer is the caller's choice.

`submit` uploads images when the request has `attachments: [{ path, mimeType }]`: at most 10 png, jpeg, webp or gif files of at most 20 MiB each. Each file name must be unique, made of letters, digits, `_`, `.` and `-`, and must match its type; the names are part of the request fingerprint. The files are checked before the record is saved; a bad list or a missing file throws `CHAT_REQUEST_INVALID`. Uploads need `PagePort.cdp` with `off`, and its `DOM` and `Network` domains. After the connector and before any text, the page marks the composer form's photo input (or its single general multi-file input), and `DOM.setFileInputFiles` puts the files into it. An upload counts only when ChatGPT's `process_upload_stream` response reports `file.processing.completed` for that file name, and the composer shows a preview for each file with no upload progress. A 429 is `upload_limited`; another non-2xx response or a failed processing event is `attachment_failed`; no usable input is `attachment_unavailable`; no confirmation within 120 seconds is `attachment_unconfirmed`. Each is `not_sent`, and the job removes its own previews again. The send step refuses a composer with a preview that is not one of this job's files.

If more than one visible user turn contains the same request marker, observation fails with `duplicate_marker`. The highest observed marker count is durable: even after a redraw or host restart, the service does not publish an ambiguous result or operate a Stop/approval/handoff target for that request. A repeated submit never sends again.

Recovery loads the same conversation URL at most `maxResumes` times, persisted per request. It never submits a second message. New and temporary jobs have no reopenable URL until a durable conversation is observed. Temporary jobs are kept in the original frontend page.

A `continue` job loads its conversation only when the page is not already on it; new and temporary jobs always load. An answer is `complete` when a visible copy action of that answer follows it, no Stop control or turn error is present, and the same text is seen again after `settleMs` (default 2000). A known cause is reported in `reason`: `blocked` for login, Cloudflare, an expired session, an approval prompt or a Work conversation; `failed` for a response error, a message that is too long or a page warning. A rate-limit notice gives phase `limited` and starts an in-memory account cooldown of 5, 15, then 30 minutes; a completed answer resets the steps. During the cooldown `submit` returns `not_sent` with reason `cooldown` without touching the page or reserving the ID, and `status` reports `cooldownMs`. Chat and Work modes are only detected; no mode control is clicked. The "Continue in ChatGPT Work" handoff card (two buttons after the last user turn, Stay with a countdown or Continue with a key hint, also when collapsed in "Previous activity") gives `blocked` with reason `chat_work_handoff`, and no `focus`, `send` or other input action runs while it is present. When the page has `cdp`, `observe` attaches it before reserving the click and rechecks the card; attachment failure does not consume the attempt. It clicks "Stay in Chat" once per request with `Input.dispatchMouseEvent`, only when Stay is the top element at its centre and the request's own turn is the last user turn, and goes on only when the card is gone and the page is still in Chat mode; otherwise the job stays `blocked`. After journaling and before each mouse event, the same URL, Stay target identity and point are checked again. A pre-press rejection releases the unused attempt; after a press was attempted the journal remains and a changed target stops the release without retrying. An answer revealed by the click must pass the same `settleMs` check as every other completion. "Continue in Work" is never clicked and no key is sent for the card. A Work proposal in the answer with no Stop control and no completion gives `blocked` with reason `chat_work_handoff_stalled`; nothing is sent to resume it.

When the current turn shows a ChatGPT tool approval card, `observe` returns `blocked` with reason `approval` and `approval: { id, app, tool?, details? }`. The card text is returned only to the caller; the job file keeps each card id, its first observation time and whether a click was attempted. That history survives failed or missing observations, card replacement and host restarts. `resolveApproval(requestId, { cardId, decision })` accepts `allow_once` or `deny` only. It attaches `PagePort.cdp` before journaling a click; a failed attachment returns `cdp_unavailable` without consuming the decision. It acts only on the same card id within `approvalMs` (default 60000) of its first observation, waits until Stop disappears, requires exactly one Allow once and one Deny button, and dispatches one mouse click through `Input.dispatchMouseEvent`. After the click journal is saved, it rechecks the bound conversation URL, card id and target before each mouse event. If the page changes before any input, the attempt is released and the original decision window remains. If the target changes after the press, no release is sent to the changed target; the result is `approval_unconfirmed` and the card remains consumed. It never clicks Always allow or changes connector settings, and it never clicks the same card twice. A refusal returns `clicked: false` with a `reason`; the job stays `blocked`. Without a call to `resolveApproval` the job stays `blocked` as before.

### Opt-in Stop for an account-bound WebHost turn

A trusted WebHost may opt in **at submission** with `boundStopScope: { version: 1, webHostId, accountFingerprint, threadId, turnId }`.
The turn ID is the Core request ID, not an index or the latest turn. The frontend verifies account and registration and must supply a provider-guarded submission page. Opt-in refuses the legacy page fallback and rechecks authorization before preparing/typing and dispatching Send input. Core stores only a digest of this scope, alongside its own conversation URL and request marker. An existing request cannot be rebound; temporary or not-yet-observed conversations do not support this path.

The frontend supplies the `boundStop` authority to `ChatSessionService`:

- `verify` derives the **current** account from a trusted provider and checks the registration. It returns a permit (`AbortSignal`) revoked on account, registration, page ownership or takeover changes; it must not enqueue work on this service while Core is awaiting it. A preflight boolean or caller-supplied identity is not enough.
- `activePage` only returns the exact existing page for that verified turn. It never creates a view, navigates or recovers a page to make a Stop possible. For a running turn, the page's `evaluateBoundStop` must honor the revocation signal, absolute deadline and page/lease checks **before the renderer executes**, even after queueing. The serialized click itself checks the absolute deadline again immediately before clicking. Core does not fall back to normal evaluation.
- For an observed, unchanged approval card, `cancelPendingApproval` synchronously dismisses only that turn/card's matching native prompt if present, while revocation and deadline checks still pass. It does not await either the native approval queue or this service, and never presses Allow or Deny. Return `true` only when no matching prompt was pending or its dismissal was requested; otherwise return `false`.

`stopBound({ requestId, scope, expiresAtMs })` requires a deadline no more than 30 seconds away. While holding the host lease, it checks authorization, the exact canonical conversation URL, the unique last user marker and an active Stop control or recorded approval card. The read-only probe does not recover the page or assign approval IDs. Core rechecks the target and permit immediately before publishing the cancellation record. Before a stop click it rechecks authority and supplies the revocable permit; the page matches the exact marker, URL and Stop control in the same evaluation that can click. For an approval, it rechecks the same card before requesting the local prompt dismissal.

A refusal (`unsupported`, `denied`, `expired` or `stale`) does not change the job or its approval, except to persist a proven duplicate-marker quarantine. If that marker appears twice, the result and controls remain blocked even after redraw/restart. A quarantine is not a stop or an approval cancellation. A quarantined job without a prior admission is stale; if admission was already recorded, a repeat returns replayed without lifting quarantine. Once admitted, the durable stop intent bars any retry and suppresses actionable approval cards, including after a restart. Suppressing a card does not indicate the prompt was dismissed. `stopped` means that the click was accepted and the page then showed for `settleMs` that this turn does not run. Without that before the deadline the receipt is `unconfirmed`, the job stays `running` and a later `observe` finds its end. It is still an observation of the page, not provider completion; `approval_cancelled` records local approval cancellation, not a page Deny or a remote turn stop. `unconfirmed` means admission was durable but the effect could not be confirmed; a retry returns `replayed`. Existing unbound `stop` and `cancelApproval` retain their behavior and refuse opted-in jobs; they are not fallbacks. This is a Core/frontend integration contract, not a public network command and not Codex turn control.

The `legacy` entry is the private launcher's continuation integration. It does not register any local machine tools. Text jobs should use the `chat` entry only. The launcher must supply its own synchronous `usedTunnelApp(conversation, appIds)` classifier (also accepted in the legacy `runtime` override). The host passes parsed conversation data to the classifier locally and uses its boolean result for enrollment.

`akra-tunnel-core/tunnel` exports `TunnelRuntimeService`. Pass a local `manifestPath`,
an optional exact `schemaVersion`, and `artifacts`, which maps each required top-level SHA-256
field in the manifest to a local artifact path. `await service.getStatus()` returns
`{ state: "ready" }` when the schema and all hashes match, `{ state: "missing" }`
when the manifest is absent, or `{ state: "invalid" }` otherwise. The check reads
the configured files and does not start the runtime. Omitting the schema accepts versions 22, 23 and 24. For an installed agent, set `verifyInstalledCore: true`. Starting at schema 24 this checks the local protocol and activity modules. When the installer recorded `coreContractSha256`, it also verifies their bytes and package metadata. Writers use `TUNNEL_RUNTIME_SCHEMA_VERSION` to emit the current format.

`akra-tunnel-core/protocol` selects the wire format for each request. Pass the method, request metadata and the host descriptor to `routeMcpRequest`. Send discovery results and errors directly. Forward legacy and modern calls to the host. Apply `completeMcpResult` only to the matching modern success response. The host owns request correlation, transport, advertised capabilities and tool registration.

`akra-tunnel-core/activity` validates bounded activity summaries for audit writers and readers. `requestActivities` accepts at most eight input entries. It returns relative source paths and recognized Git, build or test labels. The host collects evidence and decides when it can attribute it to a request.

Install from Git and commit the resolved lockfile:

```sh
npm install "git+https://github.com/RefinedStone/akra-tunnel-core.git#<full-commit-sha>"
```

For a portable tarball, run `npm pack --ignore-scripts` in a checkout of that commit and install the tarball by its repository-relative path.

## 여러 frontend의 host 임대

같은 home에서 먼저 임대를 잡은 frontend만 페이지를 조작합니다. 비소유 frontend의 `observe`와 `readResult`는 마지막 원자적 저장 스냅샷을 읽으며 파일을 생성·수정하지 않습니다. `submit`과 `stop`은 `CHAT_HOST_BUSY`로 거절됩니다. `status()`의 이유 코드는 `chat_host_busy`입니다. 소유 프로세스가 비정상 종료하면 다음 임대 획득자가 기존 결과를 이어서 읽습니다. 다른 frontend의 살아 있는 임대는 빼앗지 않습니다.

`test/host-lease.test.mjs`는 실제 Node 프로세스 둘의 동시 획득, 읽기 전용 결과 조회, 소유자 강제 종료 뒤 재선출을 검증합니다. Verify workflow의 Linux·Windows·macOS matrix에서 동일 시험을 실행합니다.

## MCP 응답 완료와 프로세스 종료

`completeMcpResult`의 `resultType: "complete"`는 **이번 MCP 응답이 끝났다**는 뜻입니다. 호스트 프로세스가 종료됐거나 성공했다는 뜻이 아닙니다. 세 상태를 별도로 소비해야 합니다.

| 상태 | 판단하는 주체와 값 |
| --- | --- |
| MCP 응답 완료 | core의 `resultType` |
| 호스트 작업 종료·성공 | 호스트 계약의 `running`, `completed`, `exitCode` 등 |
| 출력 수집 완료 | 호스트 계약의 `hasMore`, `nextSeq` 등 |

`running: true`나 종료 뒤 `hasMore: true`인 결과에도 MCP 응답 자체는 완료될 수 있습니다. 성공 문구가 출력되어도 최종 종료 코드가 실패일 수 있습니다. core는 로그 문구로 상태를 추론하지 않으며 `isError`와 `exitCode`를 서로 변환하지 않습니다.

`content`, `structuredContent`, 출력 커서, 호스트 확장 필드 및 기존 `_meta`를 유지합니다. 새 최상위 객체와 `_meta`를 만들고 입력을 변경하지 않습니다. 의도적인 envelope 변경은 `resultType`, `_meta["io.modelcontextprotocol/serverInfo"]`, 그리고 tools/call 이외 응답의 private-cache 필드뿐입니다. 중첩 payload는 복사하지 않고 같은 참조를 유지합니다.

현대식 요청으로 라우팅된 **JSON-RPC result**에만 래퍼를 적용합니다. `isError: true`인 도구 결과도 JSON-RPC result이므로 감쌀 수 있습니다. JSON-RPC의 `error` 응답과 legacy 응답에는 적용하지 않습니다.

호스트가 다음과 같은 프로세스 계약을 제공한다면 소비자는 종료 상태와 출력 커서를 별도로 사용합니다. 이는 예시 호스트 계약이며 core가 강제하는 공통 스키마가 아닙니다.

```js
const payload = response.structuredContent;
const finished = payload.running === false && payload.completed === true;
const succeeded = finished && payload.exitCode === 0;
const mustPoll = payload.running === true || payload.hasMore === true;
if (mustPoll) {
  response = await host.readProcess({
    sessionId: payload.sessionId,
    afterSeq: payload.nextSeq,
  });
}
```

core 계약의 synthetic 검증은 [#15](https://github.com/RefinedStone/akra-tunnel-core/issues/15), 실제 호스트 adapter·compact·실패 출력 검증은 [akra-tunnel #100](https://github.com/akra-devs/akra-tunnel/issues/100)에서 담당합니다.

## 패키지 독립 검증

`npm ci` 후 `npm run verify`로 공개 타입과 기능 시험을 실행하고, `npm run verify:package`로 실제 tarball을 깨끗한 소비자 폴더에 설치합니다. 후자는 모든 runtime export, 제공되는 공개 타입 및 Electron·sharp·Playwright 미설치를 검사합니다. Node ESM을 직접 배포하므로 설치 시 코드 생성이나 별도 native 빌드가 없습니다. 구현 방향은 [결정 기록](docs/decisions/0001-core-runtime.md)에 정리했습니다.

## 글 작업 fixture 검증

`test/chat-session-fixture.test.mjs`는 PagePort가 전달받은 함수를 별도 DOM 문맥에 직렬화해 실행합니다. 새 대화·임시 대화·기존 대화에서 한 번 전송, 현재 표식의 결과 수집, 재시작 후 결과 보존과 응답 유실 복구를 검증합니다. 전송 직전 주소 변경, 로그인·챌린지, 8가지 관찰 단계에서도 불필요한 전송·재시도 클릭이 없는지 확인합니다.

이 검증은 합성 DOM을 사용하는 자동 시험입니다. 실제 계정에서 임시 대화와 앱 선택을 함께 실행하는 확인은 별도 사용자 실행 검증으로 남으며, fixture 통과를 실제 ChatGPT 확인으로 기록하지 않습니다. 관련 이슈: [#4](https://github.com/RefinedStone/akra-tunnel-core/issues/4), [#7](https://github.com/RefinedStone/akra-tunnel-core/issues/7).

## Shared continuation engine and observation ports

The legacy host owns its continuation store, schema, enrollment budget and recovery runner. New frontends call `createContinuationHost({ home, frontend, usedTunnelApp })`; only the view lifecycle and the local app-classification policy remain outside the core. The existing `runtime` object is still accepted as an override for old adapters. Values omitted from it use the shared engine. The `akra-tunnel-core/legacy/engine` entry exports the same store, contracts and runner for CLI/runtime compatibility adapters; consumers should re-export these instead of keeping another implementation. Saved watch/enrollment records and the broker protocol remain unchanged. Zod is a pure JavaScript runtime dependency pinned to 4.6.7, including the oversized-collection validation fix. Consumers that re-export the schemas must use the same exact Zod version.

`LegacyPagePort` adds synchronous `url`, page lifecycle events and an event-aware `LegacyCdpPort` to the text-only `PagePort`. It does not expose Electron types. The CDP observer can use an already attached transport. `observeCloudConversation` returns a reader with `dispose()`, and `observeDiscoveryRateLimits` returns a disposer. Disposal removes only the observer subscriptions; it does not detach a transport shared with the frontend. Late response bodies after disposal, a detach, or a different main-frame navigation cannot update observation state.

A frontend supplies finite operation deadlines and navigation guards, and keeps a visible view inside its hidden host window; `setVisible(false)` can stop the page from updating. It owns login, account selection and user takeover. A busy frontend may query the owner through the authenticated existing broker descriptor; it must not create a second browser runner. Stopping a busy frontend does not close the owner broker.

Verification uses synthetic pages, fake CDP ports, real local broker pipes and temporary store files. It does not use a real ChatGPT account. The linked launcher integration must pin the core commit and pass its existing continuation, broker and launcher smoke fixtures before the extraction can be treated as integrated.

For installed packages exposing `legacy/engine`, the core contract fingerprint also covers all seven engine runtime modules. Missing or changed runner/store bytes invalidate the installation, while older packages without this entry retain their prior digest.
