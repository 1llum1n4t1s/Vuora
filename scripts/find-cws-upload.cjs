const { execFileSync } = require("node:child_process");

const RECOVERY = "対象版を publish.yml の手動実行で上げ直してから、もう一度申請してください: "
  + "gh workflow run publish.yml --ref v<版> -f target=chrome -f expected_sha=<タグの完全 SHA>";

/**
 * publish.yml の run からアップロード step の実行を集め、申請してよい成功 run を返す。
 * 順序は run の作成順ではなく step の started_at で決める（古い run の再実行もアップロードし得る）。
 * @param {{ api: (path: string) => any, repository: string, step: string, sha: string, ref: string }} options
 */
function findUpload({ api, repository, step, sha, ref }) {
  const base = `repos/${repository}/actions`;
  const attempts = [];
  for (const run of api(`${base}/workflows/publish.yml/runs?per_page=30`).workflow_runs) {
    const { jobs, total_count: total } = api(`${base}/runs/${run.id}/jobs?filter=all&per_page=100`);
    if (total > jobs.length) throw new Error(`run ${run.id} の job を読み切れません (${jobs.length}/${total})`);
    for (const job of jobs) {
      for (const found of job.steps ?? []) {
        if (found.name !== step || found.conclusion === "skipped") continue;
        attempts.push({
          run: run.id,
          sha: run.head_sha,
          ref: run.head_branch,
          success: found.conclusion === "success",
          at: found.started_at ? Date.parse(found.started_at) : Infinity,
        });
      }
    }
  }

  const latest = attempts.filter((a) => a.success).sort((a, b) => b.at - a.at)[0];
  if (!latest) {
    throw new Error("publish.yml のアップロード成功 run が見つかりません。先にタグ v<版> を push してアップロードしてください");
  }
  if (latest.sha !== sha) {
    throw new Error(`直近のアップロード成功 run (${latest.run}) の commit (${latest.sha}) が、この実行の commit (${sha}) と一致しません。${RECOVERY}`);
  }
  if (latest.ref !== ref) {
    throw new Error(`直近のアップロード成功 run (${latest.run}) の起動元 (${latest.ref}) が、この実行のタグ (${ref}) と一致しません。${RECOVERY}`);
  }
  const unknown = attempts.find((a) => !a.success && a.at >= latest.at && (a.sha !== sha || a.ref !== ref));
  if (unknown) {
    throw new Error(`run ${unknown.run} (${unknown.ref}, ${unknown.sha}) のアップロード結果が不明で、下書きが別の版の可能性があります。${RECOVERY}`);
  }
  return latest;
}

if (require.main === module) {
  const { GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_REF_NAME, UPLOAD_STEP } = process.env;
  try {
    const latest = findUpload({
      api: (path) => JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 })),
      repository: GITHUB_REPOSITORY,
      step: UPLOAD_STEP,
      sha: GITHUB_SHA,
      ref: GITHUB_REF_NAME,
    });
    console.log(`✅ アップロード成功 run: ${latest.run} (${latest.sha}, ${latest.ref})`);
  } catch (error) {
    console.log(`::error::${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { findUpload };
