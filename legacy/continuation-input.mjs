const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const check = result => { if (result?.error) throw new Error(result.error); return result; };

// Picks each plugin through the native mention menu of a focused, empty composer, then re-reads the chips.
// Throws PLUGIN_SELECTION_UNAVAILABLE when the menu has no single match and PLUGIN_CONTEXT_MISSING when the chips differ.
export async function selectPlugins({ read, insertText, assertActive, wait = pause }, plugins) {
  const selected = [];
  for (const plugin of plugins) {
    assertActive();
    const query = "@" + plugin.name;
    // Mention menus open on the trigger input, before their search text.
    // Pasting the entire query can leave an ordinary, unselected @name.
    await insertText("@");
    await wait(250);
    assertActive(); await insertText(plugin.name);
    let picked = false;
    for (let i = 0; i < 40; i++) {
      assertActive();
      const result = await read("select_plugin", { query, plugin, plugins: selected });
      if (result.selected) { picked = true; break; }
      if (result.error !== "PLUGIN_SELECTION_UNAVAILABLE") check(result);
      await wait(250);
    }
    if (!picked) {
      // Otherwise the typed query stays, and every later job stops on it as a user draft.
      try { assertActive(); await read("clear_query", { query, plugins: selected }); } catch {}
      throw new Error("PLUGIN_SELECTION_UNAVAILABLE");
    }
    selected.push(plugin);
    let confirmed = false;
    for (let i = 0; i < 12; i++) {
      assertActive();
      const state = check(await read("plugin_state"));
      if (!state.draftText && state.selectedPlugins.length === selected.length && selected.every(p => state.selectedPlugins.some(q => p.appId === q.appId && p.name === q.name))) { confirmed = true; break; }
      await wait(100);
    }
    if (!confirmed) throw new Error("PLUGIN_CONTEXT_MISSING");
    check(await read("focus_append", { plugins: selected }));
  }
}

// Uses the native composer and its plugin picker; never fabricates mention HTML.
export async function sendContinuationInput({ read, insertText, assertActive, focus = () => {}, wait = pause }, { prompt, plugins }) {
  let clickAttempted = false;
  try {
    assertActive(); await focus(); assertActive(); check(await read("focus"));
    await selectPlugins({ read, insertText, assertActive, wait }, plugins);
    assertActive(); await insertText(prompt);
    assertActive();
    // Once this call starts, a timeout may hide a successful click. Never replay it.
    clickAttempted = true;
    const result = await read("send", { prompt, plugins });
    if (result.error) { clickAttempted = false; check(result); }
    if (!result.clicked) throw new Error("SEND_UNCONFIRMED");
  } catch (error) {
    if (!clickAttempted) error.beforeSend = true;
    throw error;
  }
}
