"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { createEnv, FakeImageElement, ID } = require("./_image-downloader-env.js");

const U1 = "https://p16-sign.tiktokcdn.com/1.jpg";
const U2 = "https://p16-sign.tiktokcdn.com/2.jpg";
const U3 = "https://p16-sign.tiktokcdn.com/3.jpg";
const WARN_PREFIX = "[Vuora] image download failed:";
const X_SRC = "https://pbs.twimg.com/media/ABC?format=jpg&name=small";
const X_JPG = "https://pbs.twimg.com/media/ABC?format=jpg&name=orig";
const X_PNG = "https://pbs.twimg.com/media/ABC?format=png&name=orig";
const imageBlob = (text, type = "image/jpeg") => new Blob([text], { type });
const warned = (env) => env.warnings.map(([prefix, error]) => [prefix, error.message]);
const anchors = (env) => env.body.children.filter((el) => el.tagName === "A");

/** 有効な TikTok の環境と、装飾済みの画像・ボタン。 */
const tiktok = (srcset = "") => {
  const env = createEnv();
  env.enable();
  const card = env.element("div", { attrs: { "data-e2e": "feed-item" } });
  card.rect = { left: 0, top: 0, width: 500, height: 300 };
  const img = env.image({ src: U1, parent: card });
  img.srcset = srcset;
  env.api.decorateImage(img);
  const button = card.children.find((el) => el.classList.contains(ID.BUTTON_CLASS));
  return { env, card, img, button };
};

/** 有効な X の環境。ボタンは画像の装飾を介さず用意する。 */
const xPhoto = () => {
  const env = createEnv({ site: "x" });
  env.enable();
  const img = env.image({ src: X_SRC, parent: env.element("div", { attrs: { "data-testid": "tweetPhoto" } }) });
  const button = env.element("button");
  return { env, img, button };
};

describe("image-downloader.js download", () => {
  describe("onDownloadClick", () => {
    it("downloads the highest-resolution candidate through a temporary link", async () => {
      const { env, img, button } = tiktok(`${U1} 320w, ${U2} 640w`);
      env.respondWith(U1, { blob: imageBlob(U1) });
      env.respondWith(U2, { blob: imageBlob(U2) });
      await env.api.onDownloadClick(button, img);
      const [link] = anchors(env);
      assert.deepStrictEqual(
        { blobText: await env.blobUrls[0].text(), href: link.href, clicks: link.clicks, hidden: link.style.display },
        { blobText: U2, href: "blob:test/1", clicks: 1, hidden: "none" }
      );
    });

    it("names the file after the site, a timestamp and the blob type", async () => {
      const { env, img, button } = tiktok();
      await env.api.onDownloadClick(button, img);
      assert.match(anchors(env)[0].download, /^tiktok_\d{8}_\d{6}\.jpg$/);
    });

    it("removes the temporary link and revokes the blob URL after 200 ms", async () => {
      const { env, img, button } = tiktok();
      await env.api.onDownloadClick(button, img);
      const cleanup = env.timers.filter((t) => t.ms === 200).at(-1);
      cleanup.fn();
      assert.deepStrictEqual({ links: anchors(env).length, revoked: env.revokedUrls }, { links: 0, revoked: ["blob:test/1"] });
    });

    const state = (button) => ({
      busy: button.classList.contains(ID.BUSY_CLASS),
      ariaDisabled: button.getAttribute("aria-disabled"),
      disabled: button.disabled,
    });

    it("marks the button busy with aria-disabled (never disabled, so focus stays) while in flight", async () => {
      const { env, img, button } = tiktok();
      const release = env.hold(U1);
      const pending = env.api.onDownloadClick(button, img);
      const during = state(button);
      release();
      await pending;
      assert.deepStrictEqual(
        { during, after: state(button) },
        {
          during: { busy: true, ariaDisabled: "true", disabled: undefined },
          after: { busy: false, ariaDisabled: null, disabled: undefined },
        }
      );
    });

    it("shows a failed state, announces it in a status region, and restores itself", async () => {
      const { env, img, button } = tiktok();
      env.chrome.i18n.getMessage = (key) => (key === "imageDownloadFailed" ? "FAILED-TEXT" : "");
      env.respondWith(U1, { ok: false, status: 500 });
      await env.api.onDownloadClick(button, img);
      const region = env.document.querySelector(".__cpa-img-dl-live");
      const failed = {
        cls: button.classList.contains("__cpa-img-dl-failed"),
        text: region.textContent,
        role: region.getAttribute("role"),
        live: region.getAttribute("aria-live"),
        icon: button.children[0].children[0].getAttribute("fill-rule"),
      };
      env.timers.filter((t) => t.ms === 3000).forEach((t) => t.fn());
      assert.deepStrictEqual(
        { failed, after: { cls: button.classList.contains("__cpa-img-dl-failed"), text: region.textContent, icon: button.children[0].children[0].getAttribute("fill-rule") } },
        { failed: { cls: true, text: "FAILED-TEXT", role: "status", live: "polite", icon: "evenodd" }, after: { cls: false, text: "", icon: null } }
      );
    });

    it("falls back to English for the failure message", async () => {
      const { env, img, button } = tiktok();
      env.respondWith(U1, { ok: false, status: 500 });
      await env.api.onDownloadClick(button, img);
      assert.equal(env.document.querySelector(".__cpa-img-dl-live").textContent, "Couldn't save the image");
    });

    it("fails visibly for an empty body", async () => {
      const { env, img, button } = tiktok();
      env.respondWith(U1, { blob: new Blob([]) });
      await env.api.onDownloadClick(button, img);
      assert.equal(button.classList.contains("__cpa-img-dl-failed"), true);
    });

    it("shows a brief done state after a successful download", async () => {
      const { env, img, button } = tiktok();
      await env.api.onDownloadClick(button, img);
      const done = button.classList.contains("__cpa-img-dl-done");
      env.timers.filter((t) => t.ms === 1500).at(-1).fn();
      assert.deepStrictEqual({ done, after: button.classList.contains("__cpa-img-dl-done") }, { done: true, after: false });
    });

    /** 同じ画像を、サイトが DOM ごと作り直した状態にする。 */
    const rebuild = (env, card, img, button) => {
      img.remove();
      button.remove();
      const next = env.image({ src: U1, parent: card });
      env.api.decorateImage(next);
      return { img: next, button: card.children.find((el) => el.classList.contains(ID.BUTTON_CLASS)) };
    };

    it("does not save the same image twice when the page rebuilds it mid-flight, and shows it as busy", async () => {
      const { env, card, img, button } = tiktok();
      const release = env.hold(U1);
      const first = env.api.onDownloadClick(button, img);
      const next = rebuild(env, card, img, button);
      const busy = next.button.classList.contains(ID.BUSY_CLASS);
      const second = env.api.onDownloadClick(next.button, next.img);
      release();
      await Promise.all([first, second]);
      assert.deepStrictEqual({ busy, fetches: env.fetchCalls.length, downloads: env.blobUrls.length }, { busy: true, fetches: 1, downloads: 1 });
    });

    it("shows the result on the button that now points at the image", async () => {
      const { env, card, img, button } = tiktok();
      const release = env.hold(U1);
      const pending = env.api.onDownloadClick(button, img);
      const next = rebuild(env, card, img, button);
      release();
      await pending;
      assert.deepStrictEqual(
        { busy: next.button.classList.contains(ID.BUSY_CLASS), done: next.button.classList.contains("__cpa-img-dl-done") },
        { busy: false, done: true }
      );
    });

    it("ignores a second click on the same image while one is in flight", async () => {
      const { env, img, button } = tiktok();
      const release = env.hold(U1);
      const first = env.api.onDownloadClick(button, img);
      const second = env.api.onDownloadClick(button, img);
      release();
      await Promise.all([first, second]);
      assert.deepStrictEqual({ fetches: env.fetchCalls.length, downloads: env.blobUrls.length }, { fetches: 1, downloads: 1 });
    });

    it("allows another click once the previous download finished", async () => {
      const { env, img, button } = tiktok();
      await env.api.onDownloadClick(button, img);
      await env.api.onDownloadClick(button, img);
      assert.equal(env.blobUrls.length, 2);
    });

    it("does nothing while the feature is off", async () => {
      const { env, img, button } = tiktok();
      env.disable();
      await env.api.onDownloadClick(button, img);
      assert.deepStrictEqual(
        { fetches: env.fetchCalls.length, busy: button.classList.contains(ID.BUSY_CLASS), disabled: button.disabled },
        { fetches: 0, busy: false, disabled: undefined }
      );
    });

    it("warns when the image has no source URL", async () => {
      const { env, img, button } = tiktok();
      img.currentSrc = "";
      img.src = "";
      await env.api.onDownloadClick(button, img);
      assert.deepStrictEqual({ warnings: warned(env), fetches: env.fetchCalls.length }, { warnings: [[WARN_PREFIX, "no source URL"]], fetches: 0 });
    });

    it("warns and downloads nothing when every candidate fails", async () => {
      const { env, img, button } = tiktok();
      env.respondWith(U1, { ok: false, status: 404 });
      await env.api.onDownloadClick(button, img);
      assert.deepStrictEqual({ warnings: warned(env), downloads: env.blobUrls.length }, { warnings: [[WARN_PREFIX, "all candidates failed"]], downloads: 0 });
    });

    it("does not fetch a URL outside the allowed CDN hosts", async () => {
      const { env, img, button } = tiktok();
      img.currentSrc = "https://evil.example/a.jpg";
      await env.api.onDownloadClick(button, img);
      assert.deepStrictEqual({ warnings: warned(env), fetches: env.fetchCalls.length }, { warnings: [[WARN_PREFIX, "all candidates failed"]], fetches: 0 });
    });

    it("clears the busy state and allows a retry after a failure", async () => {
      const { env, img, button } = tiktok();
      env.respondWith(U1, { ok: false, status: 500 });
      await env.api.onDownloadClick(button, img);
      env.respondWith(U1, { blob: imageBlob(U1) });
      await env.api.onDownloadClick(button, img);
      assert.deepStrictEqual({ busy: button.classList.contains(ID.BUSY_CLASS), downloads: env.blobUrls.length }, { busy: false, downloads: 1 });
    });

    it("stays silent and downloads nothing when the feature is turned off mid-flight", async () => {
      const { env, img, button } = tiktok();
      const release = env.hold(U1);
      const pending = env.api.onDownloadClick(button, img);
      env.disable();
      release();
      await pending;
      assert.deepStrictEqual(
        {
          warnings: env.warnings.length, downloads: env.blobUrls.length, busy: button.classList.contains(ID.BUSY_CLASS),
          result: button.classList.contains("__cpa-img-dl-failed") || button.classList.contains("__cpa-img-dl-done"),
        },
        { warnings: 0, downloads: 0, busy: false, result: false }
      );
    });

    it("removes the UI a previous content script left behind, before any setting is read", () => {
      let host;
      const env = createEnv({
        prepare: (body) => {
          host = new FakeImageElement("div");
          host.className = `${ID.HOST_CLASS} ${ID.HOST_POSITIONED_CLASS}`;
          const button = new FakeImageElement("button");
          button.className = ID.BUTTON_CLASS;
          host.append(button);
          body.append(host);
        },
      });
      assert.deepStrictEqual({ children: host.children.length, classes: host.className, reads: env.gets.length }, { children: 0, classes: "", reads: 0 });
    });

    it("drops a result that arrives after the feature was turned off", async () => {
      let hook = () => {};
      const SpyController = class extends AbortController {
        constructor() {
          super();
          const remove = this.signal.removeEventListener.bind(this.signal);
          this.signal.removeEventListener = (...args) => { hook(); return remove(...args); };
        }
      };
      const env = createEnv({ AbortControllerClass: SpyController });
      env.enable();
      const card = env.element("div", { attrs: { "data-e2e": "feed-item" } });
      const img = env.image({ src: U1, parent: card });
      env.api.decorateImage(img);
      hook = () => queueMicrotask(() => env.disable());
      await env.api.onDownloadClick(card.children.at(-1), img);
      assert.deepStrictEqual({ warnings: env.warnings.length, downloads: env.blobUrls.length }, { warnings: 0, downloads: 0 });
    });

    for (const type of ["", "application/octet-stream", "image/avif"]) {
      it(`accepts a TikTok "${type}" blob`, async () => {
        const { env, img, button } = tiktok();
        env.respondWith(U1, { blob: imageBlob(U1, type) });
        await env.api.onDownloadClick(button, img);
        assert.equal(env.blobUrls.length, 1);
      });
    }

    for (const type of ["text/html", "application/json", "video/mp4"]) {
      it(`rejects a TikTok "${type}" blob`, async () => {
        const { env, img, button } = tiktok();
        env.respondWith(U1, { blob: imageBlob(U1, type) });
        await env.api.onDownloadClick(button, img);
        assert.deepStrictEqual(
          { warnings: warned(env), downloads: env.blobUrls.length, failed: button.classList.contains("__cpa-img-dl-failed") },
          { warnings: [[WARN_PREFIX, "not an image"]], downloads: 0, failed: true }
        );
      });
    }

    it("clicking the button downloads that image's own URL", async () => {
      const env = createEnv();
      env.enable();
      const card = env.element("div", { attrs: { "data-e2e": "feed-item" } });
      card.rect = { left: 0, top: 0, width: 500, height: 300 };
      const first = env.image({ src: U1, parent: card, rect: { left: 10, top: 20, width: 200, height: 240 } });
      const second = env.image({ src: U2, parent: card, rect: { left: 260, top: 20, width: 200, height: 240 } });
      env.api.decorateImage(first);
      env.api.decorateImage(second);
      const buttons = card.children.filter((el) => el.classList.contains(ID.BUTTON_CLASS));
      buttons[0].click();
      await env.flush();
      buttons[1].click();
      await env.flush();
      assert.deepStrictEqual(env.fetchCalls.map((c) => c.url), [U1, U2]);
    });

    describe("on X", () => {
      it("downloads the original and stops after the first success", async () => {
        const { env, img, button } = xPhoto();
        await env.api.onDownloadClick(button, img);
        assert.deepStrictEqual({ fetched: env.fetchCalls.map((c) => c.url), downloads: env.blobUrls.length }, { fetched: [X_JPG], downloads: 1 });
      });

      it("tries the next format when the original is missing", async () => {
        const { env, img, button } = xPhoto();
        env.respondWith(X_JPG, { ok: false, status: 404 });
        env.respondWith(X_PNG, { blob: imageBlob(X_PNG, "image/png") });
        await env.api.onDownloadClick(button, img);
        assert.deepStrictEqual(
          { fetched: env.fetchCalls.map((c) => c.url), name: anchors(env)[0].download.replace(/_\d{8}_\d{6}/, "") },
          { fetched: [X_JPG, X_PNG], name: "x.png" }
        );
      });

      it("warns when no format is available", async () => {
        const { env, img, button } = xPhoto();
        env.respondWith(X_JPG, { ok: false, status: 404 });
        env.respondWith(X_PNG, { ok: false, status: 404 });
        await env.api.onDownloadClick(button, img);
        assert.deepStrictEqual({ warnings: warned(env), downloads: env.blobUrls.length }, { warnings: [[WARN_PREFIX, "all candidates failed"]], downloads: 0 });
      });

      const typedBlob = (type) => ({ type, size: 1 });

      for (const type of ["image/jpeg", "image/png", "image/webp", "IMAGE/PNG"]) {
        it(`accepts a ${type} blob`, async () => {
          const { env, img, button } = xPhoto();
          env.respondWith(X_JPG, { blob: typedBlob(type) });
          await env.api.onDownloadClick(button, img);
          assert.equal(env.blobUrls.length, 1);
        });
      }

      for (const type of ["image/gif", "text/html", ""]) {
        it(`rejects a "${type}" blob as not an X image`, async () => {
          const { env, img, button } = xPhoto();
          env.respondWith(X_JPG, { blob: typedBlob(type) });
          await env.api.onDownloadClick(button, img);
          assert.deepStrictEqual({ warnings: warned(env), downloads: env.blobUrls.length }, { warnings: [[WARN_PREFIX, "not an X image"]], downloads: 0 });
        });
      }

      it("warns when the image is not an X post photo", async () => {
        const { env, img, button } = xPhoto();
        img.currentSrc = "https://example.com/a.jpg";
        img.src = "https://example.com/a.jpg";
        await env.api.onDownloadClick(button, img);
        assert.deepStrictEqual({ warnings: warned(env), fetches: env.fetchCalls.length }, { warnings: [[WARN_PREFIX, "no source URL"]], fetches: 0 });
      });
    });
  });

  describe("fetchFirstAvailable", () => {
    const setup = () => { const { env } = tiktok(); env.fetchCalls.length = 0; return env; };
    const text = async (result) => result.blob.text();

    it("returns null without fetching for an empty list", async () => {
      const env = setup();
      assert.deepStrictEqual({ result: await env.api.fetchFirstAvailable([], null), fetches: env.fetchCalls.length }, { result: null, fetches: 0 });
    });

    it("returns null without fetching when no URL is allowed", async () => {
      const env = setup();
      assert.deepStrictEqual(
        { result: await env.api.fetchFirstAvailable(["", null, "https://evil.example/x.jpg"], null), fetches: env.fetchCalls.length },
        { result: null, fetches: 0 }
      );
    });

    it("fetches only the allowed URLs", async () => {
      const env = setup();
      await env.api.fetchFirstAvailable(["", "https://evil.example/x.jpg", U1], null);
      assert.deepStrictEqual(env.fetchCalls.map((c) => c.url), [U1]);
    });

    it("fetches without credentials, referrer or redirects, with a 10 second timeout", async () => {
      const env = setup();
      await env.api.fetchFirstAvailable([U1], null);
      const { signal, ...options } = env.fetchCalls[0].options;
      assert.deepStrictEqual(
        { options, hasSignal: signal instanceof AbortSignal, timeouts: env.timeoutDurations.slice(-1) },
        { options: { credentials: "omit", referrerPolicy: "no-referrer", redirect: "manual" }, hasSignal: true, timeouts: [10_000] }
      );
    });

    it("starts every candidate at once", () => {
      const env = setup();
      env.api.fetchFirstAvailable([U1, U2, U3], null);
      assert.deepStrictEqual(env.fetchCalls.map((c) => c.url), [U1, U2, U3]);
    });

    it("returns the blob of a single success", async () => {
      const env = setup();
      assert.equal(await text(await env.api.fetchFirstAvailable([U1], null)), U1);
    });

    it("waits for a higher-priority candidate even when a lower one answers first", async () => {
      const env = setup();
      const release = env.hold(U1);
      let settled = false;
      const pending = env.api.fetchFirstAvailable([U1, U2], null).then((result) => { settled = true; return result; });
      await env.flush();
      const before = settled;
      release();
      assert.deepStrictEqual({ before, winner: await text(await pending) }, { before: false, winner: U1 });
    });

    it("falls back to the next candidate when the first fails", async () => {
      const env = setup();
      env.respondWith(U1, { ok: false, status: 404 });
      assert.equal(await text(await env.api.fetchFirstAvailable([U1, U2], null)), U2);
    });

    it("aborts lower-priority fetches once a higher one succeeded", async () => {
      const env = setup();
      const release = env.hold(U1);
      const pending = env.api.fetchFirstAvailable([U1, U2, U3], null);
      await env.flush();
      const before = env.fetchCalls.map((c) => c.options.signal.aborted);
      release();
      await pending;
      assert.deepStrictEqual({ before, after: env.fetchCalls.map((c) => c.options.signal.aborted) }, { before: [false, false, true], after: [false, true, true] });
    });

    it("returns null when every candidate fails", async () => {
      const env = setup();
      env.respondWith(U1, { ok: false, status: 500 });
      env.respondWith(U2, { ok: false, status: 500 });
      assert.equal(await env.api.fetchFirstAvailable([U1, U2], null), null);
    });

    it("skips a redirect response", async () => {
      const env = setup();
      env.respondWith(U1, { type: "opaqueredirect", ok: false, status: 0 });
      assert.equal(await text(await env.api.fetchFirstAvailable([U1, U2], null)), U2);
    });

    it("skips an empty blob", async () => {
      const env = setup();
      env.respondWith(U1, { blob: new Blob([]) });
      assert.equal(await text(await env.api.fetchFirstAvailable([U1, U2], null)), U2);
    });

    it("skips a response without a blob", async () => {
      const env = setup();
      env.respondWith(U1, { blob: null });
      assert.equal(await text(await env.api.fetchFirstAvailable([U1, U2], null)), U2);
    });

    it("skips a network failure", async () => {
      const env = setup();
      env.respondWith(U1, { error: new Error("network down") });
      assert.equal(await text(await env.api.fetchFirstAvailable([U1, U2], null)), U2);
    });

    it("rejects with an AbortError without fetching when the signal is already aborted", async () => {
      const env = setup();
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(env.api.fetchFirstAvailable([U1], controller.signal), { name: "AbortError" });
      assert.equal(env.fetchCalls.length, 0);
    });

    it("rejects with an AbortError and aborts every fetch when the signal aborts mid-flight", async () => {
      const env = setup();
      const controller = new AbortController();
      env.hold(U1);
      env.hold(U2);
      const pending = env.api.fetchFirstAvailable([U1, U2], controller.signal);
      controller.abort();
      await assert.rejects(pending, { name: "AbortError" });
      assert.deepStrictEqual(env.fetchCalls.map((c) => c.options.signal.aborted), [true, true]);
    });

    it("passes the caller's abort into each fetch signal", async () => {
      const env = setup();
      const controller = new AbortController();
      env.hold(U1);
      env.api.fetchFirstAvailable([U1], controller.signal).catch(() => {});
      controller.abort();
      assert.equal(env.fetchCalls[0].options.signal.aborted, true);
    });
  });
});
