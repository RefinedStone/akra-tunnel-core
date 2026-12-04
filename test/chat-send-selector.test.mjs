import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { chatDom } from "../chat-dom.mjs";

const url = "https://chatgpt.com/";
const marker = "[akra-chat:selector-fixture]";
const draft = marker + "\n\nfixture";

function send(buttons, { outside = "", text = draft } = {}) {
  const { window } = new JSDOM('<main></main><form><div id="prompt-textarea" contenteditable="true"></div>'
    + buttons + "</form>" + outside, { url, runScripts: "outside-only" });
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 10, height: 10, left: 0, top: 0 });
  window.document.querySelector("#prompt-textarea").textContent = text;
  const clicked = [];
  window.HTMLElement.prototype.click = function () { clicked.push(this.id || this.getAttribute("aria-label") || this.textContent); };
  try {
    const result = window.eval(`(${chatDom})(${JSON.stringify({ action: "send", marker, draft, expectedUrl: url, bootstrap: true })})`);
    return { result, clicked };
  } finally { window.close(); }
}

test("send selects the composer's submit or supported translated button without a test id", () => {
  const buttons = [
    '<button type="submit" id="submit" aria-label="전송">x</button>',
    ...["Send", "Send prompt", "메시지 보내기", "프롬프트 보내기", "보내기"]
      .map(label => `<button type="button" aria-label="${label}">x</button>`),
    '<button data-testid="send-button" id="legacy-test-id">x</button>',
    '<button id="composer-submit-button">x</button>',
  ];
  for (const button of buttons) {
    const { result, clicked } = send(button, { outside: '<button type="submit">unrelated</button>' });
    assert.equal(result.clicked, true, button);
    assert.equal(clicked.length, 1, button);
    assert.notEqual(clicked[0], "unrelated", button);
  }
});

test("send refuses ambiguous, disabled, hidden, mismatched and unrelated buttons", () => {
  for (const buttons of [
    "",
    '<button type="submit">one</button><button aria-label="보내기">two</button>',
    '<button type="submit" disabled>x</button>',
    '<button aria-label="보내기" aria-disabled="true">x</button>',
    '<button type="submit" style="display:none">x</button>',
    '<button type="button">Send later</button>',
  ]) {
    const { result, clicked } = send(buttons, { outside: '<button aria-label="Send">outside</button>' });
    assert.equal(result.clicked, false, buttons);
    assert.equal(clicked.length, 0, buttons);
  }
  const mismatch = send('<button type="submit">x</button>', { text: "a user draft" });
  assert.equal(mismatch.result.clicked, false);
  assert.equal(mismatch.clicked.length, 0);
});
