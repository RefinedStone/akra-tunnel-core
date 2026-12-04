// Runs in the renderer. Keep it self-contained for PagePort serialization.
export function chatDom({ action, marker, draft, expectedUrl, bootstrap, chip }) {
  if (location.origin !== "https://chatgpt.com") return { phase: "blocked" };
  if (expectedUrl && location.href !== expectedUrl) return { phase: "unknown" };
  const normalize = text => String(text ?? "").replace(/\s+/g, " ").trim();
  const visible = node => {
    const box = node.getBoundingClientRect(), style = getComputedStyle(node);
    return box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const label = node => normalize(node.getAttribute("aria-label") || node.getAttribute("title") || node.textContent);
  const controls = [...document.querySelectorAll('button,[role="button"],a[href]')].filter(visible);
  const enabled = node => !node.disabled && node.getAttribute("aria-disabled") !== "true";
  const login = controls.some(node => /^(log in|sign in|로그인)$/i.test(label(node)));
  const challenge = document.querySelector('iframe[src*="challenges.cloudflare.com"],iframe[src*="/cdn-cgi/challenge-platform/"],[data-testid="challenge-running"],#challenge-form,#challenge-running,#cf-challenge-running');
  const approval = controls.some(node => /^(approve|allow|always allow|confirm|승인|허용|항상 허용)$/i.test(label(node)) && !node.closest('[data-message-author-role="user"]'));
  // Product notices sit in dialogs and alerts, outside every turn. Their wording follows
  // codex-chatgpt-web and oracle (MIT); see THIRD_PARTY_NOTICES.md.
  const notices = [...document.querySelectorAll('[role="dialog"],[role="alertdialog"],[role="alert"],[role="status"]')]
    .filter(node => visible(node) && !node.closest('[data-message-author-role],[data-user-message-bubble],.markdown'));
  const notice = pattern => notices.some(node => pattern.test(normalize(node.textContent)));
  const expired = notice(/your session has expired|你的工作階段已過期|您的工作階段已過期|你的会话已过期|您的会话已过期|세션이 만료되었습니다/i);
  const limited = notice(/too many requests|making requests too quickly|temporarily limited access|太多要求|太多请求|リクエストが多すぎます|요청이 너무 많습니다|요청을 너무 빠르게|너무 많은 요청/i);
  const reason = login ? "login" : challenge ? "cloudflare" : expired ? "session_expired" : approval ? "approval" : undefined;
  const gate = reason ? { phase: "blocked", reason } : limited ? { phase: "limited", reason: "rate_limited" } : null;
  // Observation still reports the marker and URL below; every other action stops here.
  if (gate && action !== "observe") return { ...gate, ready: false, clicked: false };
  const user = '[data-message-author-role="user"],[data-chatgpt-search-unit-key$=":user"],[data-user-message-bubble]';
  const assistant = '[data-message-author-role="assistant"],[data-chatgpt-search-unit-key$=":assistant"]';
  const turns = [...document.querySelectorAll(user)].filter(node => visible(node) && !node.parentElement?.closest(user));
  const hasMarker = node => String(node.innerText ?? node.textContent).split(/\r?\n/).some(line => line.trim() === marker)
    || normalize(node.textContent).startsWith(marker + " ");
  const matched = turns.findLast(hasMarker);
  const last = turns.at(-1);
  const after = (anchor, node) => !!(anchor.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) && !anchor.contains(node);
  const belongs = node => !!matched && after(matched, node) && (matched === last || !after(turns[turns.indexOf(matched) + 1], node));
  const responses = [...document.querySelectorAll(assistant)].filter(node => visible(node) && belongs(node) && !node.parentElement?.closest(assistant));
  const response = responses.at(-1);
  const result = String(response?.querySelector(".markdown")?.innerText ?? response?.innerText ?? response?.textContent ?? "").trim();
  // The square glyph identifies Stop without its translated label (codex-chatgpt-web, MIT).
  const stopGlyph = 'svg.icon-primary-action > path[d="M4.5 5.75C4.5 5.05964 5.05964 4.5 5.75 4.5H14.25C14.9404 4.5 15.5 5.05964 15.5 5.75V14.25C15.5 14.9404 14.9404 15.5 14.25 15.5H5.75C5.05964 15.5 4.5 14.9404 4.5 14.25V5.75Z"]';
  const stops = controls.filter(node => enabled(node) && (node.getAttribute("data-testid") === "stop-button" || !!node.querySelector(stopGlyph)
    || /^(stop (generating|response)|응답 중지|응답 생성 중지)$/i.test(label(node))));
  // A copy action after the bound answer marks it finished, in any language. The labels stay a fallback.
  const turn = response?.closest('[data-turn-key],[data-testid^="conversation-turn-"]');
  const copies = [...document.querySelectorAll('button[data-testid="copy-turn-action-button"]')]
    .filter(node => !!response && visible(node) && enabled(node) && (response.contains(node) || after(response, node)) && belongs(node)
      && (!turn || turn.contains(node)));
  const completion = copies.length > 0 || controls.some(node => belongs(node) && /^(regenerate response|read aloud|응답 다시 생성|소리 내어 읽기)$/i.test(label(node)));
  const stopped = controls.some(node => belongs(node) && /^(thought stopped|response stopped|생각 중지됨|응답이 중지됨)$/i.test(label(node)));
  const banners = [...document.querySelectorAll('[role="alert"],[role="status"]')].filter(node => visible(node) && !node.closest(`${user},${assistant}`));
  const disconnected = banners.some(node => /^(connection (interrupted|lost)|message timed out|연결이 해제되었습니다|메시지 전송 시간이 초과되었습니다)/i.test(label(node)));
  const failed = banners.some(node => !!matched && belongs(node) && /^(something went wrong|thinking failed|응답 생성 중 오류가 발생했습니다)/i.test(label(node)))
    || controls.some(node => belongs(node) && node.getAttribute("data-testid") === "regenerate-thread-error-button");
  const tooLong = notice(/^the message you submitted was too long(?:, please edit it and resubmit)?\.?$/i);
  const warning = notice(/temporarily unavailable|something went wrong|failed to generate|no response from chatgpt|try again later/i);
  const composer = [...document.querySelectorAll('#prompt-textarea,[data-lexical-editor][contenteditable="true"],div.ProseMirror[contenteditable="true"]')].find(visible);
  const region = composer?.closest('form,[data-testid="composer"],[data-composer-body],[class*="ComposerLayoutBody-"]') ?? composer?.parentElement;
  const loadFailed = !composer && [...document.querySelectorAll('main p,main div,[role="alert"]')].some(node => visible(node) && /^(unable to load (this ChatGPT )?conversation|이 ChatGPT 대화를 불러올 수 없습니다)[.!]?$/i.test(normalize(node.textContent)));
  let phase = loadFailed ? "load_failed" : disconnected ? "disconnected" : !matched ? "unknown" : stopped || (matched !== last && !completion) ? "stopped"
    : matched === last && stops.length ? "running" : failed ? "failed" : completion && result ? "complete" : "unknown";
  let issue = phase === "failed" ? "response_error" : undefined;
  if ((phase === "unknown" || phase === "failed") && (tooLong || warning)) {
    phase = "failed";
    issue = tooLong ? "message_too_long" : "warning";
  }
  // A finished answer stays complete; the service still starts the cooldown from the reason.
  if (gate) {
    if (phase !== "complete") phase = gate.phase;
    issue = gate.reason;
  }
  if (action === "observe") return {
    phase, ...(issue ? { reason: issue } : {}), markerObserved: !!matched, assistantProgress: !!result || phase === "running",
    ...(phase === "complete" ? { result } : {}),
    ...(matched && /^\/c\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(location.pathname) ? { chatUrl: location.origin + location.pathname } : {}),
  };
  if (action === "stop") {
    if (matched && matched === last && phase === "running" && stops.length === 1) { stops[0].click(); return { clicked: true }; }
    return { clicked: false, phase };
  }
  // Chat vs Work (oracle ensureChatMode, MIT). Detection only: a Work conversation or a
  // selected Work composer is refused, and no mode control is clicked here.
  const conversation = location.pathname.match(/^\/c\/([a-f0-9-]+)$/i)?.[1];
  const selected = node => ["aria-pressed", "aria-checked"].some(name => node.getAttribute(name) === "true") || node.getAttribute("data-state") === "on";
  const work = conversation
    ? [...document.querySelectorAll('nav a[href*="/c/"],a.__menu-item[href*="/c/"]')]
      .filter(link => new URL(link.getAttribute("href"), location.origin).pathname === "/c/" + conversation)
      .some(link => /,\s*work$/i.test(normalize(link.getAttribute("aria-label")))
        || [...link.querySelectorAll("span")].some(node => !node.childElementCount && /^work$/i.test(normalize(node.textContent)) && !node.closest("[data-thread-title]")))
    : [...document.querySelectorAll('[role="group"][aria-label="Composer mode"] button,button[role="radio"]')]
      .some(node => visible(node) && selected(node) && /^work$/i.test(normalize(node.textContent)));
  if (work) return { ready: false, clicked: false, phase: "blocked", reason: "work_mode" };
  // Only the plain chat composer is accepted. Never attach files, clear user
  // drafts, or click a retry button. An app chip is accepted only at send,
  // and only the one the caller selected, checked in this same evaluation.
  const mention = '[app-mention-path],[data-prompt-link-href^="app://"]';
  const mentions = [...(region?.querySelectorAll(mention) ?? [])].filter(node => !node.parentElement?.closest(mention));
  const chipped = (action === "send" || action === "prepare") && !!chip;
  if (chipped) {
    const node = mentions.length === 1 && composer?.contains(mentions[0]) ? mentions[0] : null;
    const name = normalize(node?.getAttribute("app-mention-name") || node?.getAttribute("app-mention-display-name") || node?.getAttribute("data-prompt-link-label")?.replace(/^\$/, "") || node?.textContent);
    const appId = (node?.getAttribute("app-mention-path") || node?.getAttribute("data-prompt-link-href") || "").replace(/^app:\/\//, "");
    if (!node || name !== chip.name || appId !== chip.appId) return { clicked: false, phase, reason: "connector_unconfirmed" };
  }
  if (!composer || !region || stops.length || (bootstrap && turns.length) || matched ||
      [...region.querySelectorAll('img,[data-testid*="attachment"],[data-testid*="file-thumbnail"]')].some(node => !node.closest(mention)) ||
      mentions.length !== (chipped ? 1 : 0) || mentions.some(node => !composer.contains(node))) {
    return { ready: false, phase, ...(issue ? { reason: issue } : {}) };
  }
  // Trusted send (cdp): replace the whole composer in the page, never through CDP Input.insertText, which
  // ChatGPT's Lexical treats as typing and rewrites with Markdown shortcuts (codex-chatgpt-web, MIT).
  const selectAll = () => {
    composer.focus();
    if (composer.value !== undefined) composer.select();
    else document.getSelection().selectAllChildren(composer);
  };
  if (action === "prepare") {
    selectAll();
    // After the confirmed chip the draft goes on its own line behind it; otherwise it replaces everything.
    if (chipped) document.getSelection().collapseToEnd();
    document.execCommand("insertText", false, chipped ? "\n" + draft : draft);
  }
  // Exact text: each paragraph is a line, <br> breaks a line, and a paragraph's last <br> only holds it open.
  const read = node => [...node.childNodes].map((child, index, all) => child.nodeType === Node.TEXT_NODE ? child.data
    : child.nodeName === "BR" ? (index === all.length - 1 ? "" : "\n") : child.nodeType === Node.ELEMENT_NODE ? read(child) : "").join("");
  const exact = () => {
    if (composer.value !== undefined) return composer.value;
    const bare = composer.cloneNode(true);
    bare.querySelectorAll(mention).forEach(node => node.remove());
    const all = [...bare.childNodes].every(node => ["P", "DIV"].includes(node.nodeName)) ? [...bare.childNodes].map(read).join("\n") : read(bare);
    // The chip's own line keeps at most the space the picker left after it.
    return chipped ? all.replace(/^[  ]*\n/, "") : all;
  };
  const clone = composer.cloneNode(true);
  clone.querySelectorAll(mention).forEach(node => node.remove());
  clone.querySelectorAll("br").forEach(node => node.replaceWith(document.createTextNode("\n")));
  clone.querySelectorAll("p,div,li").forEach(node => { node.prepend("\n"); node.append("\n"); });
  const text = normalize(composer.value ?? clone.textContent);
  if (action === "focus" && !text) { composer.focus(); return { ready: true }; }
  if (action === "send" ? text === normalize(draft) : action === "prepare" && exact() === draft) {
    const sends = [...region.querySelectorAll('button[data-testid="send-button"],button#composer-submit-button,button[aria-label="Send prompt"],button[aria-label="메시지 보내기"]')].filter(node => visible(node) && enabled(node));
    // The caller clicks this point once through CDP Input; prepare itself never clicks.
    if (sends.length === 1 && action === "prepare") {
      const box = sends[0].getBoundingClientRect();
      return { point: { x: box.left + box.width / 2, y: box.top + box.height / 2 } };
    }
    if (sends.length === 1) { sends[0].click(); return { clicked: true }; }
  }
  // An unsendable draft never stays behind.
  if (action === "prepare") {
    selectAll();
    document.execCommand("delete");
  }
  return { ready: false, clicked: false, phase };
}
