# Third-party notices

These notices describe the wider Akra Tunnel project. This core package ships only JavaScript sources and TypeScript declarations. Its only npm runtime dependency is Zod (MIT), the pure JavaScript schema validator and does not ship the upstream binaries, native installer, or image codecs listed below.

## openai/tunnel-client

Akra Tunnel downloads the official prebuilt `tunnel-client` binary at runtime and verifies the checksum published with that release. The binary is not stored in this repository.

- Source: https://github.com/openai/tunnel-client
- Version used by this project: `0.0.12`
- License: see the upstream release/repository

## lahuman/cokacremote

The native runtime installer fetches the exact upstream commit, adds a small stdio entrypoint, builds it locally, and records the compiled entrypoint hash.

- Source: https://github.com/lahuman/cokacremote
- Commit: `2cd63cca64a2af6d934929d4a5a5b4009e8b931a`
- License: MIT
- Copyright: 2026 cokacremote contributors

## miuuyy/codex-chatgpt-web

The binary verification, managed runtime, secret separation, readiness checks, and Launcher supervision patterns were informed by this project. Akra Tunnel is a separate implementation and does not include its Playwright browser worker or Codex bridge.

- Source: https://github.com/miuuyy/codex-chatgpt-web
- Inspected commit: `2569603f950de3a123e31bd26e7c8757566066f3`
- License: MIT
- Copyright: 2026 codex-chatgpt-web contributors

The `chat` completion and notice detection in `chat-dom.mjs` ports ideas from this project: completion by a copy action after the answer and no Stop control, the language-neutral Stop glyph, the stable-answer settle time, and the rate-limit, expired-session and message-too-long notice wording. Inspected commit for this port: `7e18e5217b468393b84dbd648fb26def90f468f1`.

The Power answer detection follows the published structure of `tests/fixtures/chatgpt-power-complete.html` (blob `7f682e8c5ce726233b0b163f5404e527150b0e08`) and the toolbar observation in issue #808. Akra's regression fixtures use synthetic replies.

The `chat` tool approval card handling in `chat-dom.mjs` and `chat.mjs` ports ideas from `resolveChatGptToolConfirmation`, `throwIfChatGptToolApprovalRequired` and `tests/tool-approval-dom.test.ts`: the "Allow ChatGPT to use <app>?" question in a `role="alert"`, the anchored Allow once / Allow match that excludes Always allow, the unique Allow and Deny buttons, the wait for Stop to disappear before a click, and the exclusion of answers, user messages, hidden cards and old turns. No code is copied verbatim.

The `chat` trusted send in `chat-dom.mjs` ports the composer input from the same commit: the whole composer is selected and replaced with the page's plain-text `execCommand("insertText")` instead of CDP `Input.insertText`, the text is read back and compared exactly, and a rejected draft is cleared.

The `chat` image attachments in `chat-attachments.mjs` port `src/adapters/chatgpt-web/attachment-upload.ts`, `attachFiles` in `browser-worker.ts` and `chatGptAttachmentNamePattern` / `chatGptAttachmentPreview` in `src/chatgpt-ui/composer.ts` at the same commit: the photo input or the single general multi-file input of the composer form, the upload counted only when the `process_upload_stream` response reports `file.processing.completed` for that file name (read as it streams, with the full body as a fallback), any non-2xx file or processing response as a failure and 429 as the upload limit, the file-name pattern with ChatGPT's numeric suffix, and a visible preview per file before the send. The observer logic is adapted to `CdpPort` events; the rest is new code.

The `chat` model and effort picker in `chat-picker.mjs` and `chat.mjs` ports ideas from `src/chatgpt-ui/model-picker.ts` and its picker fixtures at the same commit: the structural picker controls (neutral tone, model-switcher test id, reasoning navigation target), the menu owned through `aria-controls`, the power view with its model-list toggle, the slider range read from `aria-valuemin`, `aria-valuemax` and `aria-valuenow` with one tick per level, the leading level name of the slider announcement, and arrow-key steps that are read back before anything is sent. No code is copied verbatim. The test fixtures are new synthetic pages.

## steipete/oracle

The `chat` Chat/Work mode detection and the Cloudflare challenge and page warning wording in `chat-dom.mjs` port ideas from oracle's `ensureChatMode`, Cloudflare verdict and `uiWarnings`. No code is copied verbatim; Akra detects the mode only and does not click.

The `chat` trusted send in `chat.mjs` ports oracle's trusted click: one `mouseMoved`, `mousePressed`, `mouseReleased` sequence through CDP `Input.dispatchMouseEvent` at the center of the one confirmed button. It is never repeated.

The `chat` model and effort picker in `chat-picker.mjs` and `chat.mjs` ports ideas from oracle's `src/browser/actions/modelSelection.ts` and `src/browser/actions/thinkingTime.ts`: `model-switcher-*` test ids as row identities, the `data-model-picker-power-slider` and `data-model-reasoning-effort-slider` containers, locked slider ticks, and the rule that a choice that cannot be confirmed after the pick is never sent. No code is copied verbatim.

- Source: https://github.com/steipete/oracle
- Inspected commit: `370a0a93da640ad08fc1b9f63dc3d74e1979915b`
- License: MIT
- Copyright: 2026 Peter Steinberger

The MIT license text applying to the MIT-licensed components is reproduced in this repository's `LICENSE` file.

## sharp and platform image codecs

- Source: https://github.com/lovell/sharp
- Exact direct dependency: `sharp@0.35.4` (Apache-2.0).
- Used only for bounded pixel validation and test fixture creation; delivered original files are not re-encoded.
- Native/wasm platform packages and their dependencies are pinned with integrity values in the npm lockfiles. Preserve their included LICENSE/NOTICE files, including `node_modules/@img/sharp-*/LICENSE`, when redistributing an installed runtime. They include third-party codec notices and are not relicensed under this repository's MIT license.

## Shared continuation engine

The contracts, store, enrollment and runner were moved without Git history from Akra Tunnel revision `3e6347b45bfef60902c63ea91ce8ae655a444881` (MIT, RefinedStone). Only reusable code and synthetic tests belong here; account records, deployment logs and private analysis are excluded. The schema and persisted record format are retained. Zod was updated from the source lockfile version `4.4.3` to exact `4.6.7` for the oversized-collection validation security fix (GHSA-mrhx-c7xc-m3w5).

- Zod source: https://github.com/colinhacks/zod
- License: MIT. Preserve the dependency license when redistributing it.
