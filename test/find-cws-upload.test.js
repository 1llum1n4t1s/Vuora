"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { findUpload } = require("../scripts/find-cws-upload.cjs");

const STEP = "Chrome Web Store にアップロード（下書き）";
const TARGET = { sha: "a".repeat(40), ref: "v1.2.3" };
const OTHER = { sha: "b".repeat(40), ref: "v1.2.4" };

const upload = (conclusion, hour, attempt = 1) => ({
  run_attempt: attempt,
  steps: [{ name: STEP, conclusion, started_at: `2026-01-01T${String(hour).padStart(2, "0")}:00:00Z` }],
});
const run = (id, source, ...jobs) => ({ id, source, jobs });

const find = (...runs) => findUpload({
  repository: "o/r",
  step: STEP,
  ...TARGET,
  api: (url) => {
    if (url === "repos/o/r/actions/workflows/publish.yml/runs?per_page=30") {
      return { workflow_runs: runs.map((r) => ({ id: r.id, head_sha: r.source.sha, head_branch: r.source.ref })) };
    }
    const [, id] = url.match(/^repos\/o\/r\/actions\/runs\/(\d+)\/jobs\?filter=all&per_page=100$/);
    const { jobs } = runs.find((r) => r.id === Number(id));
    return { total_count: jobs.length, jobs };
  },
});

describe("find-cws-upload", () => {
  it("成功だけなら、その run を返す", () => {
    assert.equal(find(run(1, TARGET, upload("success", 1))).run, 1);
  });

  for (const conclusion of ["failure", "cancelled", null]) {
    it(`成功より後に別の版の結果不明 (${conclusion}) があれば停止し、上げ直しを案内する`, () => {
      assert.throws(() => find(run(2, OTHER, upload(conclusion, 2)), run(1, TARGET, upload("success", 1))),
        /結果が不明.*gh workflow run publish\.yml/);
    });
  }

  it("同じ commit でもタグが違う結果不明は停止する", () => {
    assert.throws(() => find(run(2, { ...TARGET, ref: "v9.9.9" }, upload("failure", 2)), run(1, TARGET, upload("success", 1))), /結果が不明/);
  });

  it("同じ commit・同じタグの失敗は通す", () => {
    assert.equal(find(run(2, TARGET, upload("failure", 2)), run(1, TARGET, upload("success", 1))).run, 1);
  });

  it("skipped は無視する", () => {
    assert.equal(find(run(2, OTHER, upload("skipped", 2)), run(1, TARGET, upload("success", 1))).run, 1);
  });

  it("1 回目が不明で、再実行がアップロードの手前で失敗しても停止する", () => {
    assert.throws(() => find(
      run(2, OTHER, upload("failure", 2), upload("skipped", 3, 2)),
      run(1, TARGET, upload("success", 1)),
    ), /結果が不明/);
  });

  it("成功より前の別の版の結果不明は止めない", () => {
    assert.equal(find(run(2, TARGET, upload("success", 2)), run(1, OTHER, upload("failure", 1))).run, 2);
  });

  it("作成順ではなく step の開始時刻で直近の成功を決める", () => {
    assert.throws(() => find(run(2, TARGET, upload("success", 1)), run(1, OTHER, upload("success", 2))), /commit.*一致しません/);
  });

  it("成功 run が無ければ停止する", () => {
    assert.throws(() => find(run(1, TARGET, upload("failure", 1))), /成功 run が見つかりません/);
  });

  it("workflow がこのスクリプトを呼び、step 名が publish.yml と一致する", () => {
    const read = (name) => fs.readFileSync(path.join(__dirname, "../.github/workflows", name), "utf8");
    assert.match(read("cws-submit.yml"), /run: node scripts\/find-cws-upload\.cjs/);
    assert.ok(read("cws-submit.yml").includes(`UPLOAD_STEP: '${STEP}'`));
    assert.ok(read("publish.yml").includes(`name: ${STEP}`));
  });
});
