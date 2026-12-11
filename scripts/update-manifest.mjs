#!/usr/bin/env node
// 生成 Tauri updater 的静态更新清单 latest.json。
//   collect  —— 构建机上收集更新包、签名与安装包，扁平化到待发布目录
//   generate —— 发布机上汇总各平台信息，产出 Release 资产 latest.json
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const REPO = "zxkbazinga/apex-term";

function walk(dir) {
  if (!existsSync(dir)) return [];
  const result = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) result.push(...walk(full));
    else if (entry.isFile()) result.push(full);
  }
  return result;
}

function targetFromEnv() {
  const os = (process.env.RUNNER_OS ?? "").toLowerCase();
  const arch = (process.env.RUNNER_ARCH ?? "").toUpperCase();
  const osNames = { macos: "darwin", windows: "windows", linux: "linux" };
  const archNames = { X64: "x86_64", ARM64: "aarch64", X86: "i686", ARM: "armv7" };
  const osName = osNames[os];
  const archName = archNames[arch];
  if (!osName || !archName) {
    throw new Error(`无法推导平台标识：RUNNER_OS=${process.env.RUNNER_OS} RUNNER_ARCH=${process.env.RUNNER_ARCH}`);
  }
  return `${osName}-${archName}`;
}

const PUBLISH_SUFFIXES = [
  ".dmg", ".msi", ".exe", ".appimage", ".deb", ".rpm",
  ".app.tar.gz", ".sig",
];

function collect(bundleDir, outDir) {
  const files = walk(bundleDir);
  if (files.length === 0) throw new Error(`构建产物目录为空或不存在：${bundleDir}`);
  mkdirSync(outDir, { recursive: true });

  const copied = [];
  for (const file of files) {
    const name = basename(file);
    if (!PUBLISH_SUFFIXES.some((suffix) => name.toLowerCase().endsWith(suffix))) continue;
    copyFileSync(file, join(outDir, name));
    if (!copied.includes(name)) copied.push(name);
  }

  const withSig = (name) => copied.includes(`${name}.sig`);
  const candidates = [
    copied.filter((name) => name.toLowerCase().endsWith(".app.tar.gz")),
    copied.filter((name) => name.toLowerCase().endsWith(".exe")),
    copied.filter((name) => name.toLowerCase().endsWith(".msi")),
    copied.filter((name) => name.toLowerCase().endsWith(".appimage")),
  ];
  let fileName = null;
  for (const group of candidates) {
    fileName = group.find(withSig) ?? null;
    if (fileName) break;
  }
  if (!fileName) {
    throw new Error("未找到带 .sig 签名的更新包；请确认 TAURI_SIGNING_PRIVATE_KEY 已注入且签名成功");
  }
  const signature = readFileSync(join(outDir, `${fileName}.sig`), "utf8").trim();
  if (!signature) throw new Error(`签名文件为空：${fileName}.sig`);

  const info = { target: targetFromEnv(), fileName, signature };
  writeFileSync(join(outDir, "update-info.json"), JSON.stringify(info, null, 2) + "\n");
  console.log(`[collect] target=${info.target} package=${fileName} files=${copied.length}`);
}

function generate(artifactsRoot, tag, notesPath, outFile) {
  const infos = walk(artifactsRoot).filter(
    (file) => basename(file).startsWith("update-info") && file.endsWith(".json"),
  );
  if (infos.length === 0) throw new Error(`未找到任何 update-info.json：${artifactsRoot}`);

  const version = tag.replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`无法从标签解析版本号：${tag}`);
  }

  const platforms = {};
  for (const file of infos) {
    const info = JSON.parse(readFileSync(file, "utf8"));
    if (!info.target || !info.fileName || !info.signature) {
      throw new Error(`更新信息不完整：${file}`);
    }
    if (platforms[info.target]) throw new Error(`平台标识重复：${info.target}`);
    platforms[info.target] = {
      signature: info.signature,
      url: `https://github.com/${REPO}/releases/download/${tag}/${encodeURIComponent(info.fileName)}`,
    };
  }

  const notes = existsSync(notesPath) ? readFileSync(notesPath, "utf8").trim() : "";
  const manifest = { version, notes, pub_date: new Date().toISOString(), platforms };
  writeFileSync(outFile, JSON.stringify(manifest, null, 2) + "\n");
  console.log(`[generate] ${outFile} version=${version} platforms=${Object.keys(platforms).join(",")}`);
}

const [command, ...args] = process.argv.slice(2);
try {
  if (command === "collect" && args.length === 2) collect(args[0], args[1]);
  else if (command === "generate" && args.length === 4) generate(args[0], args[1], args[2], args[3]);
  else {
    console.error("用法:\n  node scripts/update-manifest.mjs collect <bundleDir> <outDir>\n  node scripts/update-manifest.mjs generate <artifactsRoot> <tag> <notesPath> <outFile>");
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`[update-manifest] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
