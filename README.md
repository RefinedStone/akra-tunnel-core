# Akra Tunnel Core

`akra-tunnel-core/chat` is the Node 22+ text-only API. Its Desktop contract is in `chat.d.ts`.

1. Acquire `await acquireHostLease(home)` in the frontend. Pass the same canonical Akra Tunnel home to `ChatSessionService`. A busy frontend must report `chat_host_busy`. Release the lease during shutdown after draining frontend work.
2. Supply `pageFor(requestId)` using a dedicated browser page per request. Return the same page for subsequent calls while it exists. A replacement page must start blank. The frontend owns the partition, navigation and redirect restrictions, account matching for `continue`, login UI, scheduling and user takeover. Keep credentials and account identifiers in the frontend.
3. Wrap the service operations `status`, `submit`, `observe`, `readResult` and `stop`. Poll `observe` after submission to confirm delivery and collect the final response. A submitted request ID is reserved durably even if it never clicks. A lost click response is `send_uncertain`. Use `observe` on that ID to reconcile it.

`PagePort.evaluate` serializes a self-contained function and its argument and runs it in the page. A frontend must enforce navigation and takeover checks on browser mutations, including mutations submitted to a renderer but not yet executed. `assertActive` can additionally fail closed between calls. Use finite frontend deadlines for port operations. A timeout from an in-flight send must not be treated as proof that the click did not happen.

`submit` sends plain text and never selects an app, unless the request has `connector: { name, appId }`. Then it types `@name` into the empty composer, clicks the one enabled matching entry of the open mention listbox or menu and re-reads the chip. The send step checks the chip name and app ID again in the same page evaluation that clicks Send. Otherwise the result is `not_sent` with `reason` `connector_not_found` or `connector_unconfirmed`. The selection code is shared with the `legacy` entry.

Recovery loads the same conversation URL at most `maxResumes` times, persisted per request. It never submits a second message. New and temporary jobs have no reopenable URL until a durable conversation is observed. Temporary jobs are kept in the original frontend page.

A `continue` job loads its conversation only when the page is not already on it; new and temporary jobs always load. An answer is `complete` when a visible copy action of that answer follows it, no Stop control or turn error is present, and the same text is seen again after `settleMs` (default 2000). A known cause is reported in `reason`: `blocked` for login, Cloudflare, an expired session, an approval prompt or a Work conversation; `failed` for a response error, a message that is too long or a page warning. A rate-limit notice gives phase `limited` and starts an in-memory account cooldown of 5, 15, then 30 minutes; a completed answer resets the steps. During the cooldown `submit` returns `not_sent` with reason `cooldown` without touching the page or reserving the ID, and `status` reports `cooldownMs`. Chat and Work modes are only detected; no mode control is clicked.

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

## Shared continuation engine and observation ports

The legacy host owns its continuation store, schema, enrollment budget and recovery runner. New frontends call `createContinuationHost({ home, frontend, usedTunnelApp })`; only the view lifecycle and the local app-classification policy remain outside the core. The existing `runtime` object is still accepted as an override for old adapters. Values omitted from it use the shared engine. The `akra-tunnel-core/legacy/engine` entry exports the same store, contracts and runner for CLI/runtime compatibility adapters; consumers should re-export these instead of keeping another implementation. Saved watch/enrollment records and the broker protocol remain unchanged. Zod is a pure JavaScript runtime dependency pinned to 4.6.7, including the oversized-collection validation fix. Consumers that re-export the schemas must use the same exact Zod version.

`LegacyPagePort` adds synchronous `url`, page lifecycle events and an event-aware `LegacyCdpPort` to the text-only `PagePort`. It does not expose Electron types. The CDP observer can use an already attached transport. `observeCloudConversation` returns a reader with `dispose()`, and `observeDiscoveryRateLimits` returns a disposer. Disposal removes only the observer subscriptions; it does not detach a transport shared with the frontend. Late response bodies after disposal, a detach, or a different main-frame navigation cannot update observation state.

A frontend supplies finite operation deadlines and navigation guards, and keeps a visible view inside its hidden host window; `setVisible(false)` can stop the page from updating. It owns login, account selection and user takeover. A busy frontend may query the owner through the authenticated existing broker descriptor; it must not create a second browser runner. Stopping a busy frontend does not close the owner broker.

Verification uses synthetic pages, fake CDP ports, real local broker pipes and temporary store files. It does not use a real ChatGPT account. The linked launcher integration must pin the core commit and pass its existing continuation, broker and launcher smoke fixtures before the extraction can be treated as integrated.

For installed packages exposing `legacy/engine`, the core contract fingerprint also covers all seven engine runtime modules. Missing or changed runner/store bytes invalidate the installation, while older packages without this entry retain their prior digest.
