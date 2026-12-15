// Runs in the renderer. Keep it self-contained for PagePort serialization.
// The model and effort picker is found and read by structure and position, except for the explicit legacy selector,
// since wording changes often (plan 37 §7.1). Variants follow codex-chatgpt-web model-picker.ts
// and oracle modelSelection.ts and thinkingTime.ts (MIT); see THIRD_PARTY_NOTICES.md.
export function pickerDom({ action, expectedUrl }) {
  if (location.origin !== "https://chatgpt.com") return { error: "origin" };
  if (expectedUrl && location.href !== expectedUrl) return { error: "url" };
  const normalize = text => String(text ?? "").replace(/\s+/g, " ").trim();
  const shown = node => {
    for (let at = node; at; at = at.parentElement) {
      if (at.matches('[hidden],[inert],[aria-hidden="true"]')) return false;
      const style = getComputedStyle(at);
      if (style.display === "none" || style.visibility === "hidden") return false;
    }
    const box = node.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  };
  // A redraw can replace a node without moving its point or changing its attributes.
  const identities = globalThis[Symbol.for("akra.chat.pickerTargets")] ??= new WeakMap();
  const identity = node => {
    if (!node) return null;
    if (!identities.has(node)) identities.set(node, crypto.randomUUID());
    return identities.get(node);
  };
  // A point is given only when the element itself is on top at its centre.
  const point = node => {
    if (!node || !shown(node)) return null;
    const box = node.getBoundingClientRect(), x = box.left + box.width / 2, y = box.top + box.height / 2;
    return node.contains(document.elementFromPoint?.(x, y) ?? null) ? { x, y, targetId: identity(node) } : null;
  };
  const controls = [...document.querySelectorAll('form button[aria-haspopup="menu"]')].filter(node => shown(node) && (
    node.getAttribute("data-testid") === "model-switcher-dropdown-button" || node.getAttribute("data-composer-navigation-target") === "reasoning"
    || node.getAttribute("data-codex-intelligence-trigger") === "true" || node.getAttribute("data-tone") === "neutral"));
  if (controls.length !== 1) return { error: "picker" };
  const control = controls[0];
  const owned = control.getAttribute("aria-controls");
  const menu = owned ? document.getElementById(owned)
    : [...document.querySelectorAll('[role="menu"]')].find(node => control.id && (node.getAttribute("aria-labelledby") ?? "").split(/\s+/).includes(control.id));
  const open = control.getAttribute("aria-expanded") === "true" && !!menu && shown(menu);
  // The menu can cover the trigger's click point without replacing the trigger.
  const controlId = identity(control);
  if (!open) return { open: false, controlId, control: point(control), menuId: identity(menu) };
  // Rows keep their place while a power picker shows its simple view; only the click needs them shown.
  const rows = [...menu.querySelectorAll('[role="menuitemradio"]')].filter(row => row.getAttribute("aria-disabled") !== "true" && !row.closest("[data-model-picker-power-slider],[data-model-reasoning-effort-slider]"));
  const testId = row => /^model-switcher-[\w.-]+$/.test(row.getAttribute("data-testid") ?? "") ? row.getAttribute("data-testid") : null;
  const sliders = [...menu.querySelectorAll("[data-model-picker-power-slider],[data-model-reasoning-effort-slider]")].filter(shown);
  const slider = sliders.length === 1 ? sliders[0] : null;
  const thumbs = slider ? slider.querySelectorAll('[role="slider"]') : [];
  // In the newer power picker the keyboard owner sits inside the slider wrapper
  // instead of wrapping it. Accept only a single visible, focusable inner owner
  // when there is no outer owner; never guess between multiple controls.
  const outerOwner = slider?.closest('[role="menuitem"]');
  const innerOwners = slider ? [...slider.querySelectorAll('[role="menuitem"]')].filter(shown) : [];
  const owner = outerOwner && innerOwners.length === 0 ? outerOwner
    : !outerOwner && innerOwners.length === 1 && innerOwners[0].hasAttribute("tabindex")
      && innerOwners[0].getAttribute("aria-disabled") !== "true" ? innerOwners[0] : null;
  const int = name => /^\d+$/.test(thumbs[0]?.getAttribute(name) ?? "") ? Number(thumbs[0].getAttribute(name)) : NaN;
  const [min, max, value] = ["aria-valuemin", "aria-valuemax", "aria-valuenow"].map(int);
  const ticks = slider ? [...slider.querySelectorAll("[data-selected]")] : [];
  const effort = thumbs.length === 1 && owner && min <= value && value <= max && max - min < 8 && ticks.length === max - min + 1 ? {
    targetId: identity(owner), focused: document.activeElement === owner,
    min, max, value, available: ticks.map(tick => tick.getAttribute("data-locked") !== "true"),
    // The announcement leads with the current level's own name; it is for display only.
    label: normalize((owner.getAttribute("aria-describedby") ?? "").split(/\s+/).map(id => document.getElementById(id)?.textContent ?? "").find(Boolean)).split(",")[0] || undefined,
  } : null;
  if (action === "focus_effort") {
    owner?.focus();
    return { focused: !!owner && document.activeElement === owner, targetId: identity(owner) };
  }
  // Older models are portalled outside the main menu. Follow both ownership links.
  const toggle = menu.querySelector('[data-model-picker-view-toggle="true"]');
  const triggers = [...menu.querySelectorAll('[role="menuitem"][aria-haspopup="menu"]')]
    .filter(node => shown(node) && /^(Older models|Legacy models|구형 모델|이전 모델)$/i.test(normalize(node.textContent)));
  const trigger = triggers.length === 1 && triggers[0].getAttribute("aria-disabled") !== "true" ? triggers[0] : null;
  const sub = trigger?.getAttribute("aria-expanded") === "true" && document.getElementById(trigger.getAttribute("aria-controls"));
  const matches = sub && trigger.id && sub.matches('[role="menu"]') && sub.getAttribute("aria-labelledby") === trigger.id
    ? [...sub.querySelectorAll('[role="menuitemradio"]')].filter(node => node.closest('[role="menu"]') === sub
      && shown(node) && ["6", "GPT-6"].includes(normalize(node.textContent))) : [];
  const legacySelected = !!(toggle && shown(toggle) && effort?.label
    && ["6", "GPT-6"].some(name => normalize(toggle.textContent).replaceAll(" ", "") === name + effort.label.replaceAll(" ", "")));
  return {
    legacySelected, olderModels: point(trigger), submenuOpen: !!sub && shown(sub),
    legacyRow: matches.length === 1 && matches[0].getAttribute("aria-disabled") !== "true" ? point(matches[0]) : null,
    open: true, controlId, menuId: identity(menu), control: point(control),
    toggle: point(toggle),
    rows: rows.map((row, index) => ({ id: testId(row) ?? "position:" + (index + 1), label: normalize(row.textContent),
      selected: row.getAttribute("aria-checked") === "true", point: point(row) })),
    effort,
  };
}
