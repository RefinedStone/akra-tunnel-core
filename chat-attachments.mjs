// Image attachments for one chat send (akra-desktop plan 37).
// The upload observer follows codex-chatgpt-web `attachment-upload.ts` (MIT, Copyright (c) miuuyy):
// a file counts as uploaded only after ChatGPT's own processing stream reports completion.
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MIME_TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;

/** Snapshots and checks the caller's list. Each entry is an absolute path to an image whose name the page will show. */
export function readAttachments(input) {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > MAX_ATTACHMENTS) return null;
  const list = [];
  for (const entry of input) {
    const file = entry?.path;
    if (typeof file !== "string" || !path.isAbsolute(file) || file.includes("\0")) return null;
    const name = path.basename(file);
    const mimeType = MIME_TYPES[path.extname(name).toLowerCase()];
    if (!NAME.test(name) || !mimeType || entry.mimeType !== mimeType) return null;
    list.push({ path: file, name, mimeType });
  }
  // Names identify the previews and the upload streams, so each must be unique.
  return new Set(list.map(entry => entry.name.toLowerCase())).size === list.length ? list : null;
}

/** ChatGPT may add a numeric or time suffix before the extension (codex-chatgpt-web #1000). */
export function attachmentNamePattern(name) {
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  return new RegExp(`^${escape(stem)}(?:\\s*\\(\\d[\\d-]*\\))?${escape(ext)}$`, "i");
}

const UPLOAD_PATHS = /^\/backend-api\/files(?:\/process_upload_stream|\/upload_reservations\/[^/]+\/claim_and_finish)?$/;
const MAX_PENDING = 1024 * 1024;

/**
 * Watches ChatGPT's upload requests for these names through `cdp` events.
 * `wait()` resolves when every name reported `file.processing.completed`, and rejects on the first
 * HTTP or processing failure. A 429 rejects with `upload_limited`, any other failure with `attachment_failed`.
 */
export async function observeUploads(cdp, names) {
  if (typeof cdp.off !== "function") throw new Error("attachment_unavailable");
  const expected = names.map(name => ({ name, pattern: attachmentNamePattern(name) }));
  const nameOf = value => typeof value === "string" ? expected.find(entry => entry.pattern.test(value))?.name : undefined;
  const completed = new Set();
  const creations = new Set();
  const streams = new Map();
  let failure;
  let disposed = false;
  let resolve;
  let reject;
  const ready = new Promise((yes, no) => { resolve = yes; reject = no; });
  ready.catch(() => {});
  const fail = (status) => {
    if (disposed || failure) return;
    failure = new Error(status === 429 ? "upload_limited" : "attachment_failed");
    reject(failure);
  };
  const consume = (id, data, final = false) => {
    const stream = streams.get(id);
    if (!stream || disposed || completed.has(stream.name)) return;
    stream.pending += data;
    const lines = stream.pending.split(/\r?\n/);
    stream.pending = final ? "" : lines.pop();
    if (stream.pending.length > MAX_PENDING) return fail();
    for (const line of lines) {
      if (!line.trim()) continue;
      let envelope;
      try { envelope = JSON.parse(line.replace(/^data:\s*/, "")); } catch { continue; }
      const event = envelope?.data && typeof envelope.data === "object" ? envelope.data : envelope;
      const kind = event?.event ?? envelope?.event;
      if (typeof kind !== "string") continue;
      if (stream.fileId && event.file_id && event.file_id !== stream.fileId) continue;
      if (/\.(error|failed|cancelled|unknown)$/.test(kind)) return fail();
      if (kind === "file.processing.completed") {
        completed.add(stream.name);
        if (expected.every(entry => completed.has(entry.name))) resolve();
        return;
      }
    }
  };
  const handlers = {
    "Network.requestWillBeSent": event => {
      if (event.request?.method !== "POST") return;
      let url;
      try { url = new URL(event.request.url); } catch { return; }
      if (url.origin !== "https://chatgpt.com" || !UPLOAD_PATHS.test(url.pathname)) return;
      let body;
      try { body = JSON.parse(event.request.postData ?? ""); } catch { return; }
      const name = nameOf(body?.file_name);
      if (!name) return;
      if (url.pathname === "/backend-api/files") creations.add(event.requestId);
      else streams.set(event.requestId, { name, fileId: body.file_id, decoder: new StringDecoder("utf8"), pending: "", buffered: [] });
    },
    "Network.responseReceived": event => {
      const status = event.response?.status;
      if (creations.has(event.requestId)) {
        // A file ID is not proof of an upload. Only the processing stream completes it.
        if (!(status >= 200 && status < 300)) fail(status);
        return;
      }
      const stream = streams.get(event.requestId);
      if (!stream || disposed) return;
      if (!(status >= 200 && status < 300)) return fail(status);
      // Completion can arrive before the response closes, and ChatGPT may then cancel it.
      stream.activation = cdp.sendCommand("Network.streamResourceContent", { requestId: event.requestId }).then(result => {
        consume(event.requestId, stream.decoder.write(Buffer.from(result?.bufferedData ?? "", "base64")));
        for (const data of stream.buffered ?? []) consume(event.requestId, stream.decoder.write(Buffer.from(data, "base64")));
        stream.buffered = undefined;
      }).catch(() => {
        // A short response can finish before streaming starts; loadingFinished reads its body.
      });
    },
    "Network.dataReceived": event => {
      const stream = streams.get(event.requestId);
      if (!stream || !event.data) return;
      if (stream.buffered) stream.buffered.push(event.data);
      else consume(event.requestId, stream.decoder.write(Buffer.from(event.data, "base64")));
    },
    "Network.loadingFinished": event => {
      creations.delete(event.requestId);
      const stream = streams.get(event.requestId);
      if (!stream || disposed || completed.has(stream.name)) return;
      void (stream.activation ?? Promise.resolve()).then(async () => {
        if (disposed || completed.has(stream.name)) return;
        const body = await cdp.sendCommand("Network.getResponseBody", { requestId: event.requestId });
        stream.pending = "";
        consume(event.requestId, body.base64Encoded ? Buffer.from(body.body, "base64").toString("utf8") : body.body, true);
        if (!completed.has(stream.name)) fail();
      }).catch(() => { if (!completed.has(stream.name)) fail(); });
    },
    "Network.loadingFailed": event => {
      if (creations.delete(event.requestId)) return fail();
      const stream = streams.get(event.requestId);
      if (stream) void (stream.activation ?? Promise.resolve()).then(() => { if (!completed.has(stream.name)) fail(); });
    },
  };
  const onMessage = (_event, method, params) => {
    if (!disposed) handlers[method]?.(params ?? {});
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    reject(new Error("attachment_unconfirmed"));
    cdp.off("message", onMessage);
  };
  cdp.on("message", onMessage);
  try { await cdp.sendCommand("Network.enable", {}); } catch (error) { dispose(); throw error; }
  return {
    get completed() { return completed.size; },
    get failure() { return failure?.message; },
    ready,
    dispose,
  };
}

// Runs in the renderer. Keep it self-contained for PagePort serialization.
// mark: tags the composer's one image input with `token`. state: counts this job's previews.
// remove: presses the remove control of each preview of this job.
export function attachmentDom({ action, expectedUrl, names = [], token }) {
  if (location.origin !== "https://chatgpt.com" || location.href !== expectedUrl) return { error: "target" };
  const normalize = text => String(text ?? "").replace(/\s+/g, " ").trim();
  const visible = node => {
    const box = node.getBoundingClientRect(), style = getComputedStyle(node);
    return box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const composer = [...document.querySelectorAll('#prompt-textarea,[data-lexical-editor][contenteditable="true"],div.ProseMirror[contenteditable="true"]')].find(visible);
  const form = composer?.closest("form") ?? composer?.closest('[data-testid="composer"],[data-composer-body]');
  if (!form) return { error: "composer" };
  if (action === "mark") {
    const inputs = [...form.querySelectorAll('input[type="file"]')];
    // Same choice as codex-chatgpt-web: the photo input, else the general multi-file input.
    const input = inputs.find(node => node.getAttribute("data-testid") === "upload-photos-input")
      ?? (inputs.filter(node => node.multiple && !node.hasAttribute("accept")).length === 1
        ? inputs.find(node => node.multiple && !node.hasAttribute("accept")) : undefined);
    if (!input || input.disabled) return { error: "input" };
    for (const node of document.querySelectorAll("input[data-akra-upload]")) node.removeAttribute("data-akra-upload");
    input.setAttribute("data-akra-upload", token);
    return { marked: true };
  }
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = names.map(name => {
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : "";
    return new RegExp(`^${escape(stem)}(?:\\s*\\(\\d[\\d-]*\\))?${escape(ext)}$`, "i");
  });
  const mention = '[app-mention-path],[data-prompt-link-href^="app://"]';
  const tiles = [...form.querySelectorAll('img:not(.ProseMirror-separator),[data-testid*="attachment"],[data-testid*="file-thumbnail"],[role="group"][aria-label]')]
    .filter(node => !node.closest(mention) && !composer.contains(node) && visible(node));
  const nameOf = node => normalize(node.getAttribute("alt") || node.getAttribute("aria-label")
    || node.closest('[role="group"][aria-label],button[aria-label],[role="button"][aria-label]')?.getAttribute("aria-label"));
  const named = node => patterns.findIndex(pattern => pattern.test(nameOf(node)));
  // An unnamed wrapper belongs to a file when every named preview inside it is that file's.
  const owner = node => {
    const index = named(node);
    if (index >= 0 || node.matches("img")) return index;
    const inner = [...node.querySelectorAll('img[alt],[data-testid*="file-thumbnail"],[role="group"][aria-label]')].map(named);
    return inner.length > 0 && inner.every(value => value === inner[0]) ? inner[0] : -1;
  };
  if (action === "state") {
    const seen = new Set(tiles.map(owner).filter(index => index >= 0));
    const progress = [...form.querySelectorAll('[data-testid="file-upload-progress"],[role="progressbar"],[aria-busy="true"]')].some(visible);
    return { matched: seen.size, progress };
  }
  if (action === "remove") {
    const remove = /^(remove( file| attachment)?|delete|첨부 파일 삭제|파일 삭제|파일 제거|첨부 제거|삭제|제거)$/i;
    let pressed = 0;
    const done = new Set();
    for (const tile of tiles) {
      const index = owner(tile);
      if (index < 0 || done.has(index) || !tile.isConnected) continue;
      // The nearest remove control around this file's tile, in a scope that holds no tile of another file.
      const foreign = tiles.filter(node => owner(node) !== index);
      let button;
      for (let scope = tile; !button && scope && scope !== form && !foreign.some(node => scope.contains(node)); scope = scope.parentElement) {
        button = [...scope.querySelectorAll('button,[role="button"]')]
          .find(node => visible(node) && remove.test(normalize(node.getAttribute("aria-label") || node.textContent)));
      }
      if (button) { button.click(); pressed++; done.add(index); }
    }
    return { pressed };
  }
  return { error: "action" };
}
