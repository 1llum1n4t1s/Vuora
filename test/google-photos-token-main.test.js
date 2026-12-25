"use strict";
// MAIN world のリーダーは IIFE で何も公開しないため、postMessage の要求と応答だけで確かめる。
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "../src/content/google-photos-token-main.js"), "utf8");
const CHANNEL = "__cpa_google_photos_tokens_v1";
const ORIGIN = "https://photos.google.com";
const ID = "123e4567-e89b-42d3-a456-426614174000";

const load = ({ top = true, page } = {}) => {
  const listeners = [];
  const posted = [];
  const window = { location: { origin: ORIGIN }, WIZ_global_data: page, addEventListener: (type, fn) => listeners.push(fn), postMessage: (data, target) => posted.push([JSON.parse(data), target]) };
  window.window = window;
  window.top = top ? window : {};
  const context = vm.createContext(window);
  vm.runInContext(SOURCE, context);
  vm.runInContext(SOURCE, context);
  const self = vm.runInContext("window", context);
  const send = (data, event = {}) => { for (const fn of listeners) fn({ source: self, origin: ORIGIN, data: typeof data === "string" ? data : JSON.stringify(data), ...event }); };
  return { listeners, posted, send };
};
const request = (extra = {}) => ({ channel: CHANNEL, type: "request", id: ID, ...extra });

describe("google-photos-token-main", () => {
  it("answers a request once with the page's values, only to its own origin", () => {
    const h = load({ page: { SNlM0e: "at", FdrFJe: "sid", cfb2h: "bl", eptZe: "/_/X/", Dbw5Ud: 5 } });
    h.send(request());
    assert.deepEqual(h.posted, [[{ channel: CHANNEL, type: "tokens", id: ID, at: "at", sid: "sid", bl: "bl", path: "/_/X/", rapt: "" }, ORIGIN]]);
  });
  it("answers with empty values when the page has none", () => {
    const h = load();
    h.send(request());
    assert.equal(h.posted[0][0].at, "");
  });
  it("ignores anything that is not a well-formed request from this page", () => {
    const h = load({ page: {} });
    for (const data of ["{", request({ channel: "x" }), request({ type: "tokens" }), request({ id: "1" }), request({ pad: "x".repeat(600) })]) h.send(data);
    h.send(request(), { origin: "https://evil.example" });
    h.send(request(), { source: {} });
    assert.deepEqual(h.posted, []);
  });
  it("does nothing in a frame", () => {
    assert.equal(load({ top: false }).listeners.length, 0);
  });
});
