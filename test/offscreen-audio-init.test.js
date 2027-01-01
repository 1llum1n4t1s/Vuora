"use strict";
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { G, loadOffscreen, settle, STREAM_ID } = require("./_offscreen-harness");

const ENDED = { action: G.Offscreen.ACTION_VOLUME_STREAM_ENDED, tabId: 5 };

describe("createAudioState", () => {
  it("a capture request in the mandatory format", async () => {
    const h = loadOffscreen();
    await h.setGain();
    assert.deepStrictEqual(h.constraints, [
      { audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: STREAM_ID } }, video: false },
    ]);
  });

  it("a rejected capture request reports the first error without a second request", async () => {
    const h = loadOffscreen({ streamFails: true });
    const result = await h.setGain();
    assert.deepStrictEqual(result, { ok: false, error: "getUserMedia 1 failed" });
    assert.equal(h.constraints.length, 1);
    assert.deepStrictEqual(h.log, []);
    assert.equal(h.contexts.length, 0);
    assert.equal(h.activeCount(), 0);
  });

  it("a running context is used as it is", async () => {
    const h = loadOffscreen();
    const result = await h.setGain();
    assert.deepStrictEqual(result, { ok: true, gain: 100 });
    assert.deepStrictEqual(h.log, []);
    assert.equal(h.activeCount(), 1);
  });

  it("a suspended context is resumed", async () => {
    const h = loadOffscreen({ suspended: true });
    const result = await h.setGain();
    assert.deepStrictEqual(result, { ok: true, gain: 100 });
    assert.deepStrictEqual(h.log, ["ctx.resume"]);
  });

  it("a suspended context whose resume fails still registers the state", async () => {
    const h = loadOffscreen({ suspended: true, resumeFails: true });
    const result = await h.setGain();
    assert.deepStrictEqual(result, { ok: true, gain: 100 });
    assert.deepStrictEqual(h.warnings, ["[Vuora] AudioContext.resume() failed: resume failed"]);
    assert.equal(h.activeCount(), 1);
  });

  for (const failOn of ["createMediaStreamSource", "createDynamicsCompressor"]) {
    it(`${failOn} failing after the context exists releases track stop then ctx.close`, async () => {
      const h = loadOffscreen({ failOn });
      const result = await h.setGain();
      assert.deepStrictEqual(result, { ok: false, error: `${failOn} failed` });
      assert.deepStrictEqual(h.log, ["track.stop", "ctx.close"]);
      assert.equal(h.activeCount(), 0);
    });
  }

  it("a failing ctx.close does not hide the original error", async () => {
    const h = loadOffscreen({ failOn: "createGain", closeFails: true });
    const result = await h.setGain();
    assert.deepStrictEqual(result, { ok: false, error: "createGain failed" });
    assert.deepStrictEqual(h.log, ["track.stop", "ctx.close"]);
  });

  const closedOnceAfterStop = (log) => ({
    closes: log.filter((entry) => entry === "ctx.close").length,
    stoppedBeforeClose: log.indexOf("track.stop") < log.indexOf("ctx.close"),
  });

  it("a pagehide during init closes the context once", async () => {
    const h = loadOffscreen({ deferStream: true });
    const pending = h.setGainPending();
    h.pagehide();
    h.resolveStream();
    const result = await pending;
    assert.deepStrictEqual(result, { ok: false, error: "cleanup-during-init" });
    assert.deepStrictEqual(closedOnceAfterStop(h.log), { closes: 1, stoppedBeforeClose: true });
    assert.equal(h.activeCount(), 0);
  });

  it("a release-all during init closes the context once", async () => {
    const h = loadOffscreen({ deferStream: true });
    const pending = h.setGainPending();
    const releasing = h.command(G.Offscreen.ACTION_VOLUME_RELEASE_ALL);
    h.resolveStream();
    const result = await pending;
    await releasing;
    assert.deepStrictEqual(result, { ok: false, error: "release-all-during-init" });
    assert.deepStrictEqual(closedOnceAfterStop(h.log), { closes: 1, stoppedBeforeClose: true });
    assert.equal(h.activeCount(), 0);
  });

  it("a capture stream that is already inactive is disposed and reported", async () => {
    const h = loadOffscreen({ streamInactive: true });
    const result = await h.setGain();
    assert.deepStrictEqual(result, { ok: false, error: "capture-stream-ended-during-init" });
    assert.deepStrictEqual(closedOnceAfterStop(h.log), { closes: 1, stoppedBeforeClose: true });
    assert.deepStrictEqual(h.sentToBackground, [ENDED]);
    assert.equal(h.activeCount(), 0);
  });

  it("an ended track after init disposes the state and reports to the background", async () => {
    const h = loadOffscreen();
    await h.setGain();
    h.streams[0].endTrack();
    await settle();
    assert.deepStrictEqual(h.log, ["track.stop", "ctx.close"]);
    assert.deepStrictEqual(h.sentToBackground, [ENDED]);
    assert.equal(h.activeCount(), 0);
  });

  it("an inactive stream after init disposes the state and reports to the background", async () => {
    const h = loadOffscreen();
    await h.setGain();
    h.streams[0].endStream();
    await settle();
    assert.deepStrictEqual(h.log, ["track.stop", "ctx.close"]);
    assert.deepStrictEqual(h.sentToBackground, [ENDED]);
    assert.equal(h.activeCount(), 0);
  });
});

describe("volumeSetGain", () => {
  const rejected = (error) => ({ ok: false, error });

  describe("tab id", () => {
    it("tab id 0", async () => {
      const h = loadOffscreen();
      assert.deepStrictEqual(await h.setGain({ tabId: 0 }), rejected("invalid-tab-id"));
    });

    it("a fractional tab id", async () => {
      const h = loadOffscreen();
      assert.deepStrictEqual(await h.setGain({ tabId: 1.5 }), rejected("invalid-tab-id"));
    });

    it("tab id 1, the smallest valid id", async () => {
      const h = loadOffscreen();
      assert.deepStrictEqual(await h.setGain({ tabId: 1 }), { ok: true, gain: 100 });
    });
  });

  describe("stream id for a new capture", () => {
    it("a missing stream id", async () => {
      const h = loadOffscreen();
      assert.deepStrictEqual(await h.setGain({ streamId: undefined }), rejected("invalid-stream-id"));
      assert.deepStrictEqual(h.constraints, []);
    });

    it("a stream id that is not a string", async () => {
      const h = loadOffscreen();
      assert.deepStrictEqual(await h.setGain({ streamId: 12345 }), rejected("invalid-stream-id"));
    });

    it("a 3-character stream id", async () => {
      const h = loadOffscreen();
      assert.deepStrictEqual(await h.setGain({ streamId: "abc" }), rejected("invalid-stream-id"));
    });

    it("a 4-character stream id", async () => {
      const h = loadOffscreen();
      assert.deepStrictEqual(await h.setGain({ streamId: "abcd" }), { ok: true, gain: 100 });
    });

    it("a 1024-character stream id", async () => {
      const h = loadOffscreen();
      assert.deepStrictEqual(await h.setGain({ streamId: "a".repeat(1024) }), { ok: true, gain: 100 });
    });

    it("a 1025-character stream id", async () => {
      const h = loadOffscreen();
      assert.deepStrictEqual(await h.setGain({ streamId: "a".repeat(1025) }), rejected("invalid-stream-id"));
    });

    it("a stream id with a space", async () => {
      const h = loadOffscreen();
      assert.deepStrictEqual(await h.setGain({ streamId: "abcd efgh" }), rejected("invalid-stream-id"));
    });

    it("a stream id with a non-ASCII character", async () => {
      const h = loadOffscreen();
      assert.deepStrictEqual(await h.setGain({ streamId: "stream-あい" }), rejected("invalid-stream-id"));
    });
  });

  it("a release-all that is still running", async () => {
    const h = loadOffscreen();
    const releasing = h.command(G.Offscreen.ACTION_VOLUME_RELEASE_ALL);
    assert.deepStrictEqual(await h.setGain(), rejected("release-all-in-progress"));
    await releasing;
    assert.deepStrictEqual(h.constraints, []);
  });

  it("a second request for a tab that already has a state needs no stream id", async () => {
    const h = loadOffscreen();
    await h.setGain({ gain: 100 });
    const second = await h.setGain({ streamId: undefined, gain: 200 });
    assert.deepStrictEqual(second, { ok: true, gain: 200 });
    assert.equal(h.constraints.length, 1);
  });

  it("a request that arrives while the first init is pending shares it", async () => {
    const h = loadOffscreen({ deferStream: true });
    const first = h.setGainPending({ gain: 100 });
    const second = h.setGainPending({ streamId: undefined, gain: 150 });
    h.resolveStream();
    assert.deepStrictEqual(await first, { ok: true, gain: 100 });
    assert.deepStrictEqual(await second, { ok: true, gain: 150 });
    assert.equal(h.constraints.length, 1);
  });

  it("a request that arrives while the first init fails has no state to reuse", async () => {
    const h = loadOffscreen({ streamFails: true });
    const first = h.setGainPending();
    const second = h.setGainPending({ streamId: undefined });
    assert.deepStrictEqual(await first, { ok: false, error: "getUserMedia 1 failed" });
    assert.deepStrictEqual(await second, rejected("invalid-stream-id"));
  });

  it("a request waiting for a pending init is rejected when a release-all starts meanwhile", async () => {
    const h = loadOffscreen({ deferStream: true });
    const first = h.setGainPending();
    const second = h.setGainPending({ streamId: undefined });
    const releasing = h.command(G.Offscreen.ACTION_VOLUME_RELEASE_ALL);
    h.resolveStream();
    assert.deepStrictEqual(await first, rejected("release-all-during-init"));
    assert.deepStrictEqual(await second, rejected("release-all-in-progress"));
    await releasing;
    assert.deepStrictEqual(h.constraints.length, 1);
  });

  it("a state whose stream went inactive without an event is replaced by a new capture", async () => {
    const h = loadOffscreen();
    await h.setGain();
    h.streams[0].stream.active = false;
    const result = await h.setGain({ streamId: "second-stream-id" });
    assert.deepStrictEqual(result, { ok: true, gain: 100 });
    assert.deepStrictEqual(h.sentToBackground, [ENDED]);
    assert.deepStrictEqual(h.log, ["track.stop", "ctx.close"]);
    assert.equal(h.contexts.length, 2);
    assert.equal(h.activeCount(), 1);
  });

  it("a state whose stream went inactive without an event and no new stream id", async () => {
    const h = loadOffscreen();
    await h.setGain();
    h.streams[0].stream.active = false;
    assert.deepStrictEqual(await h.setGain({ streamId: undefined }), rejected("invalid-stream-id"));
    assert.equal(h.activeCount(), 0);
  });

  it("a gain above the maximum is clamped", async () => {
    const h = loadOffscreen();
    assert.deepStrictEqual(await h.setGain({ gain: 9999 }), { ok: true, gain: 300 });
  });
});
