// Runs in the renderer. Keep it self-contained for PagePort serialization.
export function chatDom({ action, marker, draft, expectedUrl, bootstrap, chip, cardId, choice, files = [], temporaryRail, expiresAtMs }) {
  if (location.origin !== "https://chatgpt.com") return { phase: "blocked" };
  if (expectedUrl && location.href !== expectedUrl) return { phase: "unknown" };
  const scopedStop = action === "boundStopProbe" || action === "boundStopClick";
  const normalize = text => String(text ?? "").replace(/\s+/g, " ").trim();
  const visible = node => {
    const box = node.getBoundingClientRect(), style = getComputedStyle(node);
    return box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const shown = node => {
    for (let at = node; at; at = at.parentElement) if (at.matches('[hidden],[inert],[aria-hidden="true"]')) return false;
    return visible(node) && node.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) !== false;
  };
  const label = node => normalize(node.getAttribute("aria-label") || node.getAttribute("title") || node.textContent);
  const controls = [...document.querySelectorAll('button,[role="button"],a[href]')].filter(visible);
  const enabled = node => !node.disabled && node.getAttribute("aria-disabled") !== "true";
  const powerText = '[data-markdown-text-style="assistant-message"]';
  const answerBody = `.markdown,${powerText}`;
  const login = controls.some(node => /^(log in|sign in|로그인)$/i.test(label(node)));
  const challenge = document.querySelector('iframe[src*="challenges.cloudflare.com"],iframe[src*="/cdn-cgi/challenge-platform/"],[data-testid="challenge-running"],#challenge-form,#challenge-running,#cf-challenge-running');
  const approval = controls.some(node => /^(approve|allow|always allow|confirm|승인|허용|항상 허용)$/i.test(label(node)) && !node.closest('[data-message-author-role="user"]'));
  // Product notices sit in dialogs and alerts, outside every turn. Their wording follows
  // codex-chatgpt-web and oracle (MIT); see THIRD_PARTY_NOTICES.md.
  const notices = [...document.querySelectorAll('[role="dialog"],[role="alertdialog"],[role="alert"],[role="status"]')]
    .filter(node => visible(node) && !node.closest(`[data-message-author-role],[data-user-message-bubble],${answerBody}`));
  const notice = pattern => notices.some(node => pattern.test(normalize(node.textContent)));
  const expired = notice(/your session has expired|你的工作階段已過期|您的工作階段已過期|你的会话已过期|您的会话已过期|세션이 만료되었습니다/i);
  const limited = notice(/too many requests|making requests too quickly|temporarily limited access|太多要求|太多请求|リクエストが多すぎます|요청이 너무 많습니다|요청을 너무 빠르게|너무 많은 요청/i);
  const user = '[data-message-author-role="user"],[data-chatgpt-search-unit-key$=":user"],[data-user-message-bubble]';
  const searchUnit = '[data-content-search-unit-key]';
  const powerReply = `${searchUnit}:has(> [data-conversation-role="assistant"])`;
  const assistant = `[data-message-author-role="assistant"],[data-chatgpt-search-unit-key$=":assistant"],${powerReply}`;
  const turnBoundary = '[data-turn-key],[data-testid^="conversation-turn-"]';
  const turns = [...document.querySelectorAll(user)].filter(node => visible(node) && !node.parentElement?.closest(user));
  const after = (anchor, node) => !!(anchor.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) && !anchor.contains(node);
  // The "Continue in ChatGPT Work" card: after the last user turn, exactly two buttons, Stay with a
  // countdown or Continue with a key hint. It may sit collapsed in "Previous activity" (openai/codex#52717).
  const buttons = 'button,[role="button"]';
  const handoff = [...document.querySelectorAll(buttons)]
    .filter(node => !node.closest(`${user},${answerBody},pre`) && (!turns.length || after(turns.at(-1), node))
      && /stay in chat|chat에 머무르기/i.test(normalize(node.textContent)))
    .map(button => {
      let card = button.parentElement;
      while (card && card.querySelectorAll(buttons).length < 2) card = card.parentElement;
      const pair = card ? [...card.querySelectorAll(buttons)] : [];
      const work = pair.find(node => node !== button && /continue in (chatgpt )?work|work에서 계속하기/i.test(normalize(node.textContent)));
      const hint = !!work?.querySelector("kbd") || /[⏎↵↩]|\b(return|enter)\b/i.test(work?.textContent ?? "");
      return pair.length === 2 && work && (/\d/.test(button.textContent) || hint) ? button : null;
    }).find(Boolean);
  // A renderer redraw can reuse the same coordinate for a different action.
  // Keep a target identity separate from its point so each mouse dispatch can revalidate it.
  let handoffId;
  if (handoff) {
    handoffId = handoff.getAttribute("data-akra-handoff");
    if (!handoffId && !scopedStop) {
      handoffId = crypto.randomUUID();
      handoff.setAttribute("data-akra-handoff", handoffId);
    }
  }
  // A mouse click lands on Stay only when Stay itself is the top element at its centre.
  const box = handoff && visible(handoff) ? handoff.getBoundingClientRect() : null;
  const stayAt = box ? { x: box.left + box.width / 2, y: box.top + box.height / 2 } : null;
  const stay = stayAt && handoff.contains(document.elementFromPoint?.(stayAt.x, stayAt.y) ?? null) ? stayAt : undefined;
  const reason = login ? "login" : challenge ? "cloudflare" : expired ? "session_expired" : handoff ? "chat_work_handoff" : approval ? "approval" : undefined;
  let gate = reason ? { phase: "blocked", reason } : limited ? { phase: "limited", reason: "rate_limited" } : null;
  const hasMarker = node => String(node.innerText ?? node.textContent).split(/\r?\n/).some(line => line.trim() === marker)
    || normalize(node.textContent).startsWith(marker + " ");
  const matches = marker ? turns.filter(hasMarker) : [];
  // Multiple user turns with this request marker make the result and click target ambiguous.
  // Every action reports the count, so the host can keep this evidence whichever action saw it.
  if (matches.length > 1) return { phase: "failed", reason: "duplicate_marker", markerObserved: true, markerCount: matches.length,
    ...(action === "observe" ? { assistantProgress: false } : { ready: false, clicked: false, state: "ambiguous" }) };
  const matched = matches.at(-1);
  const last = turns.at(-1);
  const belongs = node => !!matched && after(matched, node) && (matched === last || !after(turns[turns.indexOf(matched) + 1], node));

  // The temporary rail can hide the user bubble and keep the sent marker in its title.
  // Only its one visible turn and its own finished-answer controls can corroborate that title.
  const railReply = (() => {
    if (action !== "observe" || !temporaryRail || !marker || turns.length) return;
    const titles = [...document.querySelectorAll('header[data-app-shell-titlebar="true"] .text-conversation-title')].filter(shown);
    if (titles.length !== 1 || !titles[0].textContent.includes(marker)) return;
    const rails = document.querySelectorAll('[data-rail-chat-transcript="true"]');
    if (rails.length !== 1) return;
    const railTurns = [...rails[0].querySelectorAll('[data-virtualized-turn] [data-turn-key]')].filter(shown);
    if (railTurns.length !== 1) return;
    const replies = [...railTurns[0].querySelectorAll('[data-chatgpt-assistant-response][data-content-search-unit-key$=":assistant"][data-final-response]')]
      .filter(node => shown(node) && node.closest(turnBoundary) === railTurns[0]);
    return replies.length === 1 ? replies[0] : undefined;
  })();
  const responses = [...document.querySelectorAll(assistant)].filter(node => visible(node) && belongs(node) && !node.parentElement?.closest(assistant));
  const response = responses.at(-1) ?? railReply;
  // innerText keeps screen-reader-only nodes, such as the per-turn "ChatGPT said:" heading. They are
  // drawn clipped to 1px or carry sr-only; the answer is read around them, never by their wording.
  // Undrawn nodes are skipped too, because innerText of an undrawn child returns all of its text.
  const unread = node => {
    const style = getComputedStyle(node);
    return node.classList.contains("sr-only") || style.display === "none" || style.visibility === "hidden"
      || style.position === "absolute" && style.overflow === "hidden" && parseFloat(style.width) <= 1 && parseFloat(style.height) <= 1;
  };
  const power = !!railReply || response?.matches(powerReply);
  // In this layout the assistant role is on a clipped heading. Read the answer
  // owned by its search unit and leave nested tool search units alone.
  const source = power ? [...response.querySelectorAll(powerText)].findLast(node =>
    node.closest(searchUnit) === response && !node.closest(user) && shown(node))
    : response?.querySelector(".markdown") ?? response;
  const hidden = source ? [...source.querySelectorAll("*")].filter(unread) : [];
  const block = node => node.nodeType === Node.ELEMENT_NODE && !/^(inline|contents)/.test(getComputedStyle(node).display);
  // Only an element that holds a hidden node is split. Its parts join with a line break at block edges only.
  const answerText = node => node.nodeType !== Node.ELEMENT_NODE ? node.textContent : hidden.includes(node) ? ""
    : !hidden.some(item => node.contains(item)) ? node.innerText ?? node.textContent
    : [...node.childNodes].reduce(([text, edge], child) => {
      // Hidden nodes contribute neither text nor a visual boundary (display:none is not a block).
      if (hidden.includes(child)) return [text, edge];
      // A rendered line break has no innerText of its own, but must survive a split.
      if (child.nodeType === Node.ELEMENT_NODE && child.tagName === "BR") return [text + "\n", false];
      const part = answerText(child), isBlock = block(child);
      if (!part.trim()) return [isBlock || edge ? text : text + part, edge || isBlock];
      return [text + ((isBlock || edge) && text.trim() ? "\n" : "") + part, isBlock];
    }, ["", false])[0];
  const result = String(source ? answerText(source) : "").trim();
  // The square glyph identifies Stop without its translated label (codex-chatgpt-web, MIT).
  const stopGlyph = 'svg.icon-primary-action > path[d="M4.5 5.75C4.5 5.05964 5.05964 4.5 5.75 4.5H14.25C14.9404 4.5 15.5 5.05964 15.5 5.75V14.25C15.5 14.9404 14.9404 15.5 14.25 15.5H5.75C5.05964 15.5 4.5 14.9404 4.5 14.25V5.75Z"]';
  const stops = controls.filter(node => enabled(node) && (node.getAttribute("data-testid") === "stop-button" || !!node.querySelector(stopGlyph)
    || /^(stop (generating|response)|응답 중지|응답 생성 중지)$/i.test(label(node))));
  // A copy action after the bound answer marks it finished, in any language. The labels stay a fallback.
  const turn = response?.closest(turnBoundary);
  const copies = [...document.querySelectorAll('button[data-testid="copy-turn-action-button"]')]
    .filter(node => !!response && visible(node) && enabled(node) && (response.contains(node) || after(response, node)) && belongs(node)
      && (!turn || turn.contains(node)));
  // The Power toolbar may omit test IDs. Its Copy control must follow the
  // bound answer body, in the same turn and outside message content.
  const completion = power
    ? !!source && !!turn && controls.some(node => {
      const unit = node.closest(searchUnit);
      return node.matches('button') && node.closest('.turn-action-controls') && (!unit || unit === response)
        && node.closest(turnBoundary) === turn && (railReply || belongs(node)) && after(source, node)
        && !node.closest(`${user},${answerBody}`) && shown(node) && enabled(node)
        && (node.getAttribute("data-testid") === "copy-turn-action-button" || /^(copy|복사|复制|複製)$/i.test(label(node)));
    })
    : copies.length > 0 || controls.some(node => belongs(node) && /^(regenerate response|read aloud|응답 다시 생성|소리 내어 읽기)$/i.test(label(node)));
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
  // Tool approval card of the current turn (codex-chatgpt-web, MIT): the question sits in a
  // visible role="alert" outside answers and user messages. Korean wording is unverified.
  const question = /^(?:Allow ChatGPT to use (.+)\?|ChatGPT[가이]? ?(.+?)[을를]? 사용하도록 허용(?:하시겠습니까|할까요)\?)$/;
  const cards = !matched ? [] : [...document.querySelectorAll('[role="alert"]')]
    .filter(node => belongs(node) && shown(node) && !node.closest(`${answerBody},${user},[contenteditable="true"]`))
    .map(alert => ({ alert, asks: [alert, ...alert.querySelectorAll("*")].filter(node => question.test(normalize(node.textContent))) }))
    .filter(card => card.asks.length);
  let prompt, allows = [], denies = [];
  if (cards.length === 1) {
    const { alert, asks } = cards[0];
    const ask = asks.at(-1), [, en, ko] = normalize(ask.textContent).match(question);
    const rest = alert.cloneNode(true);
    rest.querySelectorAll("button,[role=button]").forEach(node => node.remove());
    const details = normalize(rest.textContent.replace(ask.textContent, " "));
    const tool = details.match(/^ChatGPT will call .+?['’]s (.+?) tool\b/)?.[1];
    // Renderers can reuse an alert element for a different request. Consent is
    // bound to the displayed request as well as the element, never its old text.
    const content = JSON.stringify([en ?? ko, tool ?? null, details || null]);
    const matching = alert.getAttribute("data-akra-approval") && alert.getAttribute("data-akra-approval-content") === content;
    if (!matching && !scopedStop) {
      alert.setAttribute("data-akra-approval", crypto.randomUUID());
      alert.setAttribute("data-akra-approval-content", content);
    }
    if (matching || !scopedStop) {
      prompt = { id: alert.getAttribute("data-akra-approval"), app: en ?? ko, ...(tool ? { tool } : {}), ...(details ? { details } : {}) };
    }
    // The card's buttons are the nearest ones around the question, never beyond its turn.
    const buttons = scope => [...scope.querySelectorAll('button,[role="button"]')].filter(node => visible(node) && enabled(node));
    const deny = node => /^(deny|거부)$/i.test(label(node));
    let scope = alert;
    while (scope.parentElement && !scope.matches('[data-turn-key],[data-testid^="conversation-turn-"],main,body') && !buttons(scope).some(deny)) scope = scope.parentElement;
    // Anchored: "Always allow" never matches.
    allows = buttons(scope).filter(node => /^(allow once|allow|한 번 허용|허용)$/i.test(label(node)));
    denies = buttons(scope).filter(deny);
  }
  if (cards.length && !gate) gate = { phase: "blocked", reason: "approval" };
  // Work handoff and other blockers cannot be bypassed by an approval action.
  if (gate && !scopedStop && action !== "observe" && !(action === "approve" && gate.reason === "approval")) return { ...gate, ready: false, clicked: false };
  let phase = loadFailed ? "load_failed" : disconnected ? "disconnected" : !matched ? "unknown" : stopped || (matched !== last && !completion) ? "stopped"
    : matched === last && stops.length ? "running" : failed ? "failed" : completion && result ? "complete" : "unknown";
  let issue = phase === "failed" ? "response_error" : undefined;
  if ((phase === "unknown" || phase === "failed") && (tooLong || warning)) {
    phase = "failed";
    issue = tooLong ? "message_too_long" : "warning";
  }
  // A Work proposal with neither progress nor completion is the card-less stall (openai/codex#58026).
  if (phase === "unknown" && matched === last && !completion && /continue in (chatgpt )?work|work에서 계속/i.test(result)) {
    phase = "blocked";
    issue = "chat_work_handoff_stalled";
  }
  // A finished answer stays complete; the service still starts the cooldown from the reason.
  if (gate) {
    if (phase !== "complete") phase = gate.phase;
    issue = gate.reason;
  }
  if (railReply && phase === "unknown" && !gate && !stops.length && completion && result) {
    return { phase: "complete", markerObserved: true, markerCount: 1, assistantProgress: true, result };
  }
  // The card follows the last user turn, so only that turn's request may click Stay.
  if (action === "observe") return {
    phase, ...(issue ? { reason: issue } : {}), markerObserved: !!matched, markerCount: matches.length, assistantProgress: !!result || phase === "running",
    ...(phase === "complete" ? { result } : {}), ...(issue === "chat_work_handoff" && stay && matched && matched === last ? { stay, handoffId } : {}),
    ...(prompt && phase === "blocked" && issue === "approval" ? { approval: prompt } : {}),
    ...(matched && /^\/c\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(location.pathname) ? { chatUrl: location.origin + location.pathname } : {}),
  };
  if (scopedStop) {
    if (!matched || matched !== last || completion || stopped || failed || disconnected || loadFailed) return { state: "stale" };
    const running = phase === "running" && !gate && stops.length === 1 &&
      region?.contains(stops[0]) && shown(stops[0]) &&
      !stops[0].closest(`${user},${answerBody},[contenteditable="true"]`);
    if (action === "boundStopClick") {
      // Timers and the transport can lag. Check the absolute deadline in
      // this renderer task, immediately before doing anything irreversible.
      if (!running || !Number.isSafeInteger(expiresAtMs) || Date.now() >= expiresAtMs) return { clicked: false };
      stops[0].click();
      return { clicked: true };
    }
    if (running) return { state: "running" };
    if (phase === "blocked" && issue === "approval" && cardId && prompt?.id === cardId &&
        allows.length === 1 && denies.length === 1) return { state: "approval" };
    return { state: "stale" };
  }
  if (action === "approve") {
    if (prompt?.id !== cardId) return { state: "changed" };
    if (stops.length) return { state: "busy" };
    if (allows.length !== 1 || denies.length !== 1) return { state: "ambiguous" };
    const target = choice === "deny" ? denies[0] : allows[0];
    target.scrollIntoView?.({ block: "center" });
    const box = target.getBoundingClientRect(), x = box.left + box.width / 2, y = box.top + box.height / 2;
    // The point must hit the button itself, not an overlay.
    if (!target.contains(document.elementFromPoint?.(x, y) ?? null)) return { state: "ambiguous" };
    return { state: "ready", x, y };
  }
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
  // Reached only without a handoff card or any other gate.
  if (action === "chat_mode") return { ready: true };
  // Only the plain chat composer is accepted. Never attach files, clear user
  // drafts, or click a retry button. An app chip is accepted only at send,
  // and only the one the caller selected, checked in this same evaluation.
  const mention = '[app-mention-path],[data-prompt-link-href^="app://"]';
  const mentions = [...(region?.querySelectorAll(mention) ?? [])].filter(node => !node.parentElement?.closest(mention));
  const usesChip = ["send", "prepare", "confirm", "clear"].includes(action) && chip;
  const selectedChip = () => {
    const mentions = [...(region?.querySelectorAll(mention) ?? [])].filter(node => !node.parentElement?.closest(mention));
    const node = mentions.length === 1 && composer?.contains(mentions[0]) ? mentions[0] : null;
    const name = normalize(node?.getAttribute("app-mention-name") || node?.getAttribute("app-mention-display-name") || node?.getAttribute("data-prompt-link-label")?.replace(/^\$/, "") || node?.textContent);
    const appId = (node?.getAttribute("app-mention-path") || node?.getAttribute("data-prompt-link-href") || "").replace(/^app:\/\//, "");
    return node && name === chip.name && appId === chip.appId ? node : null;
  };
  // ChatGPT sometimes omits both its test id and fixed id.
  const sendRules = {
    testId: node => node.getAttribute("data-testid") === "send-button",
    id: node => node.id === "composer-submit-button",
    submit: node => node.getAttribute("type") === "submit",
    label: node => /^(send|send prompt|메시지 보내기|프롬프트 보내기|보내기)$/i.test(label(node)),
  };
  const isSend = node => Object.values(sendRules).some(rule => rule(node));
  // Structure only, never text: names the failed input check (akra-desktop#3238).
  const diagnose = (check, draft) => {
    const count = (scope, rule) => {
      const nodes = [...(scope?.querySelectorAll("button") ?? [])].filter(rule);
      return { count: nodes.length, visible: nodes.filter(visible).length, enabled: nodes.filter(node => visible(node) && enabled(node)).length };
    };
    const composers = [...document.querySelectorAll('#prompt-textarea,[data-lexical-editor][contenteditable="true"],div.ProseMirror[contenteditable="true"]')];
    return {
      check,
      composer: { count: composers.length, visible: composers.filter(visible).length,
        ...(composer ? { tag: composer.tagName.toLowerCase(), editable: composer.getAttribute("contenteditable") === "true" } : {}) },
      region: region ? ['form', '[data-testid="composer"]', '[data-composer-body]', '[class*="ComposerLayoutBody-"]'].find(selector => region.matches(selector)) ?? "parent" : null,
      textLength: composer ? textOf().length : 0,
      ...(draft ? { draft } : {}),
      send: Object.fromEntries(Object.entries({ ...sendRules, any: isSend })
        .map(([name, rule]) => [name, { region: count(region, rule), document: count(document, rule) }])),
    };
  };
  if (usesChip && !selectedChip()) return { clicked: false, phase, reason: "connector_unconfirmed" };
  // ProseMirror draws an empty separator image after an inline chip (2026-12-07). It is not an attachment.
  const attachments = scope => [...scope.querySelectorAll('img:not(.ProseMirror-separator),[data-testid*="attachment"],[data-testid*="file-thumbnail"]')]
    .filter(node => !node.closest(mention));
  // With files, only this job's previews may be present: each image or card is named by one of the files
  // (its alt text or its tile's label) or holds only such named previews, each file has a preview, and no
  // upload is in progress. A card without any name, such as another file's card, blocks the send.
  const filesReady = () => {
    const form = composer.closest("form") ?? region;
    const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const patterns = files.map(name => {
      const dot = name.lastIndexOf(".");
      const stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : "";
      return new RegExp("^" + escape(stem) + "(?:\\s*\\(\\d[\\d-]*\\))?" + escape(ext) + "$", "i");
    });
    const named = node => {
      const name = normalize(node.getAttribute("alt")
        || node.closest('[role="group"][aria-label],button[aria-label],[role="button"][aria-label]')?.getAttribute("aria-label"));
      return patterns.findIndex(pattern => pattern.test(name));
    };
    const nodes = attachments(form).filter(node => !composer.contains(node));
    const owners = nodes.filter(node => node.matches('img,[data-testid*="file-thumbnail"]')).map(named);
    const cards = nodes.filter(node => !node.matches('img,[data-testid*="file-thumbnail"]') && named(node) < 0);
    const cardOwned = card => {
      const inner = [...card.querySelectorAll('img[alt],[data-testid*="file-thumbnail"],[role="group"][aria-label]')].map(named);
      return inner.length > 0 && inner.every(index => index >= 0);
    };
    const progress = [...form.querySelectorAll('[data-testid="file-upload-progress"],[role="progressbar"]')].some(visible);
    return !progress && owners.every(index => index >= 0) && cards.every(cardOwned) && new Set(owners).size === files.length;
  };
  const notReady = !composer ? "composer" : !region ? "region" : stops.length ? "stop" : bootstrap && turns.length ? "turns" : matched ? "marker"
    : (files.length ? !filesReady() : attachments(region).length) ? "attachment"
    : mentions.length !== (usesChip ? 1 : 0) || mentions.some(node => !composer.contains(node)) ? "mention" : null;
  if (notReady) return { ready: false, phase, ...(issue ? { reason: issue } : {}), diagnostic: diagnose(notReady) };
  function textOf() {
    const clone = composer.cloneNode(true);
    clone.querySelectorAll(mention).forEach(node => node.remove());
    // ChatGPT renders a suggested follow-up inside an empty ProseMirror paragraph.
    // Ignore only its inert decoration on the copy. Keep exact draft checks unchanged.
    clone.querySelectorAll('p[data-empty-paragraph] > span.ProseMirror-widget[data-cumberbatch][inert][aria-hidden="true"][contenteditable="false"]')
      .forEach(node => node.remove());
    clone.querySelectorAll("br").forEach(node => node.replaceWith(document.createTextNode("\n")));
    clone.querySelectorAll("p,div,li").forEach(node => { node.prepend("\n"); node.append("\n"); });
    return normalize(composer.value ?? clone.textContent);
  }
  const text = composer ? textOf() : "";
  if (action === "focus" && !text) { composer.focus(); return { ready: true }; }
  // Preserve the selected app chip. Only the text after it belongs to this request.
  const draftRange = () => {
    const range = document.createRange();
    range.selectNodeContents(composer);
    if (chip) {
      const node = selectedChip();
      if (!node) return null;
      range.setStartAfter(node);
    }
    return range;
  };
  const selectDraft = () => {
    composer.focus();
    if (composer.value !== undefined) { composer.select(); return true; }
    const range = draftRange();
    if (!range) return false;
    const selection = document.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  };
  // Exact text: paragraphs separate lines; a paragraph's last br is its placeholder.
  const read = children => [...children].map((child, index, all) => child.nodeType === Node.TEXT_NODE ? child.data
    : child.nodeName === "BR" ? (index === all.length - 1 ? "" : "\n")
    : child.nodeType === Node.ELEMENT_NODE ? read(child.childNodes) : "").join("");
  const exact = () => {
    if (composer.value !== undefined) return composer.value;
    const content = chip ? draftRange()?.cloneContents() : composer;
    if (!content) return null;
    // Native editing can leave empty text nodes between paragraphs. They are not extra lines.
    const children = [...content.childNodes].filter(node => node.nodeType !== Node.TEXT_NODE || node.data !== "");
    // Chromium can leave the first line unwrapped and use divs for subsequent lines.
    const lines = [];
    let inlineStart = 0;
    for (const [index, child] of children.entries()) {
      if (child.nodeName !== "P" && child.nodeName !== "DIV") continue;
      if (inlineStart < index) lines.push(read(children.slice(inlineStart, index)));
      lines.push(read(child.childNodes));
      inlineStart = index + 1;
    }
    if (!lines.length) return read(content.childNodes);
    if (inlineStart < children.length) lines.push(read(children.slice(inlineStart)));
    return lines.join("\n");
  };
  const preparedText = chip ? "\n" + draft : draft;
  // Removes only this job's own unchanged draft.
  if (action === "clear") {
    if (exact() === preparedText && selectDraft()) document.execCommand("delete");
    return { cleared: !textOf() };
  }
  if (action === "prepare") {
    // A draft inserted after the readiness check belongs to the user; never replace it.
    if (text || !selectDraft()) return { ready: false, clicked: false, phase, diagnostic: diagnose(text ? "draft_present" : "select") };
    document.execCommand("insertText", false, preparedText);
    if (chip && !selectedChip()) return { ready: false, clicked: false, phase, reason: "connector_unconfirmed" };
  }
  const drafted = ["prepare", "confirm"].includes(action);
  const current = drafted ? exact() : null;
  let check = action === "focus" ? "draft_present" : "draft_mismatch";
  if (action === "send" ? text === normalize(draft)
    : drafted && current === preparedText) {
    const sends = [...region.querySelectorAll("button")].filter(node => visible(node) && enabled(node) && isSend(node));
    check = sends.length === 1 ? "send_covered" : "send_count";
    if (sends.length === 1 && action !== "send") {
      const box = sends[0].getBoundingClientRect();
      const point = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
      const target = Number.isFinite(point.x) && Number.isFinite(point.y) && document.elementFromPoint?.(point.x, point.y);
      if (target && (target === sends[0] || sends[0].contains(target))) return { point };
    }
    if (sends.length === 1 && action === "send") { sends[0].click(); return { clicked: true }; }
  }
  const diagnostic = diagnose(check, drafted
    ? { matched: current === preparedText, expectedLength: preparedText.length, actualLength: current?.length ?? null } : undefined);
  // ChatGPT draws its send button after it renders the draft. An unchanged draft stays for the
  // caller to confirm again; the caller clears it when the button never comes.
  if (drafted && current === preparedText) return { ready: false, clicked: false, phase, inserted: true, diagnostic };
  // Clear only this attempt's text, retaining its verified app chip.
  if (action === "prepare" && selectDraft()) document.execCommand("delete");
  return { ready: false, clicked: false, phase, diagnostic };
}
