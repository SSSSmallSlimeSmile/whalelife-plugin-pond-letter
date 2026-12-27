/*! Copyright (c) 2026 Pond Letter contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertStableVersion,
  compareVersions,
  errorMessage,
  flagString,
  parseArgs,
  PLUGIN_ID,
  type TrialReport,
  writeJsonFile,
} from "./ci-lib.ts";
import {
  assertIdentityCode,
  assertUpgradeSettings,
  localConsoleHelpers,
  localIdentityCode,
  localPluginPage,
  localPluginState,
  localSaveUpgradeSettings,
  performCheck,
} from "./trial-runtime.ts";

interface UpgradeTrialOptions {
  whalelife: string;
  oldCatalog: string;
  updateCatalog: string;
  from: string;
  to: string;
  id?: string;
  report: TrialReport;
}

async function entriesAt(path: string): Promise<string[]> {
  try {
    return (await readdir(path)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function runUpgradeTrial(options: UpgradeTrialOptions): Promise<void> {
  const whalelife = resolve(options.whalelife);
  const id = options.id ?? PLUGIN_ID;
  assertStableVersion(options.from, "旧版本号");
  assertStableVersion(options.to, "新版本号");
  if (compareVersions(options.to, options.from) <= 0) {
    throw new Error(`升级目标 ${options.to} 必须高于旧版本 ${options.from}`);
  }

  const hostModule = async (path: string): Promise<any> =>
    import(pathToFileURL(join(whalelife, path)).href);
  const { boot } = await hostModule("core/index.ts");
  const { CommunityPackages } = await hostModule("core/community-packages.ts");
  const { reviewedCommunityEntries } = await hostModule("core/community-reviews.ts");
  const oldCatalog = JSON.parse(await readFile(resolve(options.oldCatalog), "utf8")) as unknown;
  const updateCatalog = JSON.parse(await readFile(resolve(options.updateCatalog), "utf8")) as unknown;
  const oldReviews = reviewedCommunityEntries(oldCatalog, (error: unknown) => { throw error; });
  const updateReviews = reviewedCommunityEntries(updateCatalog, (error: unknown) => { throw error; });

  const base = join(whalelife, ".artifacts", "community-upgrade-trials");
  await mkdir(base, { recursive: true });
  const baseStat = await lstat(base);
  if (!baseStat.isDirectory() || baseStat.isSymbolicLink() || await realpath(base) !== base) {
    throw new Error(`升级试装目录不安全：${base}`);
  }
  const beforeEntries = await entriesAt(base);
  const root = await mkdtemp(join(base, "trial-"));
  const originalDirectory = process.cwd();
  let app: any;
  let primaryError: unknown;

  try {
    process.chdir(root);
    const config = JSON.parse(await readFile(join(whalelife, "config.example.json"), "utf8"));
    config.web = { host: "127.0.0.1", port: 0 };
    config.providers = [];
    config.models = [];
    config.log = { level: "error" };
    await mkdir(join(root, "config"));
    await writeFile(join(root, "config/config.json"), JSON.stringify(config), { flag: "wx" });
    app = await boot(root);

    const runtimePlugin = () => app.runtime.list().find((plugin: { id: string }) => plugin.id === id);
    const oldPackages = new CommunityPackages(app.runtime, oldReviews);

    await performCheck(options.report, "安装旧版本并启用", async () => {
      const { plugins } = await oldPackages.list();
      const plan = plugins.find((plugin: { id: string }) => plugin.id === id);
      if (plan?.action !== "install" || plan.version !== options.from || !plan.planKey) {
        throw new Error(plan?.reason || `无法安装旧版本 ${options.from}`);
      }
      await oldPackages.apply({ id, action: "install", planKey: plan.planKey });
      const running = runtimePlugin();
      if (running?.status !== "active" || running.version !== options.from) {
        throw new Error(`旧版本安装后状态异常：${JSON.stringify(running ?? null)}`);
      }
      return `版本 ${running.version}，状态 ${running.status}`;
    });

    const address = app.web.server.address();
    if (!address || typeof address === "string") throw new Error("临时宿主没有监听本机端口");
    const baseUrl = `http://127.0.0.1:${address.port}/`;
    const consoleState = await localConsoleHelpers(baseUrl);
    const cookie = consoleState.cookie;

    let originalIdentity = "";
    await performCheck(options.report, "旧版保存非秘密设置与鱼码", async () => {
      const before = await localPluginState(baseUrl, cookie, id);
      originalIdentity = localIdentityCode(before);
      const saved = await localSaveUpgradeSettings(baseUrl, cookie, id);
      assertUpgradeSettings(saved);
      assertIdentityCode(saved, originalIdentity);
      return `鱼码 ${originalIdentity}`;
    });

    const pluginDirectory = join(root, "plugins", ...id.split("/"));
    const configMarker = join(pluginDirectory, "config", "ci-upgrade-marker.txt");
    const dataMarker = join(pluginDirectory, "data", "ci-upgrade-marker.txt");
    const markerContent = "pond-letter-ci-upgrade-marker";
    await performCheck(options.report, "写入配置与数据保留标记", async () => {
      await mkdir(dirname(configMarker), { recursive: true });
      await mkdir(dirname(dataMarker), { recursive: true });
      await writeFile(configMarker, markerContent, { flag: "wx" });
      await writeFile(dataMarker, markerContent, { flag: "wx" });
      return "config/ 与 data/ 各写入一个标记文件";
    });

    await performCheck(options.report, "原位升级到新版本", async () => {
      const candidate = new CommunityPackages(app.runtime, updateReviews);
      const plan = await candidate.updatePlan(id, options.to);
      if (plan?.action !== "update" || plan.installedVersion !== options.from || plan.version !== options.to) {
        throw new Error(plan?.reason || `无法生成 ${options.from} → ${options.to} 的升级计划`);
      }
      await candidate.applyUpdate({ id, version: options.to, planKey: plan.planKey });
      const running = runtimePlugin();
      if (running?.status !== "active" || running.version !== options.to) {
        throw new Error(`升级后状态异常：${JSON.stringify(running ?? null)}`);
      }
      return `版本 ${running.version}，状态 ${running.status}`;
    });

    await performCheck(options.report, "升级后保留配置、数据与页面", async () => {
      const configText = await readFile(configMarker, "utf8");
      const dataText = await readFile(dataMarker, "utf8");
      if (configText !== markerContent || dataText !== markerContent) {
        throw new Error("升级后 config/ 或 data/ 标记文件发生变化");
      }
      const state = await localPluginState(baseUrl, cookie, id);
      assertUpgradeSettings(state);
      assertIdentityCode(state, originalIdentity);
      await localPluginPage(baseUrl, cookie, id);
      return `设置、鱼码 ${originalIdentity}、config/、data/ 与设置页均保留`;
    });
  } catch (error) {
    primaryError = error;
  } finally {
    let cleanupError: unknown;
    try {
      if (app) await app.close();
    } catch (error) {
      cleanupError = error;
    } finally {
      try {
        process.chdir(originalDirectory);
      } catch (error) {
        cleanupError ??= error;
      }
      try {
        if (await realpath(root) !== root || dirname(root) !== base) {
          throw new Error("升级试装目录路径发生变化，已停止清理");
        }
        await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch (error) {
        cleanupError ??= error;
      }
    }
    const afterEntries = await entriesAt(base);
    const before = new Set(beforeEntries);
    const leftover = afterEntries.filter((entry) => !before.has(entry));
    const ok = !cleanupError && leftover.length === 0;
    const detail = ok
      ? "临时宿主已关闭，升级试装目录已清理"
      : `${cleanupError ? errorMessage(cleanupError) : "未正常关闭临时宿主"}${leftover.length ? `；残留 ${leftover.join("、")}` : ""}`;
    options.report.checks.push({ name: "关闭并清理升级试装", status: ok ? "pass" : "fail", detail });
    if (!ok && !primaryError) primaryError = cleanupError ?? new Error("升级试装清理失败");
  }

  if (primaryError) throw primaryError;
}

async function runCli(): Promise<void> {
  const startedAt = new Date().toISOString();
  const args = parseArgs(process.argv.slice(2));
  const reportPath = resolve(flagString(args, "report", { required: true })!);
  const report: TrialReport = {
    schemaVersion: 1,
    kind: "upgrade",
    status: "failed",
    pluginId: PLUGIN_ID,
    version: flagString(args, "to", { required: true })!,
    platform: process.platform,
    arch: process.arch,
    startedAt,
    finishedAt: startedAt,
    checks: [],
  };
  try {
    await runUpgradeTrial({
      whalelife: resolve(flagString(args, "whalelife", { required: true })!),
      oldCatalog: resolve(flagString(args, "old-catalog", { required: true })!),
      updateCatalog: resolve(flagString(args, "update-catalog", { required: true })!),
      from: flagString(args, "from", { required: true })!,
      to: flagString(args, "to", { required: true })!,
      report,
    });
    report.status = report.checks.some((check) => check.status === "fail") ? "failed" : "passed";
  } catch (error) {
    report.status = "failed";
    report.error = errorMessage(error);
    if (!report.checks.some((check) => check.status === "fail")) {
      report.checks.push({ name: "旧版升级试装", status: "fail", detail: report.error });
    }
  } finally {
    report.finishedAt = new Date().toISOString();
    await writeJsonFile(reportPath, report);
  }
  console.log(JSON.stringify({
    status: report.status,
    pluginId: report.pluginId,
    version: report.version,
    checks: report.checks,
    report: reportPath,
  }, null, 2));
  if (report.status !== "passed") process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCli();
}

export type { UpgradeTrialOptions };
