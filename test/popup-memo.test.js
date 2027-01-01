"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "../src/popup/memo.js"), "utf8");
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise(setImmediate); };

const makeElement = (extra = {}) => {
  const handlers = {};
  const attributes = {};
  return {
    textContent: "", value: "", hidden: false, disabled: false, selectionStart: 0, selectionEnd: 0,
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute: (name, value) => { attributes[name] = String(value); },
    removeAttribute: (name) => { delete attributes[name]; },
    getAttribute: (name) => attributes[name] ?? null,
    addEventListener: (type, fn) => { handlers[type] = fn; },
    setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; },
    fire: (type) => handlers[type]?.(),
    ...extra,
  };
};

const EMPTY = { ok: true, text: "", bytes: 0, limit: 24576, sync: "off", conflict: false };

const setup = async ({ cursor = null, connectFails = false, statusReply = EMPTY } = {}) => {
  const ids = ["memoText", "memoUsage", "memoSaveState", "memoSyncState", "memoConflict", "memoConflictAppend", "memoConflictDiscard", "memoReloadNote"];
  const el = Object.fromEntries(ids.map((id) => [id, makeElement()]));
  const log = { posted: [], connects: [], session: {}, reloads: 0 };
  const document = { getElementById: (id) => el[id], body: {}, activeElement: null };
  for (const node of Object.values(el)) {
    let disabled = false;
    node.focus = () => { document.activeElement = node; };
    Object.defineProperty(node, "disabled", {
      get: () => disabled,
      set: (value) => { disabled = value; if (value && document.activeElement === node) document.activeElement = document.body; },
    });
  }
  let onStorage;
  if (cursor) log.session.vuoraMemoCursor = JSON.stringify(cursor);
  let onMessage;
  let onDisconnect;
  const makePort = () => ({
    onMessage: { addListener: (fn) => { onMessage = fn; } },
    onDisconnect: { addListener: (fn) => { onDisconnect = fn; } },
    postMessage: (message) => {
      if (connectFails) throw new Error("port closed");
      log.posted.push(message);
      if (message.type === "status" && reply.status) queueMicrotask(() => onMessage({ id: message.id, ...reply.status }));
    },
  });
  const reply = { status: statusReply };
  const timers = [];
  const context = vm.createContext({
    setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length; },
    document,
    location: { reload: () => { log.reloads++; } },
    StorageKeys: { MEMO_VAULT: "memoVault", MEMO_CONFLICT: "memoConflict", MEMO_SYNC_STATUS: "memoSyncStatus" },
    window: { addEventListener() {} },
    sessionStorage: {
      getItem: (key) => log.session[key] ?? null,
      setItem: (key, value) => { log.session[key] = value; },
    },
    TextEncoder,
    chrome: {
      i18n: { getMessage: (key, subs) => (subs ? `${key}:${subs.join("/")}` : key) },
      runtime: { connect: (info) => { log.connects.push(info.name); return makePort(); } },
      storage: { onChanged: { addListener: (fn) => { onStorage = fn; } } },
    },
  });
  vm.runInContext(source, context);
  await settle();
  const send = async (message) => { onMessage(message); await settle(); };
  /** 積まれたタイマーを、新しく積まれなくなるまで（最大 20 回）順に実行する。 */
  const runTimers = async () => {
    for (let i = 0; i < 20 && timers.length; i++) { timers.shift().fn(); await settle(); }
  };
  return {
    el, log, send, timers, runTimers, statusReply: (value) => { reply.status = value; },
    disconnect: () => onDisconnect(), reply: (message) => onMessage(message),
    document, context,
    changed: async (keys, area = "local") => { onStorage(Object.fromEntries(keys.map((key) => [key, {}])), area); await settle(); },
  };
};

const state = (extra = {}) => ({ event: "state", text: "", bytes: 0, limit: 24576, sync: "off", conflict: false, ...extra });
const type = (el, value) => {
  el.memoText.value = value;
  el.memoText.fire("input");
};
const edits = (log) => log.posted.filter((m) => m.type === "edit");

describe("popup のメモ帳欄 (memo.js)", () => {
  describe("起動", () => {
    it("memo の port へ接続する", async () => {
      const { log } = await setup();
      assert.deepEqual(log.connects, ["vuora-memo"]);
    });

    it("接続したら現在の状態を status で尋ねる", async () => {
      const { log } = await setup();
      assert.equal(log.posted[0].type, "status");
    });

    it("status の応答が unreadable なら本文を空にして読み取り専用にする", async () => {
      const { el } = await setup({ statusReply: { ok: true, text: "secret", unreadable: true, sync: "off" } });
      assert.deepEqual([el.memoText.value, el.memoText.readOnly, el.memoSaveState.textContent], ["", true, "memoUnreadable"]);
    });
  });

  describe("最初の state を受け取るまで", () => {
    const statuses = (log) => log.posted.filter((m) => m.type === "status").length;

    it("応答が無い間は読み取り専用で、読込中と分かる印を付ける", async () => {
      const { el } = await setup({ statusReply: null });
      assert.deepEqual([el.memoText.readOnly, el.memoText.getAttribute("aria-busy")], [true, "true"]);
    });

    it("正常な応答で編集できるようになり、印を外す", async () => {
      const { el } = await setup();
      assert.deepEqual([el.memoText.readOnly, el.memoText.getAttribute("aria-busy")], [false, null]);
    });

    it("status が失敗したら読み取り専用のままエラーを表示する（依存の失敗）", async () => {
      const { el } = await setup({ statusReply: { ok: false, reason: "io" } });
      assert.deepEqual([el.memoText.readOnly, el.memoSaveState.textContent, el.memoText.getAttribute("aria-busy")],
        [true, "memoLoadError", null]);
    });

    it("state イベントが届けば編集できるようになる", async () => {
      const { el, send } = await setup({ statusReply: { ok: false } });
      await send(state({ text: "hello", bytes: 5 }));
      assert.deepEqual([el.memoText.readOnly, el.memoText.value], [false, "hello"]);
    });

    it("自動の再取得は間隔を空けて回数を限る（繰り返し）", async () => {
      const { log, timers, runTimers } = await setup({ statusReply: { ok: false } });
      assert.ok(timers[0].delay >= 1000);
      await runTimers();
      assert.equal(statuses(log), 4);
    });

    it("欄を操作すると再取得し、成功すれば編集できる", async () => {
      const { el, log, statusReply } = await setup({ statusReply: { ok: false } });
      statusReply({ ...EMPTY, text: "hello", bytes: 5 });
      el.memoText.fire("click");
      await settle();
      assert.deepEqual([statuses(log), el.memoText.readOnly, el.memoText.value, el.memoSaveState.textContent],
        [2, false, "hello", "memoSaved"]);
    });

    it("読み込めた後の操作では再取得しない", async () => {
      const { el, log } = await setup();
      el.memoText.fire("click");
      el.memoText.fire("focus");
      assert.equal(statuses(log), 1);
    });
  });

  describe("applyState（state イベント）", () => {
    it("本文を反映する", async () => {
      const { el, send } = await setup();
      await send(state({ text: "hello", bytes: 5 }));
      assert.equal(el.memoText.value, "hello");
    });

    it("使用量を bytes/limit で表示する", async () => {
      const { el, send } = await setup();
      await send(state({ text: "hello", bytes: 5 }));
      assert.equal(el.memoUsage.textContent, "memoUsage:5/24576");
    });

    it("保存状態を「保存済み」にする", async () => {
      const { el, send } = await setup();
      await send(state({ text: "hello", bytes: 5 }));
      assert.equal(el.memoSaveState.textContent, "memoSaved");
    });

    it("同期状態 ready を表示する", async () => {
      const { el, send } = await setup();
      await send(state({ sync: "ready" }));
      assert.equal(el.memoSyncState.textContent, "memoSyncReady");
    });

    it("未知の同期状態は off として表示する", async () => {
      const { el, send } = await setup();
      await send(state({ sync: "weird" }));
      assert.equal(el.memoSyncState.textContent, "memoSyncOff");
    });

    it("conflict が true なら競合帯を表示する", async () => {
      const { el, send } = await setup();
      await send(state({ conflict: true }));
      assert.equal(el.memoConflict.hidden, false);
    });

    it("conflict が false なら競合帯を隠す", async () => {
      const { el, send } = await setup();
      await send(state());
      assert.equal(el.memoConflict.hidden, true);
    });

    it("入力中の未保存の編集は、違う本文の state で上書きしない", async () => {
      const { el, send } = await setup();
      type(el, "typing");
      await send(state({ text: "old", bytes: 3 }));
      assert.equal(el.memoText.value, "typing");
    });

    it("入力中の本文と同じ本文の state が来たら、保存済みにする", async () => {
      const { el, send } = await setup();
      type(el, "typing");
      await send(state({ text: "typing", bytes: 6 }));
      assert.equal(el.memoSaveState.textContent, "memoSaved");
    });

    it("unreadable の state は本文を空にし、読み取り専用にする", async () => {
      const { el, send } = await setup();
      await send({ event: "state", text: "secret", unreadable: true, sync: "ready", conflict: false });
      assert.deepEqual([el.memoText.value, el.memoText.readOnly, el.memoSaveState.textContent, el.memoSyncState.textContent], ["", true, "memoUnreadable", "memoSyncReady"]);
    });

    it("unreadable の間は saved が来ても表示を変えない", async () => {
      const { el, send } = await setup();
      await send({ event: "state", text: "secret", unreadable: true, sync: "ready", conflict: false });
      await send({ event: "saved" });
      assert.equal(el.memoSaveState.textContent, "memoUnreadable");
    });

    for (const [unsaved, label] of [["failed", "memoSaveError"], ["saving", "memoSaving"]]) {
      it(`まだ書けていない本文（${unsaved}）は、保存済みと表示しない`, async () => {
        const { el, send } = await setup();
        await send(state({ text: "abc", unsaved }));
        assert.deepEqual([el.memoText.value, el.memoSaveState.textContent], ["abc", label]);
      });
    }

    it("まだ書けていない自分の編集は、同じ本文の state が来ても、別の本文で上書きさせない", async () => {
      const { el, send } = await setup();
      type(el, "mine");
      await send(state({ text: "mine", unsaved: "failed" }));
      await send(state({ text: "other" }));
      assert.equal(el.memoText.value, "mine");
    });

    it("カーソル位置だけを復元し、本文の長さで切り詰める", async () => {
      const { el, send } = await setup({ cursor: [3, 99], statusReply: { ok: false } });
      await send(state({ text: "abcde", bytes: 5 }));
      assert.deepEqual([el.memoText.selectionStart, el.memoText.selectionEnd], [3, 5]);
    });
  });

  describe("showConflict（競合帯の文言）", () => {
    const noteOf = (el) => {
      const note = makeElement();
      el.memoConflict.querySelector = (selector) => (selector === ".memo-note" ? note : null);
      return note;
    };

    it("origin が local ならこの PC の版を退避した文言", async () => {
      const { el, send } = await setup();
      const note = noteOf(el);
      await send(state({ conflict: true, conflictOrigin: "local" }));
      assert.equal(note.textContent, "memoConflictLocal");
    });

    it("origin が remote なら別 PC の版を退避した文言", async () => {
      const { el, send } = await setup();
      const note = noteOf(el);
      await send(state({ conflict: true, conflictOrigin: "remote" }));
      assert.equal(note.textContent, "memoConflict");
    });

    it("origin が mixed なら別 PC の版を退避した文言", async () => {
      const { el, send } = await setup();
      const note = noteOf(el);
      await send(state({ conflict: true, conflictOrigin: "mixed" }));
      assert.equal(note.textContent, "memoConflict");
    });

    it("origin が無ければ別 PC の版を退避した文言", async () => {
      const { el, send } = await setup();
      const note = noteOf(el);
      await send(state({ conflict: true }));
      assert.equal(note.textContent, "memoConflict");
    });
  });

  describe("入力（input）", () => {
    it("edit に本文を載せて送る", async () => {
      const { el, log } = await setup();
      type(el, "あい");
      assert.equal(edits(log).at(-1).text, "あい");
    });

    it("保存状態を「保存中」にする", async () => {
      const { el } = await setup();
      type(el, "あい");
      assert.equal(el.memoSaveState.textContent, "memoSaving");
    });

    it("使用量を UTF-8 のバイト数で表示する", async () => {
      const { el } = await setup();
      type(el, "あい");
      assert.equal(el.memoUsage.textContent, "memoUsage:6/24576");
    });

    it("改行と引用符は JSON のエスケープ分まで数える（4 文字で 6 バイト）", async () => {
      const { el, send } = await setup();
      await send(state({ limit: 5 }));
      type(el, 'a\n"b');
      assert.equal(el.memoUsage.textContent, "memoUsage:6/5");
    });

    it("上限を超えたら is-over を付ける", async () => {
      const { el, send } = await setup();
      const toggles = [];
      el.memoUsage.classList.toggle = (name, on) => toggles.push([name, on]);
      await send(state({ limit: 5 }));
      type(el, 'a\n"b');
      assert.deepEqual(toggles.at(-1), ["is-over", true]);
    });

    it("seq を編集ごとに 1 ずつ増やして送る", async () => {
      const { el, log } = await setup();
      type(el, "a");
      type(el, "ab");
      assert.deepEqual(edits(log).map((m) => m.seq), [1, 2]);
    });

    it("port に送れないときは保存エラーを表示する（依存の失敗）", async () => {
      const { el } = await setup({ connectFails: true });
      type(el, "x");
      assert.equal(el.memoSaveState.textContent, "memoSaveError");
    });

    it("keyup でカーソル位置だけを sessionStorage に保存する", async () => {
      const { el, log } = await setup();
      el.memoText.value = "secret";
      el.memoText.selectionStart = 2;
      el.memoText.selectionEnd = 4;
      el.memoText.fire("keyup");
      assert.equal(log.session.vuoraMemoCursor, "[2,4]");
    });

    it("sessionStorage に本文を保存しない", async () => {
      const { el, log } = await setup();
      el.memoText.value = "secret";
      el.memoText.fire("keyup");
      assert.equal(JSON.stringify(log.session).includes("secret"), false);
    });
  });

  describe("saved イベント", () => {
    it("最後に送った seq の通知で保存済みにする", async () => {
      const { el, send } = await setup();
      type(el, "typing");
      await send({ event: "saved", seq: 1 });
      assert.equal(el.memoSaveState.textContent, "memoSaved");
    });

    it("最後の seq の通知を受けると、以降の他端末の本文を受け入れる", async () => {
      const { el, send } = await setup();
      type(el, "typing");
      await send({ event: "saved", seq: 1 });
      await send(state({ text: "from another device", bytes: 19 }));
      assert.equal(el.memoText.value, "from another device");
    });

    it("古い seq の通知では保存中のままにする", async () => {
      const { el, send } = await setup();
      type(el, "a");
      type(el, "ab");
      await send({ event: "saved", seq: 1 });
      assert.equal(el.memoSaveState.textContent, "memoSaving");
    });

    it("古い seq の通知の後も、未保存の編集を他端末の本文から守る", async () => {
      const { el, send } = await setup();
      type(el, "a");
      type(el, "ab");
      await send({ event: "saved", seq: 1 });
      await send(state({ text: "other", bytes: 5 }));
      assert.equal(el.memoText.value, "ab");
    });

    it("最後の seq の通知で保存済みに戻る（古い通知の後）", async () => {
      const { el, send } = await setup();
      type(el, "a");
      type(el, "ab");
      await send({ event: "saved", seq: 1 });
      await send({ event: "saved", seq: 2 });
      assert.equal(el.memoSaveState.textContent, "memoSaved");
    });
  });

  describe("saveError イベント", () => {
    it("tooLarge は容量超過の文言を表示する", async () => {
      const { el, send } = await setup();
      await send({ event: "saveError", reason: "tooLarge" });
      assert.equal(el.memoSaveState.textContent, "memoTooLarge");
    });

    it("io は保存エラーの文言を表示する", async () => {
      const { el, send } = await setup();
      await send({ event: "saveError", reason: "io" });
      assert.equal(el.memoSaveState.textContent, "memoSaveError");
    });
  });

  describe("baseId の引き継ぎ", () => {
    it("最後に採用した state の baseId を edit に載せる", async () => {
      const { el, log, send } = await setup();
      await send(state({ text: "one", bytes: 3, baseId: "b1" }));
      type(el, "typing");
      assert.equal(edits(log).at(-1).baseId, "b1");
    });

    it("採用しなかった state の baseId は edit に載せない", async () => {
      const { el, log, send } = await setup();
      await send(state({ text: "one", bytes: 3, baseId: "b1" }));
      type(el, "typing");
      await send(state({ text: "other", bytes: 5, baseId: "b2" }));
      type(el, "typing more");
      assert.equal(edits(log).at(-1).baseId, "b1");
    });

    it("本文を採用した state の baseId は次の edit に載せる", async () => {
      const { el, log, send } = await setup();
      type(el, "typing");
      await send({ event: "saved", seq: 1 });
      await send(state({ text: "adopted", bytes: 7, baseId: "b3" }));
      type(el, "adopted!");
      assert.equal(edits(log).at(-1).baseId, "b3");
    });

    it("最後の seq に一致する saved の baseId を取り込む", async () => {
      const { el, log, send } = await setup();
      await send(state({ text: "one", bytes: 3, baseId: "b1" }));
      type(el, "a");
      await send({ event: "saved", seq: 1, baseId: "mine" });
      type(el, "ab");
      assert.equal(edits(log).at(-1).baseId, "mine");
    });

    it("古い seq の saved の baseId は取り込まない", async () => {
      const { el, log, send } = await setup();
      await send(state({ text: "one", bytes: 3, baseId: "b1" }));
      type(el, "a");
      type(el, "ab");
      await send({ event: "saved", seq: 1, baseId: "stale" });
      type(el, "abc");
      assert.equal(edits(log).at(-1).baseId, "b1");
    });
  });

  describe("rootId の引き継ぎ", () => {
    it("まだ書けていない本文を採用したら、その元の版を次の edit に載せる", async () => {
      const { el, log, send } = await setup();
      await send(state({ text: "one", unsaved: "failed", baseId: "e1", rootId: "v1" }));
      type(el, "one!");
      assert.deepEqual([edits(log).at(-1).baseId, edits(log).at(-1).rootId], ["e1", "v1"]);
    });

    it("古い seq の saved の版は、入力中の本文の元の版として載せる", async () => {
      const { el, log, send } = await setup();
      await send(state({ text: "one", baseId: "b1" }));
      type(el, "a");
      type(el, "ab");
      await send({ event: "saved", seq: 1, baseId: "v2" });
      type(el, "abc");
      assert.deepEqual([edits(log).at(-1).baseId, edits(log).at(-1).rootId], ["b1", "v2"]);
    });

    it("最後の seq の saved を受けたら、前の rootId を載せない", async () => {
      const { el, log, send } = await setup();
      await send(state({ text: "one", unsaved: "failed", baseId: "e1", rootId: "v1" }));
      type(el, "a");
      await send({ event: "saved", seq: 1, baseId: "v2" });
      type(el, "ab");
      assert.deepEqual([edits(log).at(-1).baseId, edits(log).at(-1).rootId], ["v2", undefined]);
    });
  });

  describe("port が切れた後の取り直し", () => {
    const statuses = (log) => log.posted.filter((m) => m.type === "status").length;

    it("保存内容の変更で 1 回だけ取り直して反映する", async () => {
      const { el, log, disconnect, changed, statusReply } = await setup();
      disconnect();
      statusReply({ ...EMPTY, text: "newer", bytes: 5 });
      await changed(["memoVault", "memoSyncStatus"]);
      assert.deepEqual([statuses(log), el.memoText.value], [2, "newer"]);
    });

    it("接続中は取り直さない", async () => {
      const { log, changed } = await setup();
      await changed(["memoVault"]);
      assert.equal(statuses(log), 1);
    });

    it("別の保存領域と無関係なキーでは取り直さない", async () => {
      const { log, disconnect, changed } = await setup();
      disconnect();
      await changed(["memoVault"], "sync");
      await changed(["loupeSize"]);
      assert.equal(statuses(log), 1);
    });

    it("入力中の本文は上書きしない", async () => {
      const { el, disconnect, changed, statusReply } = await setup();
      type(el, "typing");
      disconnect();
      statusReply({ ...EMPTY, text: "older", bytes: 5 });
      await changed(["memoVault"]);
      assert.equal(el.memoText.value, "typing");
    });
  });

  describe("再読込の保留（reloadPopup）", () => {
    const note = (el) => el.memoReloadNote.textContent;

    it("待機の表示は、panel の外の通知置き場にある", () => {
      const html = fs.readFileSync(path.join(__dirname, "../src/popup/popup.html"), "utf8");
      const dock = html.indexOf('<div class="toast-dock">');
      const note = html.indexOf('id="memoReloadNote"');
      const panels = html.slice(html.search(/<\w+[^>]*id="panelSettings"/), dock);
      const count = (pattern) => (panels.match(pattern) ?? []).length;
      assert.equal(count(/<(?:div|section)\b/g), count(/<\/(?:div|section)>/g), "設定の panel は通知置き場より前で閉じている");
      assert.ok(note > dock && note < html.indexOf('<div class="support-footer">'));
      assert.match(html, /<p id="memoReloadNote" class="reload-note" role="status"><\/p>/);
    });

    it("待ったかどうかを返す", async () => {
      const { el, context } = await setup();
      type(el, "a");
      assert.equal(context.reloadPopup(), true);
      const clean = await setup();
      assert.equal(clean.context.reloadPopup(), false);
    });

    it("入力中に読めない保管庫の state が来ても、本文と保留をそのままにしてエラーだけ出す", async () => {
      const { el, log, context, disconnect, changed, statusReply } = await setup();
      type(el, "typing");
      disconnect();
      context.reloadPopup();
      statusReply({ ...EMPTY, unreadable: true });
      await changed(["memoVault"]);
      assert.deepEqual([el.memoText.value, el.memoSaveState.textContent, log.reloads], ["typing", "memoUnreadable", 0]);
    });

    it("未読込なら即時に再読込する", async () => {
      const { log, context } = await setup({ statusReply: null });
      context.reloadPopup();
      assert.equal(log.reloads, 1);
    });

    it("編集が無ければ、控えを取ってすぐ再読込する", async () => {
      const { log, context } = await setup();
      const order = [];
      context.keepNgWordsDraft = () => order.push(["keep", log.reloads]);
      context.reloadPopup();
      assert.deepEqual([order, log.reloads], [[["keep", 0]], 1]);
    });

    it("控えを取らない指定が 1 件でもあれば取らない", async () => {
      const { el, log, context, send } = await setup();
      let copies = 0;
      context.keepNgWordsDraft = () => { copies++; };
      type(el, "a");
      context.reloadPopup({ keepDraft: false });
      context.reloadPopup();
      await send({ event: "saved", seq: 1 });
      assert.deepEqual([copies, log.reloads], [0, 1]);
    });

    it("控えに失敗しても再読込する", async () => {
      const { log, context } = await setup();
      context.keepNgWordsDraft = () => { throw new Error("denied"); };
      context.reloadPopup();
      assert.equal(log.reloads, 1);
    });

    it("保存待ちの間は待ち、保存されたら 1 回だけ再読込する", async () => {
      const { el, log, context, send } = await setup();
      type(el, "a");
      context.reloadPopup();
      context.reloadPopup();
      assert.deepEqual([log.reloads, note(el)], [0, "memoReloadWaiting"]);
      await send({ event: "saved", seq: 1 });
      await send(state({ text: "a", bytes: 1 }));
      assert.deepEqual([log.reloads, note(el), JSON.stringify(log.session).includes('"a"')], [1, "", false]);
    });

    for (const reason of ["tooLarge", "io"]) {
      it(`保存に失敗（${reason}）している間は待ち、直して保存できたら再読込する`, async () => {
        const { el, log, context, send } = await setup();
        type(el, "a");
        await send({ event: "saveError", reason });
        context.reloadPopup();
        assert.equal(log.reloads, 0);
        type(el, "b");
        await send({ event: "saved", seq: 2 });
        assert.equal(log.reloads, 1);
      });
    }

    it("port が切れて送信に失敗した本文がある間は待ち、取り直した本文が同じなら再読込する", async () => {
      const { el, log, context, disconnect, changed, statusReply } = await setup();
      type(el, "a");
      disconnect();
      context.reloadPopup();
      statusReply({ ...EMPTY, text: "other", bytes: 5 });
      await changed(["memoVault"]);
      assert.equal(log.reloads, 0);
    });
  });

  describe("resolveConflict（競合帯のボタン）", () => {
    it("処理中の disabled で失ったフォーカスは、帯が隠れたら本文欄へ移す", async () => {
      const { el, log, reply, document } = await setup();
      el.memoConflictAppend.focus();
      el.memoConflictAppend.fire("click");
      reply({ id: log.posted.at(-1).id, ok: true });
      await settle();
      assert.equal(document.activeElement, el.memoText);
    });

    it("帯が残るときは、押したボタンへフォーカスを戻す", async () => {
      const { el, log, send, reply, document } = await setup();
      await send(state({ conflict: true }));
      el.memoConflictAppend.focus();
      el.memoConflictAppend.fire("click");
      reply({ id: log.posted.at(-1).id, ok: false });
      await settle();
      assert.equal(document.activeElement, el.memoConflictAppend);
    });

    it("帯の中にフォーカスがあるまま別の操作で帯が消えたら、本文欄へ移す", async () => {
      const { el, send, document } = await setup();
      await send(state({ conflict: true }));
      el.memoConflictDiscard.focus();
      await send(state());
      assert.equal(document.activeElement, el.memoText);
    });

    it("別の popup が先に処理していたら、失敗と表示せず競合帯を隠す", async () => {
      const { el, log, reply } = await setup();
      el.memoConflict.hidden = false;
      const before = el.memoSaveState.textContent;
      el.memoConflictAppend.fire("click");
      reply({ id: log.posted.at(-1).id, ok: false, reason: "none" });
      await settle();
      assert.deepEqual([el.memoConflict.hidden, el.memoSaveState.textContent], [true, before]);
    });

    it("append を要求 ID つきで送る", async () => {
      const { el, log } = await setup();
      el.memoConflictAppend.fire("click");
      const { type: kind, action } = log.posted.at(-1);
      assert.deepEqual([kind, action], ["resolveConflict", "append"]);
    });

    it("応答を待つ間はボタンを無効にする", async () => {
      const { el } = await setup();
      el.memoConflictAppend.fire("click");
      assert.equal(el.memoConflictAppend.disabled, true);
    });

    it("成功したら競合帯を隠してボタンを戻す", async () => {
      const { el, log, reply } = await setup();
      el.memoConflict.hidden = false;
      el.memoConflictAppend.fire("click");
      reply({ id: log.posted.at(-1).id, ok: true });
      await settle();
      assert.deepEqual([el.memoConflict.hidden, el.memoConflictAppend.disabled], [true, false]);
    });

    it("成功しても退避が残っていれば競合帯を残す", async () => {
      const { el, log, reply } = await setup();
      el.memoConflict.hidden = false;
      el.memoConflictAppend.fire("click");
      reply({ id: log.posted.at(-1).id, ok: true, conflict: true, conflictOrigin: "local" });
      await settle();
      assert.equal(el.memoConflict.hidden, false);
    });

    it("上限超過の失敗は、上限を超えた旨を表示する", async () => {
      const { el, log, reply } = await setup();
      el.memoConflictAppend.fire("click");
      reply({ id: log.posted.at(-1).id, ok: false, reason: "tooLarge" });
      await settle();
      assert.equal(el.memoSaveState.textContent, "memoTooLarge");
    });

    it("discard は、表示中の退避の識別子を添えて送る", async () => {
      const { el, log, send } = await setup();
      await send(state({ conflict: true, conflictId: "c1" }));
      el.memoConflictDiscard.fire("click");
      assert.deepEqual([log.posted.at(-1).action, log.posted.at(-1).conflictId], ["discard", "c1"]);
    });

    it("失敗の応答では競合帯を残し、保存エラーを表示する（依存の失敗）", async () => {
      const { el, log, reply } = await setup();
      el.memoConflict.hidden = false;
      el.memoConflictDiscard.fire("click");
      reply({ id: log.posted.at(-1).id, ok: false });
      await settle();
      assert.deepEqual([el.memoConflict.hidden, el.memoSaveState.textContent], [false, "memoSaveError"]);
    });

    it("切断で待っていた要求は失敗し、競合帯を残す", async () => {
      const { el, disconnect } = await setup();
      el.memoConflict.hidden = false;
      el.memoConflictAppend.fire("click");
      disconnect();
      await settle();
      assert.equal(el.memoConflict.hidden, false);
    });

    it("切断後の次の操作で接続し直す（繰り返し）", async () => {
      const { el, log, disconnect } = await setup();
      el.memoConflictAppend.fire("click");
      disconnect();
      await settle();
      el.memoConflictAppend.fire("click");
      assert.equal(log.connects.length, 2);
    });
  });
});
