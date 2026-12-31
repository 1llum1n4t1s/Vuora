"use strict";

// X の動画の保存ボタン。投稿者が許可した動画だけに出し、取得は X の動画 CDN の MP4 に限る。
// ページ側リーダーの応答はテストが届ける。リーダー自体は x-media-expand.test.js、実ページの表示は未検証。

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { createEnv, ID, flushPromises } = require("./_image-downloader-env.js");

const POSTER = "/amplify_video_thumb/12/img/AbC_1";
const MP4 = "https://video.twimg.com/amplify_video/12/vid/avc1/1080x1920/Xy-z_1.mp4?tag=29";

/** 有効な X の環境と動画 1 本。 */
const setup = ({ attrs = {}, poster = `https://pbs.twimg.com${POSTER}.jpg`, width = 500 } = {}) => {
  const env = createEnv({ site: "x" });
  env.enable();
  const frame = env.element("div", { attrs: { "data-testid": "tweetPhoto", ...attrs } });
  const player = env.element("div", { attrs: { "data-testid": "videoPlayer" }, parent: frame });
  frame.rect = player.rect = { left: 0, top: 0, width, height: width / 2 };
  const video = env.element("video", { parent: player });
  video.poster = poster;
  env.api.scanAllImages();
  const button = () => frame.children.find((el) => el.classList.contains(ID.BUTTON_CLASS));
  const answer = (videos, event) => { env.reply({ videos }, event); env.api.scanAllImages(); };
  return { env, frame, player, video, button, answer };
};
const links = (env) => env.body.children.filter((el) => el.tagName === "A");

describe("the download button on X videos", () => {
  it("asks the page about the video and appears once downloads are allowed", () => {
    const { env, button, answer } = setup();
    const before = button();
    answer({ [POSTER]: MP4 });
    assert.deepEqual([before, env.posted.map((m) => [m.type, m.posters]), button().title], [undefined, [["videos-request", [POSTER]]], "Download video"]);
  });

  it("does not appear, or ask again, when downloads are not allowed", () => {
    const { env, button, answer } = setup();
    answer({ [POSTER]: "" });
    assert.deepEqual([button(), env.posted.length], [undefined, 1]);
  });

  it("asks at most three times about a video the page does not know", () => {
    const { env, button, answer } = setup();
    for (let i = 0; i < 5; i++) answer({});
    assert.deepEqual([button(), env.posted.length], [undefined, 3]);
  });

  for (const [name, url] of [
    ["another host", "https://evil.example/amplify_video/12/vid/avc1/1x1/a.mp4"],
    ["a playlist", "https://video.twimg.com/amplify_video/12/pl/a.m3u8"],
  ]) it(`ignores a URL of ${name}`, () => {
    const { button, answer } = setup();
    answer({ [POSTER]: url });
    assert.equal(button(), undefined);
  });

  it("ignores an answer from another origin", () => {
    const { button, answer } = setup();
    answer({ [POSTER]: MP4 }, { origin: "https://evil.example" });
    assert.equal(button(), undefined);
  });

  for (const [name, options] of [["inside a quoted post link", { attrs: { role: "link" } }], ["when the video is small", { width: 120 }]]) {
    it(`does not appear ${name}`, () => {
      const { button, answer } = setup(options);
      answer({ [POSTER]: MP4 });
      assert.equal(button(), undefined);
    });
  }

  it("goes away when the player is reused for another video", () => {
    const { env, video, button, answer } = setup();
    answer({ [POSTER]: MP4 });
    video.poster = "https://pbs.twimg.com/media/OTHER.jpg";
    env.api.scanAllImages();
    assert.equal(button(), undefined);
  });

  it("goes away when the feature is turned off", () => {
    const { env, button, answer } = setup();
    answer({ [POSTER]: MP4 });
    env.disable();
    assert.equal(button(), undefined);
  });

  it("replaces the image button on a poster that is an ordinary image", () => {
    const { env, frame, player, answer } = setup({ poster: "https://pbs.twimg.com/media/P1.jpg" });
    env.image({ src: "https://pbs.twimg.com/media/P1.jpg", parent: player });
    answer({ "/media/P1": MP4 });
    assert.deepEqual(frame.querySelectorAll(`.${ID.BUTTON_CLASS}`).map((el) => el.title), ["Download video"]);
  });

  it("saves the MP4 without cookies or a referrer", async () => {
    const { env, button, answer } = setup();
    answer({ [POSTER]: MP4 });
    env.respondWith(MP4, { blob: new Blob(["movie"], { type: "video/mp4" }) });
    button().click();
    await flushPromises();
    const [{ url, options }] = env.fetchCalls;
    assert.match(links(env)[0].download, /^x_\d{8}_\d{6}\.mp4$/);
    assert.deepEqual(
      [url, options.credentials, options.referrerPolicy, options.redirect, await env.blobUrls[0].text()],
      [MP4, "omit", "no-referrer", "manual", "movie"]
    );
  });

  for (const [name, response] of [
    ["the server refuses", { ok: false, status: 403, blob: new Blob(["x"], { type: "video/mp4" }) }],
    ["the answer is not a video", { blob: new Blob(["x"], { type: "text/html" }) }],
    ["the file is empty", { blob: new Blob([], { type: "video/mp4" }) }],
  ]) it(`saves nothing and says so when ${name}`, async () => {
    const { env, button, answer } = setup();
    answer({ [POSTER]: MP4 });
    env.respondWith(MP4, response);
    button().click();
    await flushPromises();
    assert.deepEqual([links(env).length, env.document.querySelector(".__cpa-img-dl-live").textContent], [0, "Couldn't save the video"]);
  });

  const OTHER = MP4.replace("Xy-z_1", "Other");
  const movie = (text) => ({ blob: new Blob([text], { type: "video/mp4" }) });
  const isBusy = (button) => button.classList.contains(ID.BUSY_CLASS);

  it("can save the next video while the previous one of a reused player is still loading", async () => {
    const { env, video, button, answer } = setup();
    answer({ [POSTER]: MP4 });
    env.respondWith(OTHER, movie("other"));
    env.hold(MP4);
    button().click();
    video.poster = "https://pbs.twimg.com/media/OTHER.jpg";
    env.api.scanAllImages();
    answer({ "/media/OTHER": OTHER });
    const busy = isBusy(button());
    button().click();
    await flushPromises();
    assert.deepEqual([busy, env.fetchCalls.map((call) => call.url), await env.blobUrls[0].text()], [false, [MP4, OTHER], "other"]);
  });

  it("keeps showing progress and the result on a button rebuilt while loading", async () => {
    const { env, button, answer } = setup();
    answer({ [POSTER]: MP4 });
    env.respondWith(MP4, movie("movie"));
    const release = env.hold(MP4);
    button().click();
    button().remove();
    env.api.scanAllImages();
    const busy = isBusy(button());
    button().click();
    release();
    await flushPromises();
    assert.deepEqual([busy, env.fetchCalls.length, isBusy(button()), button().classList.contains("__cpa-img-dl-done")], [true, 1, false, true]);
  });

  it("does not save the previous video when the player has just moved on", async () => {
    const { env, video, button, answer } = setup();
    answer({ [POSTER]: MP4 });
    video.poster = "https://pbs.twimg.com/media/OTHER.jpg";
    button().click();
    await flushPromises();
    assert.equal(env.fetchCalls.length, 0);
  });

  it("announces a failure once the player has left the page", async () => {
    const { env, video, button, answer } = setup();
    answer({ [POSTER]: MP4 });
    env.respondWith(MP4, { ok: false, status: 403, ...movie("x") });
    const release = env.hold(MP4);
    button().click();
    video.remove();
    env.api.scanAllImages();
    release();
    await flushPromises();
    assert.equal(env.document.querySelector(".__cpa-img-dl-live").textContent, "Couldn't save the video");
  });

  it("saves the same video after only its cover changed", async () => {
    const { env, video, button, answer } = setup();
    answer({ [POSTER]: MP4 });
    env.respondWith(MP4, movie("movie"));
    video.poster = "https://pbs.twimg.com/media/OTHER.jpg";
    env.api.scanAllImages();
    answer({ "/media/OTHER": MP4 });
    video.poster = `https://pbs.twimg.com${POSTER}.jpg`;
    env.api.scanAllImages();
    button().click();
    await flushPromises();
    assert.equal(env.fetchCalls.length, 1);
  });

  it("closes the connection of a refused answer", async () => {
    const { env, button, answer } = setup();
    answer({ [POSTER]: MP4 });
    env.respondWith(MP4, { ok: false, status: 403, ...movie("x") });
    button().click();
    await flushPromises();
    assert.equal(env.fetchCalls[0].options.signal.aborted, true);
  });

  it("saves nothing when turned off while loading", async () => {
    const { env, button, answer } = setup();
    answer({ [POSTER]: MP4 });
    env.respondWith(MP4, { blob: new Blob(["movie"], { type: "video/mp4" }) });
    const release = env.hold(MP4);
    button().click();
    env.disable();
    release();
    await flushPromises();
    assert.equal(links(env).length, 0);
  });
});
