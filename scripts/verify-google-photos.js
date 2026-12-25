"use strict";
/* global chrome, document, getComputedStyle, innerWidth, innerHeight, window */

// VUORA_BROWSER_TEST_DIR に検証専用の未使用の絶対パスを指定して bun test ./scripts/verify-google-photos.js を実行。
// 実際の拡張を専用 Chrome プロファイルへ読み込み、photos.google.com への通信はすべて偽の応答に置き換える
// （実際の Google アカウントと写真には触れない）。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const puppeteer = require("puppeteer");
const sharp = require("sharp");

const ORIGIN = "https://photos.google.com";
const IMAGES = "https://lh3.googleusercontent.com/";
const day = (date) => new Date(2026, 0, date, 12).getTime();
/** 一覧の 1 行。scene は絵柄の番号。 */
const row = ({ key, scene, date = 5, width = 4000, height = 3000, favorite = false, video = false }) =>
  [key, [IMAGES + scene + "/" + key, width, height], day(date), "d-" + key, 0, day(date), null, null,
    { ...(favorite && { 163238866: [1] }), ...(video && { 76647426: [5000] }) }];
const LIBRARY = [
  { key: "original", scene: 1 }, { key: "copy", scene: 1 }, { key: "resized", scene: 1, width: 1000, height: 750 },
  { key: "favorite", scene: 2, favorite: true }, { key: "album", scene: 2 },
  { key: "alone", scene: 3, date: 20 }, { key: "video", scene: 3, date: 20, video: true },
];
const svg = (scene) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="128" height="96"><rect width="128" height="96" fill="#${["", "245", "a83", "ddd"][scene]}"/>
  <circle cx="${30 * scene}" cy="${20 * scene}" r="${34 - scene * 5}" fill="#${["", "fd8", "124", "803"][scene]}"/><path d="M0 ${90 - scene * 18}L128 ${20 + scene * 22}V96H0z" fill="#${["", "183", "eec", "058"][scene]}"/></svg>`);

test("Google フォトの整理: 起動 → 検索 → 確認 → 移動 → 復元", { timeout: 90000 }, async (t) => {
  const output = process.env.VUORA_BROWSER_TEST_DIR;
  assert.ok(output && path.isAbsolute(output), "VUORA_BROWSER_TEST_DIR に検証専用の絶対パスが必要です");
  assert.ok(!fs.existsSync(output), "検証には未使用のディレクトリを指定してください");
  for (let parent = path.dirname(output); ;) {
    assert.ok(!fs.lstatSync(parent).isSymbolicLink(), "リンクを経由する出力先は使用できません");
    const next = path.dirname(parent);
    if (next === parent) break;
    parent = next;
  }
  fs.mkdirSync(output);
  // Windows アカウントのロック防止（必須）: 起動前にシードする。理由は chrome-profile-seed.mjs を参照。
  (await import("./chrome-profile-seed.mjs")).seedChromeProfile(path.join(output, "profile"));
  const browser = await puppeteer.launch({
    headless: true,
    enableExtensions: [path.resolve(__dirname, "..")],
    userDataDir: path.join(output, "profile"),
    args: ["--no-first-run", "--disable-sync"],
  });
  t.after(() => browser.close());
  const target = await browser.waitForTarget((item) => item.type() === "service_worker" && item.url().startsWith("chrome-extension://"));
  const worker = await target.worker();
  const pictures = await Promise.all([1, 2, 3].map((scene) => sharp(svg(scene)).png().toBuffer()));

  const page = await browser.newPage();
  await page.setViewport({ width: 1200, height: 800 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  /** 見直しの途中でページを離れるときの確認。 */
  const prompts = [];
  page.on("dialog", (dialog) => { prompts.push(dialog.type()); void dialog.accept(); });
  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  /** 画面が替わってから、写真を動かすボタンが効き始めるまで（google-photos-cleanup.js の GUARD_MS より長く）。 */
  const GUARD_MS = 800;
  const calls = [];
  /** 指紋を作るための取得（表示用とは寸法の指定が違う）。 */
  const thumbs = [];
  /** 拡大表示のための取得。 */
  const larger = [];
  const answers = {
    lcxiM: () => [LIBRARY.map(row), null],
    Z5xsfc: () => [[["album-1"]], null],
    snAcKc: () => [null, [row({ key: "album", scene: 2 })], null],
    EWgK9e: ([[[keys]]]) => [[null, keys.map(([key]) => [key, [null, null, null, key === "resized" ? "small.jpg" : "IMG_1.jpg", null, null, null, null, null,
      { resized: 300000, copy: 1900000 }[key] ?? 2000000, [1, 2000000]]])]],
    EzwWhf: () => [null, null, null, null, null, null, [5 * 1024 ** 3, 15 * 1024 ** 3, 0, 2 * 1024 ** 3]],
    XwAOJf: () => [],
  };
  await page.setRequestInterception(true);
  page.on("request", (request) => {
    const url = request.url();
    if (url.startsWith(IMAGES)) {
      if (url.endsWith("=w128-h128")) thumbs.push(url);
      if (/=w\d{4,}-h\d+$/.test(url)) larger.push(url);
      request.respond({ status: 200, contentType: "image/png", body: pictures[Number(url.slice(IMAGES.length)[0]) - 1],
        headers: { "access-control-allow-origin": ORIGIN, "access-control-allow-credentials": "true" } });
    } else if (url.startsWith(ORIGIN + "/_/PhotosUi/data/batchexecute")) {
      const form = new URLSearchParams(request.postData());
      const [[[rpcid, args]]] = JSON.parse(form.get("f.req"));
      calls.push({ rpcid, args: JSON.parse(args), at: form.get("at") });
      request.respond({ status: 200, contentType: "application/json",
        body: ")]}'\n\n99\n" + JSON.stringify([["wrb.fr", rpcid, JSON.stringify(answers[rpcid](JSON.parse(args)))]]) + "\n" });
    } else if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      // 本物と同じく、スクリプトの実行元を制限した CSP の下でも動くことを確かめる。
      request.respond({ status: 200, contentType: "text/html",
        headers: { "content-security-policy": "script-src 'nonce-x'; require-trusted-types-for 'script'" },
        body: '<!doctype html><title>Photos</title><body><script nonce="x">window.WIZ_global_data={SNlM0e:"token",FdrFJe:"1",cfb2h:"b",eptZe:"/_/PhotosUi/"};window.pageKeys=[];document.addEventListener("keydown",e=>window.pageKeys.push(e.key))</script><main>photos</main></body>' });
    } else if (url.startsWith(new URL("/src/popup/fonts/", target.url()).href)) request.continue(); // 同梱の書体
    else request.respond({ status: 404, body: "" });
  });
  await page.goto(ORIGIN + "/", { waitUntil: "load" });

  const LAUNCHER = ".__cpa-gphotos-launcher";
  const labels = () => page.$$eval("dialog.__cpa-gphotos button", (els) => els.map((el) => el.textContent));
  const press = async (index) => { const buttons = await page.$$("dialog.__cpa-gphotos .__cpa-gphotos__actions button:not([hidden])"); await buttons.at(index).click(); };
  // 容量の表示が入るとボタンの位置がずれ、押し損ねるので、最初の画面では表示を待ってから押す。
  const homeReady = () => page.waitForSelector(".__cpa-gphotos__storage:not(:empty)");
  const setEnabled = (value) => worker.evaluate((v) => chrome.storage.local.set({ googlePhotosCleanupEnabled: v }), value);
  const databases = () => page.evaluate(async () => (await window.indexedDB.databases()).map((entry) => entry.name));
  const trashed = () => calls.filter((call) => call.rpcid === "XwAOJf").map((call) => call.args);
  const fits = () => page.$eval("dialog.__cpa-gphotos", (el) => {
    const r = el.getBoundingClientRect();
    const body = el.querySelector(".__cpa-gphotos__body");
    return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && body.scrollWidth <= body.clientWidth
      && [...el.querySelectorAll(".__cpa-gphotos__head, .__cpa-gphotos__footer")].every((part) => part.scrollWidth <= part.clientWidth);
  });
  /** 部品の枠と周りの面の明暗差（WCAG の比）。 */
  const contrast = (selector, prop, behind) => page.evaluate((a, name, b) => {
    const luminance = (value) => {
      const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
      canvas.fillStyle = value;
      canvas.fillRect(0, 0, 1, 1);
      const [red, green, blue] = [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3).map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    };
    const [x, y] = [[a, name], [b, "backgroundColor"]].map(([target, key]) => luminance(getComputedStyle(document.querySelector(target))[key]));
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  }, selector, prop, behind);
  /** Tab で一巡し、フォーカス中の部品が画面の外や固定した段の下に隠れないことを確かめる。 */
  const hiddenFocus = async (steps, back = false) => {
    const bad = [];
    for (let i = 0; i < steps; i++) {
      if (back) await page.keyboard.down("Shift");
      await page.keyboard.press("Tab");
      if (back) await page.keyboard.up("Shift");
      const found = await page.evaluate(() => {
        const node = document.activeElement;
        if (!node?.closest("dialog") || node.matches("dialog, input, .__cpa-gphotos__body")) return "";
        const box = node.getBoundingClientRect();
        const at = document.elementFromPoint(box.left + box.width / 2, Math.min(innerHeight - 1, box.top + (box.height > 120 ? box.height : Math.min(box.height, 24)) / 2)); // 本文より高いカードは、上端が題名の下に入っても中央が見えればよい
        return node === at || node.contains(at) ? "" : node.className + " " + node.textContent.slice(0, 30);
      });
      if (found) bad.push(found);
    }
    return bad;
  };

  await t.test("未設定では何も出さず、ON でボタンだけを出す", async () => {
    assert.equal(await page.$(LAUNCHER), null);
    await setEnabled(true);
    await page.waitForSelector(LAUNCHER);
    assert.deepEqual(calls, []);
  });

  await t.test("見た目が popup と同じ値になる（ライト・ダーク）", async () => {
    // popup の CSS を実際に読み、同じ役割の部品の計算済みの値を比べる。
    const popup = await browser.newPage();
    await popup.goto(new URL("/src/popup/popup.html", target.url()).href, { waitUntil: "load" });
    await popup.evaluate(() => {
      const box = document.createElement("div");
      box.innerHTML = '<button class="ghost-btn">a</button><button class="ghost-btn ghost-btn--danger">b</button><section class="memo">c</section><label class="fmt-chip"><input type="radio" checked><span class="fmt-chip-text">d</span></label>';
      box.id = "sample";
      document.querySelector(".popup-shell").append(box);
    });
    const read = (from, selectors) => from.evaluate((list) => list.map(([selector, ...props]) => {
      const style = getComputedStyle(document.querySelector(selector));
      return props.map((prop) => style[prop]);
    }), selectors);
    const face = ["backgroundColor", "color", "borderTopColor", "borderTopLeftRadius", "fontSize"];
    // 裏のタブでは描画待ちが進まない。
    await page.bringToFront();
    await page.click(LAUNCHER);
    await page.waitForSelector(".__cpa-gphotos__storage:not(:empty)");
    for (const scheme of ["light", "dark"]) {
      for (const from of [popup, page]) await from.emulateMediaFeatures([{ name: "prefers-color-scheme", value: scheme }, { name: "prefers-reduced-motion", value: "reduce" }]);
      assert.deepEqual(
        await read(page, [[".__cpa-gphotos", "backgroundColor", "color"], [".__cpa-gphotos__title", "color", "fontSize", "fontWeight", "borderBottomColor"],
          [".__cpa-gphotos__storage", "backgroundColor", "borderTopColor", "borderTopLeftRadius"], [".__cpa-gphotos__btn--plain", ...face], [".__cpa-gphotos__btn--primary", "backgroundColor", "borderTopColor"]]),
        await read(popup, [[".popup-shell", "backgroundColor", "color"], [".hdr-title", "color", "fontSize", "fontWeight"],
          [".memo", "backgroundColor", "borderTopColor", "borderTopLeftRadius"], ["#sample .ghost-btn", ...face], ["#sample .fmt-chip-text", "backgroundColor", "borderTopColor"]])
          .then(async (rows) => { rows[1].push((await read(popup, [[".hdr", "borderBottomColor"]]))[0][0]); return rows; }));
    }
    assert.equal(await page.evaluate(async () => { await document.fonts.ready; return [...document.fonts].filter((font) => font.family.includes("gphotos-plex") && font.status === "loaded").length > 0; }), true);
    assert.equal(await page.$eval("dialog.__cpa-gphotos", (el) => el.scrollWidth <= el.clientWidth), true);
    await popup.close();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector("dialog.__cpa-gphotos"));
  });

  await t.test("重複の検索: ほぼ同一だけを選び、確認の後にだけ移動する", async () => {
    await page.click(LAUNCHER);
    await page.waitForSelector("dialog.__cpa-gphotos[open]");
    await page.waitForFunction(() => /5.*2.*3/.test(document.querySelector(".__cpa-gphotos__storage")?.textContent));
    assert.equal(await fits(), true);
    await press(0);
    await page.waitForSelector(".__cpa-gphotos__group");
    for (const [viewWidth, viewHeight] of [[390, 844], [1200, 800]]) {
      await page.setViewport({ width: viewWidth, height: viewHeight });
      assert.equal(await fits(), true);
      assert.deepEqual(await hiddenFocus(30), []);
      assert.deepEqual(await hiddenFocus(30, true), []);
    }
    for (const [viewWidth, viewHeight] of [[640, 400], [390, 660]]) {
      await page.setViewport({ width: viewWidth, height: viewHeight });
      assert.ok(await page.$eval(".__cpa-gphotos__body", (el) => el.clientHeight) >= 80, viewWidth + "x" + viewHeight);
      // 使い方を畳めば、最初の組の見出しがスクロールせずに見える。
      assert.ok(await page.evaluate(() => {
        for (const each of document.querySelectorAll(".__cpa-gphotos__body details")) each.open = false;
        const body = document.querySelector(".__cpa-gphotos__body");
        body.scrollTop = 0;
        return document.querySelector(".__cpa-gphotos__group-title").getBoundingClientRect().bottom <= body.getBoundingClientRect().bottom;
      }), "最初の組 " + viewWidth + "x" + viewHeight);
      // 組をスクロールしても、見出しは本文の上端に残る。
      const [top, title] = await page.evaluate(() => {
        const body = document.querySelector(".__cpa-gphotos__body");
        const groups = [...document.querySelectorAll(".__cpa-gphotos__group")];
        const group = groups.sort((a, b) => b.offsetHeight - a.offsetHeight)[0];
        body.scrollTop += group.getBoundingClientRect().top - body.getBoundingClientRect().top + group.offsetHeight / 2;
        return [body.getBoundingClientRect().top, group.querySelector(".__cpa-gphotos__group-title").getBoundingClientRect().top];
      });
      assert.ok(Math.abs(title - top) <= 14, "見出し " + viewWidth + "x" + viewHeight + " " + (title - top));
    }
    // 指で操作する端末では、ボタンを 44px 以上にする。
    const small = () => page.$$eval("dialog.__cpa-gphotos button:not([hidden]), dialog.__cpa-gphotos a, dialog.__cpa-gphotos summary", (els) => els
      .filter((el) => el.checkVisibility() && el.getBoundingClientRect().height < 43.9 && !el.matches(".__cpa-gphotos__photo")).map((el) => el.className + el.textContent));
    // setViewport の hasTouch はページを読み込み直すので、端末の設定だけを切り替える。
    const session = await page.createCDPSession();
    const touch = (enabled) => session.send("Emulation.setTouchEmulationEnabled", { enabled });
    await page.setViewport({ width: 390, height: 844 });
    await touch(true);
    assert.equal(await page.evaluate(() => window.matchMedia("(pointer: coarse)").matches), true);
    assert.equal(await fits(), true);
    assert.deepEqual(await small(), []);
    await touch(false);
    await page.setViewport({ width: 1200, height: 800 });
    const cards = await page.$$eval(".__cpa-gphotos__group", (groups) => groups.map((group) => [...group.querySelectorAll(".__cpa-gphotos__photo")]
      .map((card) => [card.querySelector("img").src.split("/").at(-1).split("=")[0], card.getAttribute("aria-pressed")])));
    assert.equal(cards.length, 2);
    const byFirst = Object.fromEntries(cards.map((group) => [group.length, group]));
    assert.deepEqual(byFirst[2], [["favorite", "false"], ["album", "false"]]);
    assert.deepEqual(byFirst[3].map((card) => card[1]), ["false", "true", "false"]);
    assert.equal(byFirst[3][2][0], "resized");
    assert.equal(await fits(), true);
    await page.keyboard.press("#");
    assert.deepEqual(await page.evaluate(() => window.pageKeys), []);

    // 拡大表示: 左右が同じ場所・同じ倍率で動き、足りない分だけ大きい画像を読む。
    const sized = (size) => larger.filter((url) => url.endsWith("=w" + size + "-h" + size)).length;
    const transforms = () => page.$$eval(".__cpa-gphotos__large", (els) => els.map((el) => el.style.transform));
    const zoomed = async () => { const [a, b] = await transforms(); assert.equal(a, b); return Number(/scale\(([\d.]+)\)/.exec(a)[1]); };
    assert.deepEqual([sized(1600), sized(4000)], [0, 0]);
    await (await page.$$(".__cpa-gphotos__group"))[cards.findIndex((group) => group.length === 3)].$(".__cpa-gphotos__group-head button").then((button) => button.click());
    await page.waitForFunction(() => [...document.querySelectorAll(".__cpa-gphotos__large")].every((img) => img.src.includes("=w1") && img.naturalWidth > 0));
    assert.deepEqual([await zoomed(), sized(4000)], [1, 0]);
    // 組を移っても、操作欄の並びは動かない（続けて押したとき、隣の「残す」ボタンに当たらない）。フォーカスも失わない。
    const places = () => page.$$eval(".__cpa-gphotos__footer button", (els) => els.map((el) => { const r = el.getBoundingClientRect(); return [r.x, r.y]; }));
    const placed = await places();
    await page.keyboard.press("ArrowDown");
    assert.deepEqual(await places(), placed);
    assert.equal(await page.$eval(".__cpa-gphotos__footer button:disabled", (el) => el.textContent !== ""), true);
    await page.evaluate(() => [...document.querySelectorAll(".__cpa-gphotos__footer button")].slice(1, 3).find((el) => !el.disabled).focus());
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => document.activeElement.matches(".__cpa-gphotos__footer button:enabled")), true);
    assert.deepEqual(await places(), placed);
    while (await page.$$eval(".__cpa-gphotos__chip", (els) => els.length) !== 3) await page.keyboard.press("ArrowUp");
    // 通知が出ても、画像の枠は動かない。
    const frameBox = () => page.$eval(".__cpa-gphotos__frame", (el) => { const r = el.getBoundingClientRect(); return [r.top, r.height]; });
    const still = await frameBox();
    await page.$eval(".__cpa-gphotos__live", (el) => { el.textContent = "Everything is reviewed."; });
    assert.deepEqual(await frameBox(), still);
    await page.$eval(".__cpa-gphotos__live", (el) => { el.textContent = ""; });
    assert.equal(await fits(), true);
    const frames = await page.$$eval(".__cpa-gphotos__frame", (els) => els.map((el) => { const r = el.getBoundingClientRect(); return [r.width, r.height, r.x, r.y]; }));
    assert.ok(frames.every(([width, height]) => width > 500 && height > 250), JSON.stringify(frames));
    assert.deepEqual(frames[0].slice(1, 2).concat(frames[0][3]), frames[1].slice(1, 2).concat(frames[1][3]));
    assert.equal(await page.$eval(".__cpa-gphotos__body", (el) => el.scrollHeight <= el.clientHeight), true);
    const [width, height, x, y] = frames[0];
    await page.mouse.click(x + width * 0.75, y + height * 0.5);
    assert.ok(await zoomed() > 1);
    await page.waitForFunction(() => document.querySelector(".__cpa-gphotos__large").src.includes("=w4000-h4000"));
    const before = (await transforms())[0];
    await page.mouse.move(x + width / 2, y + height / 2);
    await page.mouse.down();
    await page.mouse.move(x + width / 2 + 60, y + height / 2, { steps: 3 });
    await page.mouse.up();
    assert.ok(await zoomed() > 1);
    assert.notEqual((await transforms())[0], before);
    // キーボードとボタンでも、拡大した場所を動かせる。
    for (const run of [async () => { await page.keyboard.down("Shift"); await page.keyboard.press("ArrowDown"); await page.keyboard.up("Shift"); },
      async () => (await page.$$(".__cpa-gphotos__pans button")).at(1).click()]) {
      const from = (await transforms())[0];
      await run();
      await zoomed();
      assert.notEqual((await transforms())[0], from);
    }
    await page.mouse.move(x + width / 2, y + height / 2);
    const level = await zoomed();
    await page.mouse.wheel({ deltaY: 100 });
    await page.waitForFunction((value) => Number(/scale\(([\d.]+)\)/.exec(document.querySelector(".__cpa-gphotos__large").style.transform)[1]) < value, {}, level);
    await page.keyboard.press("0");
    assert.equal(await zoomed(), 1);
    // 切り替えのスイッチは一覧の選択と同じものを指す。
    const switches = () => page.$$eval(".__cpa-gphotos__pane input", (els) => els.map((el) => el.checked));
    assert.deepEqual(await switches(), [false, true]);
    await page.keyboard.press("ArrowRight");
    assert.deepEqual(await switches(), [false, false]);
    await (await page.$$(".__cpa-gphotos__pane .__cpa-gphotos__check")).at(1).click();
    assert.deepEqual(await switches(), [false, true]);
    await page.keyboard.press("x");
    assert.deepEqual(await switches(), [false, false]);
    for (const [viewWidth, viewHeight] of [[360, 560], [390, 844]]) {
      await page.setViewport({ width: viewWidth, height: viewHeight });
      assert.equal(await fits(), true);
      assert.equal(new Set(await page.$$eval(".__cpa-gphotos__frame", (els) => els.map((el) => el.getBoundingClientRect().x))).size, 1);
      assert.ok(await page.$eval(".__cpa-gphotos__viewer-tools", (el) => el.getBoundingClientRect().height) < 50);
      assert.deepEqual(await hiddenFocus(20), []);
    }
    await touch(true);
    assert.equal(await fits(), true);
    assert.deepEqual(await small(), []);
    await touch(false);
    await page.setViewport({ width: 1200, height: 800 });
    // 押し続けた Esc は一覧に戻るだけで、画面は閉じない。
    await page.keyboard.down("Escape");
    await page.keyboard.down("Escape");
    await page.keyboard.down("Escape");
    await page.keyboard.up("Escape");
    await page.waitForSelector(".__cpa-gphotos__group");
    assert.equal(await page.$eval(".__cpa-gphotos", (el) => el.open), true);
    assert.equal(await page.evaluate(() => document.activeElement.classList.contains("__cpa-gphotos__group-title") && getComputedStyle(document.activeElement).boxShadow !== "none"), true);
    assert.deepEqual(await page.evaluate(() => window.pageKeys), []);
    // 二度押ししても、確認画面の同じ位置にあるボタンまでは押さない。
    const review = (await page.$$("dialog.__cpa-gphotos .__cpa-gphotos__actions button:not([hidden])")).at(-1);
    await review.click({ count: 2, delay: 40 });
    await page.waitForSelector(".__cpa-gphotos__samples");
    await sleep(300);
    assert.deepEqual(trashed(), []);
    await sleep(GUARD_MS);
    await press(-1);
    await page.waitForFunction(() => document.querySelector('.__cpa-gphotos__actions a[href$="/trash"]'));
    assert.deepEqual(trashed(), [[null, 1, ["d-" + byFirst[3][1][0]], 3]]);
    assert.equal((await labels()).some((label) => /reload/i.test(label)), false);
    await sleep(GUARD_MS);
    await (await page.$$("dialog.__cpa-gphotos .__cpa-gphotos__actions button"))[(await labels()).slice(1).findIndex((label) => /undo|元に戻す/i.test(label))].click();
    await page.waitForFunction(() => !document.querySelector("progress"));
    assert.deepEqual(trashed().at(-1), [null, 3, ["d-" + byFirst[3][1][0]], 2]);
  });

  await t.test("期間を指定した削除: 動画も対象になり、範囲外は含めない", async () => {
    // Esc は 1 段ずつ戻る（結果 → 一覧 → 最初の画面）。
    await page.keyboard.press("Escape");
    await page.waitForSelector(".__cpa-gphotos__group");
    await page.keyboard.press("Escape");
    await homeReady();
    await press(1);
    await page.waitForSelector(".__cpa-gphotos__fieldset");
    // 行を押すとスイッチが切り替わり、もう一度で戻る。
    const states = () => page.$$eval(".__cpa-gphotos__fieldset input", (els) => els.map((el) => el.checked));
    assert.deepEqual(await states(), [true, false, false, true, true]);
    for (const scheme of ["light", "dark"]) {
      await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: scheme }, { name: "prefers-reduced-motion", value: "reduce" }]);
      for (const selector of [".__cpa-gphotos__input", ".__cpa-gphotos__segment input:not(:checked) + span"]) assert.ok(await contrast(selector, "borderTopColor", ".__cpa-gphotos") >= 3, scheme + " " + selector);
    }
    await (await page.$$(".__cpa-gphotos__check")).at(1).click();
    await (await page.$$(".__cpa-gphotos__segment")).at(1).click();
    assert.deepEqual(await states(), [false, true, false, true, false]);
    await (await page.$$(".__cpa-gphotos__check")).at(1).click();
    await (await page.$$(".__cpa-gphotos__segment")).at(0).click();
    assert.equal(await fits(), true);
    // 期間の近道は日付を入れるだけで、検索は始めない。
    const listed = calls.length;
    await (await page.$$(".__cpa-gphotos__fieldset button")).at(0).click();
    const last = new Date().getFullYear() - 1;
    assert.deepEqual(await page.$$eval('.__cpa-gphotos__input[type="date"]', (els) => els.map((el) => el.value)), [last + "-01-01", last + "-12-31"]);
    assert.equal(calls.length, listed);
    // 入力途中の日付（月だけ）は「指定なし」と扱わず、読み取りにも進まない。
    const before = calls.length;
    const [, end] = await page.$$('.__cpa-gphotos__input[type="date"]');
    await page.$eval('.__cpa-gphotos__input[type="date"]', (el) => { el.value = "2026-01-01"; el.dispatchEvent(new Event("change")); });
    await end.evaluate((el) => { el.value = ""; el.dispatchEvent(new Event("change")); });
    await end.focus();
    await page.keyboard.type("1");
    assert.equal(await end.evaluate((el) => el.validity.badInput), true);
    await press(-1);
    assert.equal(calls.length, before);
    assert.equal(await end.evaluate((el) => el === document.activeElement && el.getAttribute("aria-invalid")), "true");
    const border = await contrast(".__cpa-gphotos__switch input + span", "borderTopColor", ".__cpa-gphotos__check");
    assert.ok(border >= 3, String(border));
    await end.evaluate((el) => { el.value = "2026-01-31"; el.dispatchEvent(new Event("change")); });
    await page.$eval('.__cpa-gphotos__input[type="date"]', (el) => { el.value = "2026-01-19"; el.dispatchEvent(new Event("change")); });
    await press(-1);
    await page.waitForSelector(".__cpa-gphotos__tile");
    assert.deepEqual(await page.$$eval(".__cpa-gphotos__tile-image", (els) => els.map((el) => el.src.split("/").at(-1).split("=")[0])), ["alone", "video"]);
    await page.click(".__cpa-gphotos__tile");
    assert.deepEqual(await page.$$eval(".__cpa-gphotos__tile", (els) => els.map((el) => el.getAttribute("aria-pressed"))), ["false", "true"]);
    assert.equal(await fits(), true);
  });

  await t.test("再読み込み後の検索は、保存した指紋を使ってサムネイルを取り直さない", async () => {
    assert.equal(new Set(thumbs).size, LIBRARY.length);
    thumbs.length = 0;
    assert.deepEqual(prompts, []);
    await page.reload({ waitUntil: "load" });
    assert.deepEqual(prompts, ["beforeunload"]);
    await page.waitForSelector(LAUNCHER);
    await page.click(LAUNCHER);
    await homeReady();
    await press(0);
    await page.waitForSelector(".__cpa-gphotos__group");
    assert.equal((await page.$$(".__cpa-gphotos__group")).length, 2);
    assert.equal(thumbs.length, 0);
    assert.deepEqual(await databases(), ["__cpa_google_photos"]);
  });

  await t.test("狭い画面でもはみ出さず、OFF で注入物をすべて外す", async () => {
    await page.setViewport({ width: 360, height: 560 });
    assert.equal(await fits(), true);
    await page.keyboard.press("Escape");
    await homeReady();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector("dialog.__cpa-gphotos"));
    await setEnabled(false);
    await page.waitForFunction(() => !document.querySelector('[class*="__cpa-gphotos"]') && document.fonts.size === 0);
    for (let i = 0; i < 50 && (await databases()).length > 0; i++) await new Promise((resolve) => { setTimeout(resolve, 100); });
    assert.deepEqual(await databases(), []);
    assert.equal(trashed().length, 2);
    assert.ok(calls.every((call) => call.at === "token"));
    assert.deepEqual(errors, []);
  });
});
