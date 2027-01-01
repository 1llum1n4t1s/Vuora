import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** user-data-dir を作り、Local State / Default/Preferences にシードを書く。 */
export function seedChromeProfile(userDataDir) {
  fs.mkdirSync(path.join(userDataDir, "Default"), { recursive: true });
  const merge = (file, patch) => {
    let json = {};
    try { json = JSON.parse(fs.readFileSync(file, "utf8")); } catch { json = {}; }
    for (const [key, values] of Object.entries(patch)) {
      json[key] = values && typeof values === "object"
        ? { ...(json[key] && typeof json[key] === "object" ? json[key] : {}), ...values }
        : values;
    }
    fs.writeFileSync(file, JSON.stringify(json));
  };
  merge(path.join(userDataDir, "Local State"), {
    password_manager: { os_password_blank: false, os_password_last_changed: "9223372036854775000" },
  });
  merge(path.join(userDataDir, "Default", "Preferences"), {
    profile: { password_manager_enabled: false },
    credentials_enable_service: false,
  });
}

/** 一時プロファイルの置き場。全 OS で os.tmpdir()（Windows は %TEMP%）に統一する。固定パスは持たない。 */
export function tempProfileRoot() {
  return os.tmpdir();
}

/** 一時ディレクトリを作ってシードし、userDataDir に渡せる絶対パスを返す。 */
export function createSeededProfile(prefix = "chrome-profile") {
  const dir = fs.mkdtempSync(path.join(tempProfileRoot(), `${prefix}-`));
  seedChromeProfile(dir);
  return dir;
}

/** createSeededProfile で作ったディレクトリだけを片付ける（置き場直下以外は触らない）。 */
export function removeSeededProfile(dir) {
  if (!dir || !path.isAbsolute(dir)) return;
  if (path.dirname(path.resolve(dir)) !== path.resolve(tempProfileRoot())) return;
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { }
}
