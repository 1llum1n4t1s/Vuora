"use strict";

/**
 * src/content/youtube-notebooklm.js の送信 send のテスト。
 * 送信は chrome.runtime.sendMessage の偽物（env.handlers）に向かい、ボタン・パネル・window.open の状態を確かめる。
 *
 * 実行: `bun test ./test/youtube-notebooklm-send.test.js`
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { loadNotebookLm, defer, NotebookLm, Actions } = require("./_notebooklm-env");

const SEND = Actions.NOTEBOOK_LM_SEND;
const LIST = Actions.NOTEBOOK_LM_LIST;
const TTL = NotebookLm.ACCOUNTS_CACHE_TTL_MS;
const WATCH_URL = "https://www.youtube.com/watch?v=aaaaaaaaaaa";

/** watch ページにボタンを置いて有効化し、先読みの応答まで流した状態にする。 */
const readyWatch = async () => {
  const env = loadNotebookLm({ title: "My video - YouTube" });
  env.go("/watch", "?v=aaaaaaaaaaa");
  env.mountAnchor("watch");
  env.activate();
  await env.settle();
  return env;
};

describe("送信中の OFF→ON", () => {
  it("the recreated button keeps the sending label, then returns to the normal one", async () => {
    const env = await readyWatch();
    const reply = defer();
    env.handlers[SEND] = () => reply.promise;
    env.fns.send("n1");
    env.deactivate();
    env.activate();
    const during = env.fns.btnEl.textContent;
    reply.resolve({ ok: true, opened: true });
    await env.settle();
    env.fns.syncButton();
    assert.deepEqual([during, env.fns.btnEl.textContent], ["📓 Sending…", "📓 Gemini Notebook"]);
  });
});

describe("ページ側の合成操作", () => {
  const focusKey = (env, key) => env.fns.panelEl.find((e) => e.dataset.nlmFocusKey === key);

  it("a synthetic click on the button does not open the panel", async () => {
    const env = await readyWatch();
    env.fns.btnEl.click({ isTrusted: false });
    assert.equal(env.fns.panelEl, null);
  });

  it("synthetic clicks on the create button and a notebook send nothing", async () => {
    const env = await readyWatch();
    env.fns.btnEl.click();
    await env.settle();
    env.fns.notebooks = [{ id: "n1", name: "n", sources: 1, emoji: "📓" }];
    env.fns.renderPanelList();
    focusKey(env, "new").click({ isTrusted: false });
    focusKey(env, "notebook:n1").click({ isTrusted: false });
    await env.settle();
    assert.equal(env.sent(SEND).length, 0);
  });
});

describe("the account shown on the page", () => {
  const shown = async () => {
    const env = await readyWatch();
    env.fns.accounts = [{ index: 0, email: "a@example.com" }];
    env.fns.accountsAt = env.now;
    return env;
  };

  it("is passed with the send request", async () => {
    const env = await shown();
    await env.fns.send(null);
    assert.equal(env.sent(SEND)[0].data.accountEmail, "a@example.com");
  });

  it("changing shows its own message and reloads the accounts", async () => {
    const env = await shown();
    env.i18n.nlmErrorAccountChanged = "changed";
    env.handlers[SEND] = () => ({ ok: false, error: "account-changed" });
    env.messages.length = 0;
    await env.fns.send(null);
    await env.settle();
    assert.equal(env.fns.btnEl.textContent.includes("changed"), true);
    assert.equal(env.sent(Actions.NOTEBOOK_LM_ACCOUNTS).length, 1);
  });
});

describe("guidance to choose the account again", () => {
  const ACCOUNTS = Actions.NOTEBOOK_LM_ACCOUNTS;
  const PEOPLE = [{ index: 0, email: "a@example.com" }, { index: 1, email: "b@example.com" }];
  const ready = async ({ partial = false, index = 0 } = {}) => {
    const env = await readyWatch();
    env.i18n.nlmErrorAccountChanged = "changed";
    env.i18n.nlmLoading = "loading";
    env.handlers[ACCOUNTS] = () => ({ ok: true, accounts: PEOPLE, at: env.now, ...(partial && { partial }) });
    await env.fns.loadAccounts();
    env.fns.accountIndex = index;
    env.messages.length = 0;
    return env;
  };
  /** パネルの描き換えを observer が拾った後の再走査を、何度か流す。 */
  const rescan = async (env) => {
    for (let i = 0; i < 5; i++) {
      env.now += 60_000;
      env.observers.at(-1).callback();
      env.rafs.splice(0).forEach((fn) => fn());
      await env.settle();
    }
  };
  const open = async (env) => { env.fns.btnEl.click(); await env.settle(); await env.settle(); };
  const shownText = (env) => env.fns.panelEl?.textContent ?? "";
  const choose = async (env, index) => {
    const select = env.fns.panelEl.find((e) => e.tagName === "SELECT");
    select.value = String(index);
    select.listeners.find((l) => l.type === "change").fn({ isTrusted: true });
    await env.settle();
  };

  it("a mismatch on the list stays and is not retried by rescans", async () => {
    const env = await ready();
    env.handlers[LIST] = () => ({ ok: false, error: "account-changed" });
    await open(env);
    await rescan(env);
    assert.equal(shownText(env).includes("changed"), true);
    assert.equal(env.sent(LIST).length, 1);
    await open(env); // 閉じる
    await open(env); // 開き直す
    await rescan(env);
    assert.equal(env.sent(LIST).length, 2);
  });

  it("a mismatch on send opens the guidance and it survives rescans", async () => {
    const env = await ready();
    env.handlers[SEND] = () => ({ ok: false, error: "account-changed" });
    await env.fns.send(null);
    await env.settle();
    await rescan(env);
    assert.equal(shownText(env).includes("changed"), true);
    assert.equal(env.sent(LIST).length, 0);
    assert.equal(env.sent(ACCOUNTS).length, 1);
  });

  it("guides when the background rejects an index missing from the list, and choosing again works", async () => {
    const env = await ready({ index: 2 });
    env.handlers[LIST] = (m) => (m.data.accountIndex === 2 ? { ok: false, error: "account-changed" } : { ok: true, notebooks: [] });
    await open(env);
    await rescan(env);
    assert.deepEqual(env.sent(LIST).map((m) => m.data), [{ accountIndex: 2 }]);
    assert.equal(shownText(env).includes("changed"), true);
    await choose(env, 1);
    await env.fns.send(null);
    assert.equal(env.sent(SEND)[0].data.accountEmail, "b@example.com");
  });

  for (const error of ["not-authorized", "network-failed", "protocol-changed"]) {
    it(`another account can be chosen after ${error}`, async () => {
      const env = await ready({ index: 2 });
      env.fns.notebooks = null;
      env.handlers[LIST] = (m) => (m.data.accountIndex === 2 ? { ok: false, error } : { ok: true, notebooks: [] });
      await open(env);
      assert.equal(env.fns.panelState, "error");
      await choose(env, 1);
      assert.deepEqual([env.fns.panelState, env.sent(LIST).map((m) => m.data.accountIndex)], ["list", [2, 1]]);
    });
  }

  it("another account can be chosen when the accounts cannot be fetched again", async () => {
    const env = await ready();
    env.handlers[LIST] = () => ({ ok: false, error: "account-changed" });
    env.handlers[ACCOUNTS] = () => ({ ok: false, error: "network-failed" });
    await open(env);
    env.handlers[LIST] = () => ({ ok: true, notebooks: [] });
    await choose(env, 1);
    assert.equal(env.fns.panelState, "list");
  });

  it("the focus on the account selector survives an error", async () => {
    const env = await ready({ index: 2 });
    await open(env);
    env.fns.panelEl.find((e) => e.tagName === "SELECT").focus();
    env.fns.renderPanelError("down");
    assert.equal(env.document.activeElement, env.fns.panelEl.find((e) => e.tagName === "SELECT"));
  });

  it("lists and sends to an index missing from the cached list when the account exists", async () => {
    const env = await ready({ index: 2 });
    await open(env);
    await env.fns.send(null);
    assert.deepEqual([env.sent(LIST).map((m) => m.data.accountIndex), env.sent(SEND).map((m) => m.data.accountIndex)], [[2], [2]]);
  });

  it("moves the focus that was in the panel to the account selector", async () => {
    const env = await ready();
    await open(env);
    env.handlers[LIST] = () => ({ ok: false, error: "account-changed" });
    env.fns.panelEl.find((e) => e.tagName === "SELECT").focus();
    await env.fns.loadNotebooks();
    assert.equal(env.document.activeElement.dataset.nlmFocusKey, "account");
  });

  it("a selected index missing from a partial list is still sent", async () => {
    const env = await ready({ partial: true, index: 2 });
    await env.fns.send(null);
    assert.deepEqual(env.sent(SEND).map((m) => m.data.accountIndex), [2]);
  });

  it("sends with the shown email while a partial list is being fetched again", async () => {
    const env = await ready({ partial: true });
    env.handlers[ACCOUNTS] = () => new Promise(() => {});
    await open(env);
    void env.fns.send(null);
    assert.deepEqual(env.sent(SEND).map((m) => m.data.accountEmail), ["a@example.com"]);
  });

  it("shows that it is waiting while the email of the selection is still unknown", async () => {
    const env = await ready({ partial: true, index: 2 });
    env.handlers[LIST] = () => ({ ok: true, notebooks: [{ id: "n1", name: "shown", sources: 1, emoji: "" }] });
    await open(env);
    env.handlers[ACCOUNTS] = () => new Promise(() => {});
    void env.fns.loadAccounts();
    await env.fns.send(null);
    assert.equal(env.sent(SEND).length, 0);
    assert.equal(shownText(env).includes("loading"), true);
  });
});

describe("send", () => {
  it("before the feature is active", async () => {
    const env = loadNotebookLm();
    env.go("/watch", "?v=aaaaaaaaaaa");
    await env.fns.send(null);
    assert.deepEqual(env.messages, []);
  });

  it("after the extension context is gone", async () => {
    const env = await readyWatch();
    env.chrome.runtime.id = undefined;
    await env.fns.send(null);
    assert.equal(env.sent(SEND).length, 0);
  });

  it("a second send while one is running", async () => {
    const env = await readyWatch();
    env.handlers[SEND] = () => new Promise(() => {});
    void env.fns.send(null);
    await env.fns.send("nb-1");
    assert.equal(env.sent(SEND).length, 1);
  });

  it("an expired account cache reloads candidates instead of sending", async () => {
    const env = await readyWatch();
    env.fns.accounts = [{ index: 0, email: "a@example.com" }];
    env.fns.accountsAt = env.now - TTL;
    await env.fns.send(null);
    await env.settle();
    assert.deepEqual(
      [env.sent(SEND).length, env.sent(Actions.NOTEBOOK_LM_LIST).length > 0],
      [0, true],
    );
  });

  it("accounts still loading reloads candidates instead of sending", async () => {
    const env = await readyWatch();
    env.handlers[Actions.NOTEBOOK_LM_ACCOUNTS] = () => new Promise(() => {});
    void env.fns.loadAccounts();
    await env.fns.send(null);
    assert.equal(env.sent(SEND).length, 0);
  });

  it("a page that is not a target", async () => {
    const env = await readyWatch();
    env.go("/");
    await env.fns.send(null);
    assert.equal(env.sent(SEND).length, 0);
  });

  it("no videos with an open panel shows an error and sends nothing", async () => {
    const env = await readyWatch();
    env.go("/results", "?search_query=a");
    env.fns.openPanel();
    await env.settle();
    await env.fns.send(null);
    assert.deepEqual(
      [env.sent(SEND).length, env.fns.panelState, env.fns.panelEl.children[0].textContent],
      [0, "error", "No videos found to send"],
    );
  });

  it("no videos without a panel sends nothing and shows nothing", async () => {
    const env = await readyWatch();
    env.go("/results", "?search_query=a");
    await env.fns.send(null);
    assert.deepEqual([env.sent(SEND).length, env.fns.panelEl], [0, null]);
  });

  it("an existing notebook receives urls, source count, account and title", async () => {
    const env = await readyWatch();
    env.fns.accountIndex = 2;
    await env.fns.send("nb-1", 5);
    assert.deepEqual(env.sent(SEND), [{
      action: SEND,
      data: { urls: [WATCH_URL], notebookId: "nb-1", existingSources: 5, accountIndex: 2, title: "YouTube: My video" },
    }]);
  });

  it("a new notebook sends no id and zero existing sources", async () => {
    const env = await readyWatch();
    await env.fns.send(null);
    const { notebookId, existingSources } = env.sent(SEND)[0].data;
    assert.deepEqual([notebookId, existingSources], [null, 0]);
  });

  it("the panel closes and the button shows the sending label", async () => {
    const env = await readyWatch();
    env.handlers[SEND] = () => new Promise(() => {});
    env.fns.openPanel();
    await env.settle();
    void env.fns.send(null);
    assert.deepEqual(
      [env.fns.panelEl, env.fns.sending, env.fns.btnEl.textContent],
      [null, true, "📓 Sending…"],
    );
  });

  it("success keeps the sending label when nothing was skipped", async () => {
    const env = await readyWatch();
    await env.fns.send(null);
    assert.equal(env.fns.btnEl.textContent, "📓 Sending…");
  });

  it("success with skipped items reports how many", async () => {
    const env = await readyWatch();
    env.handlers[SEND] = () => ({ ok: true, opened: true, skipped: 3 });
    await env.fns.send(null);
    assert.equal(env.fns.btnEl.textContent, "📓 3 item(s) skipped (source limit)");
  });

  it("success that the background opened does not open it again", async () => {
    const env = await readyWatch();
    env.handlers[SEND] = () => ({ ok: true, opened: true, url: "https://notebooklm.google.com/notebook/n1" });
    await env.fns.send(null);
    assert.deepEqual(env.openCalls, []);
  });

  it("success that was not opened opens the notebook in a new tab", async () => {
    const env = await readyWatch();
    env.handlers[SEND] = () => ({ ok: true, opened: false, url: "https://notebooklm.google.com/notebook/n1" });
    await env.fns.send(null);
    assert.deepEqual(env.openCalls, [["https://notebooklm.google.com/notebook/n1", "_blank", "noopener"]]);
  });

  it("a blocked new tab falls back to a link", async () => {
    const env = await readyWatch();
    env.openResult = null;
    env.handlers[SEND] = () => ({ ok: true, opened: false, url: "https://notebooklm.google.com/notebook/n1" });
    await env.fns.send(null);
    const link = env.fns.panelEl.children[0];
    assert.deepEqual([link.tagName, link.href], ["A", "https://notebooklm.google.com/notebook/n1"]);
  });

  it("success discards the cached notebook list and invalidates in-flight requests", async () => {
    const env = await readyWatch();
    env.fns.notebooks = [{ id: "n1", name: "n", sources: 1, emoji: "📓" }];
    const before = env.fns.notebooksRequestId;
    await env.fns.send(null);
    assert.deepEqual([env.fns.notebooks, env.fns.notebooksRequestId], [null, before + 1]);
  });

  it("a window.open that throws falls back to a link", async () => {
    const env = await readyWatch();
    env.window.open = () => { throw new Error("blocked"); };
    env.handlers[SEND] = () => ({ ok: true, opened: false, url: "https://notebooklm.google.com/notebook/n1" });
    await env.fns.send(null);
    const link = env.fns.panelEl.children[0];
    assert.deepEqual([link.tagName, link.href], ["A", "https://notebooklm.google.com/notebook/n1"]);
  });

  it("success that was not opened and has no url opens nothing", async () => {
    const env = await readyWatch();
    env.handlers[SEND] = () => ({ ok: true, opened: false });
    await env.fns.send(null);
    assert.deepEqual([env.openCalls, env.fns.panelEl], [[], null]);
  });

  it("a second send after the first finished sends again", async () => {
    const env = await readyWatch();
    await env.fns.send(null);
    await env.fns.send("nb-1", 2);
    assert.deepEqual(
      env.sent(SEND).map((m) => [m.data.notebookId, m.data.existingSources]),
      [[null, 0], ["nb-1", 2]],
    );
  });

  it("a failed response keeps the cached notebook list", async () => {
    const env = await readyWatch();
    const cached = [{ id: "n1", name: "n", sources: 1, emoji: "📓" }];
    env.fns.notebooks = cached;
    env.handlers[SEND] = () => ({ ok: false, error: "network-failed" });
    await env.fns.send(null);
    assert.deepEqual(env.fns.notebooks, cached);
  });

  it("a request error keeps the cached notebook list", async () => {
    const env = await readyWatch();
    const cached = [{ id: "n1", name: "n", sources: 1, emoji: "📓" }];
    env.fns.notebooks = cached;
    env.handlers[SEND] = () => { throw new Error("down"); };
    await env.fns.send(null);
    assert.deepEqual(env.fns.notebooks, cached);
  });

  it("an account cache just inside its lifetime sends", async () => {
    const env = await readyWatch();
    env.fns.accounts = [{ index: 0, email: "a@example.com" }];
    env.fns.accountsAt = env.now - TTL + 1;
    await env.fns.send(null);
    assert.equal(env.sent(SEND).length, 1);
  });

  it("an account cache stamped in the future reloads candidates instead of sending", async () => {
    const env = await readyWatch();
    env.fns.accounts = [{ index: 0, email: "a@example.com" }];
    env.fns.accountsAt = env.now + 1;
    await env.fns.send(null);
    assert.equal(env.sent(SEND).length, 0);
  });

  it("a failed response shows the translated error on the button", async () => {
    const env = await readyWatch();
    env.handlers[SEND] = () => ({ ok: false, error: "network-failed" });
    await env.fns.send(null);
    assert.equal(env.fns.btnEl.textContent, "⚠ Could not reach Gemini Notebook");
  });

  it("a failed response with a created notebook offers a link to it", async () => {
    const env = await readyWatch();
    env.handlers[SEND] = () => ({ ok: false, error: "add-failed", url: "https://notebooklm.google.com/notebook/n1" });
    await env.fns.send(null);
    assert.equal(env.fns.panelEl.children[0].href, "https://notebooklm.google.com/notebook/n1");
  });

  it("the link to a created notebook stays when an older list request fails later", async () => {
    const env = await readyWatch();
    let answer;
    env.handlers[LIST] = () => new Promise((resolve) => { answer = resolve; });
    env.fns.openPanel();
    await env.settle();
    env.handlers[SEND] = () => ({ ok: false, error: "add-failed", url: "https://notebooklm.google.com/notebook/n1" });
    await env.fns.send(null);
    answer({ ok: false, error: "network-failed" });
    await env.settle();
    assert.equal(env.fns.panelEl.children[0].href, "https://notebooklm.google.com/notebook/n1");
  });

  it("a failed response without a created notebook offers no link", async () => {
    const env = await readyWatch();
    env.handlers[SEND] = () => ({ ok: false, error: "add-failed" });
    await env.fns.send(null);
    assert.equal(env.fns.panelEl, null);
  });

  it("an empty response is treated as an unknown failure", async () => {
    const env = await readyWatch();
    env.handlers[SEND] = () => undefined;
    await env.fns.send(null);
    assert.equal(env.fns.btnEl.textContent, "⚠ Failed to send to Gemini Notebook");
  });

  it("a request error shows the generic failure on the button", async () => {
    const env = await readyWatch();
    env.handlers[SEND] = () => { throw new Error("down"); };
    await env.fns.send(null);
    assert.equal(env.fns.btnEl.textContent, "⚠ Failed to send to Gemini Notebook");
  });

  it("a response after the extension context is gone leaves the button alone", async () => {
    const env = await readyWatch();
    const pending = defer();
    env.handlers[SEND] = () => pending.promise;
    const sending = env.fns.send(null);
    env.chrome.runtime.id = undefined;
    pending.resolve({ ok: false, error: "network-failed" });
    await sending;
    assert.equal(env.fns.btnEl.textContent, "📓 Sending…");
  });

  it("finishing clears the sending flag and restores the label after four seconds", async () => {
    const env = await readyWatch();
    env.handlers[SEND] = () => ({ ok: false, error: "network-failed" });
    await env.fns.send(null);
    const afterSend = [env.fns.sending, env.fns.btnEl.textContent];
    env.runTimer(env.timers.findIndex((t) => t.ms === 4000));
    assert.deepEqual(
      [afterSend, env.fns.btnEl.textContent],
      [[false, "⚠ Could not reach Gemini Notebook"], "📓 Gemini Notebook"],
    );
  });
});

describe("送信結果の表示の保持", () => {
  /** 表示の書き換えを observer が拾い、次フレームで再走査する流れ。 */
  const rescan = (env) => {
    env.observers[0].callback();
    env.rafs.splice(0).forEach((fn) => fn());
  };
  const sendFailed = async () => {
    const env = await readyWatch();
    env.handlers[SEND] = () => ({ ok: false, error: "network-failed" });
    await env.fns.send(null);
    return env;
  };

  it("a failure label survives the rescan caused by writing it", async () => {
    const env = await sendFailed();
    rescan(env);
    assert.equal(env.fns.btnEl.textContent, "⚠ Could not reach Gemini Notebook");
  });

  it("a skipped count survives the rescan caused by writing it", async () => {
    const env = await readyWatch();
    env.handlers[SEND] = () => ({ ok: true, opened: true, skipped: 3 });
    await env.fns.send(null);
    rescan(env);
    assert.equal(env.fns.btnEl.textContent, "📓 3 item(s) skipped (source limit)");
  });

  it("the normal label returns after four seconds", async () => {
    const env = await sendFailed();
    rescan(env);
    for (const t of env.pendingTimers(4000)) t.fn();
    assert.equal(env.fns.btnEl.textContent, "📓 Gemini Notebook");
  });

  it("success with nothing skipped returns to the normal label on the next rescan", async () => {
    const env = await readyWatch();
    await env.fns.send(null);
    rescan(env);
    assert.equal(env.fns.btnEl.textContent, "📓 Gemini Notebook");
  });

  it("navigating away drops the previous page's result", async () => {
    const env = await sendFailed();
    for (const fn of env.documentListeners.get("yt-navigate-finish")) fn();
    env.rafs.splice(0).forEach((fn) => fn());
    assert.deepEqual([env.fns.btnEl.textContent, env.pendingTimers(4000).length], ["📓 Gemini Notebook", 0]);
  });

  it("starting the next send cancels the previous hold", async () => {
    const env = await sendFailed();
    env.handlers[SEND] = () => new Promise(() => {});
    void env.fns.send(null);
    assert.equal(env.pendingTimers(4000).length, 0);
  });

  it("deactivating cancels the hold", async () => {
    const env = await sendFailed();
    env.deactivate();
    assert.equal(env.pendingTimers(4000).length, 0);
  });
});
