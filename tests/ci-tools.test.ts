/*! Copyright (c) 2026 Pond Letter contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { WEB_ASSETS } from "../src/web-assets.ts";
import {
  buildCommunityCatalog,
  buildStorePlan,
  parsePluginManifest,
  pathInside,
  REQUIRED_DIST_FILES,
  sha256Hex,
  validateDistPaths,
  verifyPackageBuffer,
} from "../.github/scripts/ci-lib.ts";

const manifest = [
  "id: pond-letter",
  "name: 鱼塘来信",
  "description: 通过 QQ 邮箱让鱼互寄信件。",
  "version: 0.1.7",
  'apiVersion: "1.0.0"',
  "",
].join("\n");

function defaultFiles(): Record<string, string> {
  return {
    "BUILD.json": '{"packages":[]}\n',
    LICENSE: "license\n",
    "LICENSE-ADDITIONAL": "additional terms\n",
    "NOTICE.md": "notice\n",
    "README.md": "readme\n",
    "THIRD_PARTY_NOTICES.md": "notices\n",
    "index.ts": 'export { apply } from "./main.js";\n',
    "main.js": "export async function apply() {}\n",
    "plugin.yaml": manifest,
    "web/app.js": "export {};\n",
    "web/index.html": "<!doctype html><title>鱼塘来信</title>\n",
    "web/style.css": "body {}\n",
  };
}

function packageBuffer(options: {
  files?: Record<string, string>;
  mutateEntries?: (entries: Array<{ path: string; size: number; sha256: string }>) => void;
  trailing?: string;
} = {}): Buffer {
  const files = options.files ?? defaultFiles();
  const entries = Object.entries(files)
    .map(([path, value]) => {
      const bytes = Buffer.from(value);
      return { path, size: bytes.length, sha256: sha256Hex(bytes) };
    })
    .sort((left, right) => left.path.localeCompare(right.path));
  options.mutateEntries?.(entries);
  const header = Buffer.from(JSON.stringify({ format: 1, files: entries }));
  const payload = entries.map((entry) => Buffer.from(files[entry.path] ?? ""));
  const raw = Buffer.concat([
    header,
    Buffer.from("\n"),
    ...payload,
    ...(options.trailing ? [Buffer.from(options.trailing)] : []),
  ]);
  return gzipSync(raw);
}

test("CI 包校验器接受包含全部必要文件的规范发行包", () => {
  const result = verifyPackageBuffer(packageBuffer(), { id: "pond-letter", version: "0.1.7" });
  assert.equal(result.id, "pond-letter");
  assert.equal(result.version, "0.1.7");
  assert.equal(result.fileCount, REQUIRED_DIST_FILES.length);
  assert.deepEqual(
    result.files.map((file) => file.path).sort(),
    [...REQUIRED_DIST_FILES].sort(),
  );
});

test("CI 包校验器拒绝缺文件、额外开发文件和私有数据目录", () => {
  const missing = defaultFiles();
  delete missing["main.js"];
  assert.throws(
    () => verifyPackageBuffer(packageBuffer({ files: missing })),
    /缺少必要文件：main\.js/,
  );

  const extra = defaultFiles();
  extra["notes.txt"] = "not part of release";
  assert.throws(
    () => verifyPackageBuffer(packageBuffer({ files: extra })),
    /不应发布的文件：notes\.txt/,
  );

  const data = defaultFiles();
  data["data/state.json"] = "{}";
  assert.throws(
    () => verifyPackageBuffer(packageBuffer({ files: data })),
    /禁止目录 data/,
  );

  const tests = defaultFiles();
  tests["tests/example.test.ts"] = "test";
  assert.throws(
    () => verifyPackageBuffer(packageBuffer({ files: tests })),
    /禁止目录 tests/,
  );
});

test("CI 包校验器拒绝路径穿越、哈希错误、尾随字节和私钥内容", () => {
  const traversal = defaultFiles();
  traversal["../outside.txt"] = "bad";
  assert.throws(
    () => verifyPackageBuffer(packageBuffer({ files: traversal })),
    /不安全|隐藏段/,
  );

  assert.throws(
    () => verifyPackageBuffer(packageBuffer({
      mutateEntries(entries) {
        entries[0].sha256 = "0".repeat(64);
      },
    })),
    /SHA-256 不符/,
  );

  assert.throws(
    () => verifyPackageBuffer(packageBuffer({ trailing: "extra" })),
    /清单之后有多余字节/,
  );

  const privateKey = defaultFiles();
  privateKey["README.md"] = "-----BEGIN PRIVATE KEY-----\nabc\n";
  assert.throws(
    () => verifyPackageBuffer(packageBuffer({ files: privateKey })),
    /私钥标记/,
  );
});

test("CI 包校验器拒绝错误 ID 或版本，并正确解析清单", () => {
  assert.throws(
    () => verifyPackageBuffer(packageBuffer(), { id: "other" }),
    /期望 other/,
  );
  assert.throws(
    () => verifyPackageBuffer(packageBuffer(), { version: "0.1.8" }),
    /期望 0\.1\.8/,
  );
  const parsed = parsePluginManifest(manifest);
  assert.equal(parsed.id, "pond-letter");
  assert.equal(parsed.name, "鱼塘来信");
  assert.equal(parsed.version, "0.1.7");
  assert.equal(parsed.apiVersion, "1.0.0");
});

test("发行目录白名单保持精确，不因排序或重复条目放宽", () => {
  assert.deepEqual(
    validateDistPaths([...REQUIRED_DIST_FILES].reverse()),
    [...REQUIRED_DIST_FILES].sort(),
  );
  assert.throws(
    () => validateDistPaths([...REQUIRED_DIST_FILES, "README.md"]),
    /重复文件/,
  );
  assert.throws(
    () => validateDistPaths([...REQUIRED_DIST_FILES, ".env"]),
    /隐藏段/,
  );
});

test("临时目录生成器为旧版和新版构造可审核记录", () => {
  const oldRelease = {
    version: "0.1.6",
    platform: "win32",
    arch: "x64",
    hostRange: "0.1.25",
    assetUrl: "https://github.com/example/pond-letter/releases/download/v0.1.6/pond-letter-0.1.6.wlpkg.gz",
    sizeBytes: 100,
    sha256: "a".repeat(64),
  };
  const newRelease = {
    ...oldRelease,
    version: "0.1.7",
    assetUrl: "https://github.com/example/pond-letter/releases/download/v0.1.7/pond-letter-0.1.7.wlpkg.gz",
    sha256: "b".repeat(64),
  };
  const catalog = buildCommunityCatalog({
    version: "0.1.7",
    repository: "https://github.com/example/pond-letter",
    installation: "https://github.com/example/pond-letter/blob/main/README.md",
    description: "试装目录",
    releases: [oldRelease, newRelease],
  }) as {
    official: unknown[];
    community: Array<{ verifiedReleases: Array<{ version: string }> }>;
  };
  assert.deepEqual(catalog.official, []);
  assert.deepEqual(
    catalog.community[0].verifiedReleases.map((release) => release.version),
    ["0.1.6", "0.1.7"],
  );
  assert.throws(
    () => buildCommunityCatalog({
      version: "0.1.7",
      repository: "https://github.com/example/pond-letter",
      installation: "https://github.com/example/pond-letter/blob/main/README.md",
      description: "重复记录",
      releases: [oldRelease, oldRelease],
    }),
    /重复发行记录/,
  );
});

test("商店矩阵只选择当前已审核版本的公开平台记录", () => {
  const release = (version: string, platform: string, arch: string, digest: string) => ({
    version,
    hostRange: "0.1.25",
    platform,
    arch,
    assetUrl: `https://github.com/example/pond-letter/releases/download/v${version}/pond-letter-${version}.wlpkg.gz`,
    sizeBytes: 123,
    sha256: digest.repeat(64),
  });
  const plan = buildStorePlan({
    official: [],
    community: [{
      id: "pond-letter",
      version: "0.1.7",
      repository: "https://github.com/example/pond-letter",
      verifiedReleases: [
        release("0.1.7", "win32", "x64", "a"),
        release("0.1.7", "linux", "x64", "b"),
        release("0.1.6", "linux", "x64", "c"),
      ],
    }],
  });
  assert.equal(plan.version, "0.1.7");
  assert.deepEqual(plan.records.map((record) => `${record.platform}/${record.arch}`), [
    "linux/x64",
    "win32/x64",
  ]);
  assert.deepEqual(plan.records.map((record) => record.os), ["ubuntu-latest", "windows-latest"]);
  assert.throws(
    () => buildStorePlan({
      official: [],
      community: [{
        id: "pond-letter",
        version: "0.1.7",
        repository: "https://github.com/example/pond-letter",
        verifiedReleases: [release("0.1.7", "darwin", "arm64", "d")],
      }],
    }),
    /未支持的平台/,
  );
});

test("新版安装包逐一检查界面模块和图片，旧版升级包仍可验证", () => {
  const files = defaultFiles();
  files["plugin.yaml"] = manifest.replace("0.1.7", "0.2.0");
  for (const file of Object.keys(WEB_ASSETS)) files["web/" + file] ??= "asset";
  assert.equal(verifyPackageBuffer(packageBuffer({ files })).version, "0.2.0");
  delete files["web/post-office.webp"];
  assert.throws(() => verifyPackageBuffer(packageBuffer({ files })), /post-office\.webp/);
});

test("打包输出跨 Windows 盘符时不属于发行目录", { skip: process.platform !== "win32" }, () => {
  assert.equal(pathInside("D:/code/dist", "E:/output"), false);
  assert.equal(pathInside("D:/code/dist", "D:/code/dist/out"), true);
  assert.equal(pathInside("D:/code/dist", "D:/code/dist"), true);
});
