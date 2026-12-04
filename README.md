# Akra Tunnel Core

`akra-tunnel-core/chat` is the Node 22+ text-only API. Its Desktop contract is in `chat.d.ts`.

1. Acquire `await acquireHostLease(home)` in the frontend. Pass the same canonical Akra Tunnel home to `ChatSessionService`. A busy frontend must report `chat_host_busy`. Release the lease during shutdown after draining frontend work.
2. Supply `pageFor(requestId)` using a dedicated browser page per request. Return the same page for subsequent calls while it exists. A replacement page must start blank. The frontend owns the partition, navigation and redirect restrictions, account matching for `continue`, login UI, scheduling and user takeover. Keep credentials and account identifiers in the frontend.
3. Wrap the service operations `status`, `submit`, `observe`, `readResult` and `stop`. Poll `observe` after submission to confirm delivery and collect the final response. A submitted request ID is reserved durably even if it never clicks. A lost click response is `send_uncertain`. Use `observe` on that ID to reconcile it.

`PagePort.evaluate` serializes a self-contained function and its argument and runs it in the page. A frontend must enforce navigation and takeover checks on browser mutations, including mutations submitted to a renderer but not yet executed. `assertActive` can additionally fail closed between calls. Use finite frontend deadlines for port operations. A timeout from an in-flight send must not be treated as proof that the click did not happen.

`submit` sends plain text and never selects an app, unless the request has `connector: { name, appId }`. Then it types `@name` into the empty composer, clicks the one enabled matching entry of the open mention listbox or menu and re-reads the chip. The send step checks the chip name and app ID again in the same page evaluation that clicks Send. Otherwise the result is `not_sent` with `reason` `connector_not_found` or `connector_unconfirmed`. The selection code is shared with the `legacy` entry.

`submit` keeps the page's model and effort unless the request has `model` or `effort`. `models(requestId)` opens the picker on that request's page, reads it and closes it. A model is a row `id`: its `model-switcher-*` test id, or `position:<n>` counted from 1. An effort is a slider position. Neither is matched by its label; labels are for display only. With a choice, `submit` needs `PagePort.cdp`. Before any text goes in, it opens the picker with a CDP mouse click, clicks the row (through the view toggle when the rows are behind it) and moves the slider one arrow key at a time, reading the picker back after each step. It confirms the row and the position together in one read, closes the picker with Escape and focuses the composer again. Otherwise the result is `not_sent` with `reason` `model_unavailable` (no picker or `cdp`, unknown or locked choice) or `model_unconfirmed` (a step or the final read did not match, or the picker stayed open). Pro is refused with `model_unavailable` on a turn with a connector (plan 37 Q-37-6); this check alone uses the visible label. Which models and levels to offer is the caller's choice.

Recovery loads the same conversation URL at most `maxResumes` times, persisted per request. It never submits a second message. New and temporary jobs have no reopenable URL until a durable conversation is observed. Temporary jobs are kept in the original frontend page.

A `continue` job loads its conversation only when the page is not already on it; new and temporary jobs always load. An answer is `complete` when a visible copy action of that answer follows it, no Stop control or turn error is present, and the same text is seen again after `settleMs` (default 2000). A known cause is reported in `reason`: `blocked` for login, Cloudflare, an expired session, an approval prompt or a Work conversation; `failed` for a response error, a message that is too long or a page warning. A rate-limit notice gives phase `limited` and starts an in-memory account cooldown of 5, 15, then 30 minutes; a completed answer resets the steps. During the cooldown `submit` returns `not_sent` with reason `cooldown` without touching the page or reserving the ID, and `status` reports `cooldownMs`. Chat and Work modes are only detected; no mode control is clicked.

The `legacy` entry is the private launcher's continuation integration. It does not register any local machine tools. Text jobs should use the `chat` entry only. The launcher must supply its own synchronous `runtime.usedTunnelApp(conversation, appIds)` classifier. The host passes parsed conversation data to the classifier locally and uses its boolean result for enrollment.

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
