import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = join(ROOT, "scripts", "update-manifest.mjs");

function run(command, args, env = {}) {
  return execFileSync(process.execPath, [SCRIPT, command, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

const PLATFORMS = [
  {
    artifact: "macos-aarch64-artifacts",
    env: { RUNNER_OS: "macOS", RUNNER_ARCH: "ARM64" },
    target: "darwin-aarch64",
    files: {
      "macos/ApexTerm.app.tar.gz": "arm64-package",
      "macos/ApexTerm.app.tar.gz.sig": "sig-darwin-aarch64",
      "dmg/ApexTerm_0.2.5_aarch64.dmg": "arm64-dmg",
    },
    package: "ApexTerm_darwin-aarch64.app.tar.gz",
    signature: "sig-darwin-aarch64",
  },
  {
    artifact: "macos-x86_64-artifacts",
    env: { RUNNER_OS: "macOS", RUNNER_ARCH: "X64" },
    target: "darwin-x86_64",
    files: {
      "macos/ApexTerm.app.tar.gz": "x64-package",
      "macos/ApexTerm.app.tar.gz.sig": "sig-darwin-x86_64",
      "dmg/ApexTerm_0.2.5_x64.dmg": "x64-dmg",
    },
    package: "ApexTerm_darwin-x86_64.app.tar.gz",
    signature: "sig-darwin-x86_64",
  },
  {
    artifact: "windows-x64-artifacts",
    env: { RUNNER_OS: "Windows", RUNNER_ARCH: "X64" },
    target: "windows-x86_64",
    files: {
      "nsis/ApexTerm_0.2.5_x64-setup.exe": "win-package",
      "nsis/ApexTerm_0.2.5_x64-setup.exe.sig": "sig-windows-x86_64",
      "msi/ApexTerm_0.2.5_x64_en-US.msi": "win-msi",
    },
    package: "ApexTerm_0.2.5_x64-setup.exe",
    signature: "sig-windows-x86_64",
  },
  {
    artifact: "linux-x64-artifacts",
    env: { RUNNER_OS: "Linux", RUNNER_ARCH: "X64" },
    target: "linux-x86_64",
    files: {
      "appimage/ApexTerm_0.2.5_amd64.AppImage": "linux-package",
      "appimage/ApexTerm_0.2.5_amd64.AppImage.sig": "sig-linux-x86_64",
      "deb/apex-term_0.2.5_amd64.deb": "linux-deb",
    },
    package: "ApexTerm_0.2.5_amd64.AppImage",
    signature: "sig-linux-x86_64",
  },
];

const notesName = "release-notes.md";

test("四平台产物汇总后资产不重名，latest.json 各平台 URL 独立", () => {
  const tmp = mkdtempSync(join(tmpdir(), "apex-manifest-"));
  try {
    const artifacts = join(tmp, "artifacts");
    for (const platform of PLATFORMS) {
      const bundle = join(tmp, "bundles", platform.artifact);
      for (const [relative, content] of Object.entries(platform.files)) {
        const file = join(bundle, relative);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, content);
      }
      const out = join(artifacts, platform.artifact);
      run("collect", [bundle, out], platform.env);

      const info = JSON.parse(readFileSync(join(out, "update-info.json"), "utf8"));
      assert.equal(info.target, platform.target);
      assert.equal(info.fileName, platform.package);
      assert.equal(info.signature, platform.signature);
      assert.ok(existsSync(join(out, `${platform.package}.sig`)));
    }

    const notesPath = join(artifacts, PLATFORMS[0].artifact, notesName);
    writeFileSync(notesPath, "release notes");
    const manifestPath = join(tmp, "latest.json");
    run("generate", [artifacts, "v0.2.5", notesPath, manifestPath]);

    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    assert.equal(manifest.version, "0.2.5");
    assert.deepEqual(
      Object.keys(manifest.platforms).sort(),
      PLATFORMS.map((platform) => platform.target).sort(),
    );
    for (const platform of PLATFORMS) {
      const entry = manifest.platforms[platform.target];
      assert.equal(entry.signature, platform.signature);
      assert.ok(entry.url.endsWith(`/v0.2.5/${encodeURIComponent(platform.package)}`));
    }
    // 回归重点：两个 macOS 架构曾经都叫 ApexTerm.app.tar.gz，会互相覆盖。
    assert.notEqual(
      manifest.platforms["darwin-aarch64"].url,
      manifest.platforms["darwin-x86_64"].url,
    );

    // 复刻 workflow 的资产重名护栏（update-info*.json 会先被删除）。
    const assetNames = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const file = join(dir, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (!basename(file).startsWith("update-info")) assetNames.push(entry.name);
      }
    };
    walk(artifacts);
    const dupes = [...new Set(assetNames.filter((name, index) => assetNames.indexOf(name) !== index))];
    assert.deepEqual(dupes, []);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("generate 拒绝不同平台指向同名更新包", () => {
  const tmp = mkdtempSync(join(tmpdir(), "apex-manifest-dupes-"));
  try {
    const artifacts = join(tmp, "artifacts");
    for (const [dir, target] of [["arm", "darwin-aarch64"], ["intel", "darwin-x86_64"]]) {
      mkdirSync(join(artifacts, dir), { recursive: true });
      writeFileSync(
        join(artifacts, dir, "update-info.json"),
        JSON.stringify({ target, fileName: "ApexTerm.app.tar.gz", signature: `sig-${target}` }) + "\n",
      );
    }
    assert.throws(
      () => run("generate", [artifacts, "v0.2.5", join(tmp, "missing.md"), join(tmp, "latest.json")]),
      (error) => /不同平台使用了同名更新包/.test(`${error.message ?? ""}\n${error.stderr ?? ""}`),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
