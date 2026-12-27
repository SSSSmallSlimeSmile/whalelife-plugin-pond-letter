/*! Copyright (c) 2026 Pond Letter contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  errorMessage,
  PLUGIN_ID,
  PLUGIN_TITLE,
  type TrialReport,
} from "./ci-lib.ts";

const LOCAL_BASE = /http:\/\/127\.0\.0\.1:(\d+)\//;

interface RunningTrial {
  child: ChildProcessWithoutNullStreams;
  stdout: string;
  stderr: string;
  base: string;
  trialsDirectory: string;
  beforeEntries: string[];
  ready: boolean;
}

interface PluginRecord {
  id: string;
  status: string;
  enabled?: boolean;
  version?: string;
}

interface PluginPageRecord {
  owner: string;
  path: string;
  title?: string;
  settings?: boolean;
  navigation?: boolean;
}

interface HostStatus {
  plugins?: PluginRecord[];
  pluginPages?: PluginPageRecord[];
}

interface PluginState {
  configured?: boolean;
  settings?: Record<string, unknown>;
  identity?: { code?: string };
}

const TEST_SETTINGS = {
  displayName: "自动试装鱼",
  pollIntervalMinutes: 7,
  autonomousReplyDelaySeconds: 45,
  autoReplyDailyLimit: 3,
  autoReplyCooldownMinutes: 60,
  autoReplyConsecutiveLimit: 2,
} as const;
const UPGRADE_SETTINGS = {
  displayName: "升级试装鱼",
  pollIntervalMinutes: 7,
} as const;

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

function tail(text: string, limit = 1200): string {
  return text.length <= limit ? text : text.slice(-limit);
}

async function entriesAt(path: string): Promise<string[]> {
  try {
    return (await readdir(path)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function waitFor<T>(
  work: () => Promise<T | undefined>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const started = Date.now();
  for (;;) {
    const result = await work();
    if (result !== undefined) return result;
    if (Date.now() - started > timeoutMs) throw new Error(`等待${label}超时`);
    await sleep(100);
  }
}

async function startCommunityTrial(options: {
  whalelife: string;
  catalog: string;
  version: string;
  id?: string;
}): Promise<RunningTrial> {
  const whalelife = resolve(options.whalelife);
  const trialsDirectory = join(whalelife, ".artifacts", "community-trials");
  await mkdir(trialsDirectory, { recursive: true });
  const stat = await lstat(trialsDirectory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`临时试装目录不是普通目录：${trialsDirectory}`);
  }
  const beforeEntries = await entriesAt(trialsDirectory);
  const child = spawn(
    process.execPath,
    [
      join(whalelife, "tools", "trial-community-package.mjs"),
      resolve(options.catalog),
      options.id ?? PLUGIN_ID,
      options.version,
      "--install",
      "--serve",
    ],
    { cwd: whalelife, stdio: ["pipe", "pipe", "pipe"] },
  );
  const state: RunningTrial = {
    child,
    stdout: "",
    stderr: "",
    base: "",
    trialsDirectory,
    beforeEntries,
    ready: false,
  };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    state.stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    state.stderr += chunk;
  });
  const started = Date.now();
  for (;;) {
    const match = LOCAL_BASE.exec(state.stdout);
    if (match) {
      state.base = match[0];
      state.ready = true;
      return state;
    }
    if (child.exitCode !== null) {
      throw new Error(
        `试装进程提前退出（${child.exitCode}）：${tail(state.stderr || state.stdout)}`,
      );
    }
    if (Date.now() - started > 600_000) {
      child.kill();
      throw new Error(`等待临时实例就绪超时：${tail(state.stderr || state.stdout)}`);
    }
    await sleep(100);
  }
}

async function finishCommunityTrial(trial: RunningTrial): Promise<{
  exitCode: number | null;
  leftover: string[];
}> {
  if (trial.child.exitCode === null) {
    if (trial.ready) {
      const exited = new Promise<number | null>((resolvePromise) => {
        trial.child.once("exit", (code) => resolvePromise(code));
      });
      trial.child.stdin.write("\n");
      let timeout: NodeJS.Timeout | undefined;
      const timedOut = new Promise<"timeout">((resolvePromise) => {
        timeout = setTimeout(() => resolvePromise("timeout"), 30_000);
      });
      const result = await Promise.race([
        exited,
        timedOut,
      ]);
      if (timeout) clearTimeout(timeout);
      if (result === "timeout") {
        trial.child.kill();
        await exited;
      }
    } else {
      const exited = new Promise<void>((resolvePromise) => trial.child.once("exit", () => resolvePromise()));
      trial.child.kill();
      await exited;
    }
  }
  const afterEntries = await entriesAt(trial.trialsDirectory);
  const before = new Set(trial.beforeEntries);
  return {
    exitCode: trial.child.exitCode,
    leftover: afterEntries.filter((entry) => !before.has(entry)),
  };
}

async function responseJson<T>(response: Response, label: string): Promise<T> {
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${label}失败：HTTP ${response.status} ${tail(text, 500)}`);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${label}返回的不是有效 JSON：${tail(text, 500)}`);
  }
}

async function loginLocal(base: string): Promise<string> {
  const response = await fetch(new URL("api/login", base), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "" }),
    signal: AbortSignal.timeout(20_000),
  });
  await responseJson<unknown>(response, "本地控制台登录");
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const lines = headers.getSetCookie?.() ?? (response.headers.get("set-cookie") ? [response.headers.get("set-cookie")!] : []);
  const cookie = lines.map((line) => line.split(";")[0]).filter(Boolean).join("; ");
  if (!cookie) throw new Error("本地控制台登录没有返回 cookie");
  return cookie;
}

async function hostJson<T>(
  base: string,
  path: string,
  cookie: string,
  init: { method?: string; body?: unknown; label: string },
): Promise<T> {
  const response = await fetch(new URL(path.replace(/^\//, ""), base), {
    method: init.method ?? "GET",
    headers: {
      cookie,
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    signal: AbortSignal.timeout(30_000),
  });
  return responseJson<T>(response, init.label);
}

async function hostStatus(base: string, cookie: string): Promise<HostStatus> {
  return hostJson<HostStatus>(base, "api/status", cookie, { label: "读取宿主状态" });
}

async function waitForPlugin(
  base: string,
  cookie: string,
  id: string,
  expected: { status: string; enabled: boolean; version?: string },
): Promise<PluginRecord> {
  return waitFor(async () => {
    const status = await hostStatus(base, cookie);
    const plugin = status.plugins?.find((item) => item.id === id);
    if (
      plugin?.status === expected.status
      && plugin.enabled === expected.enabled
      && (!expected.version || plugin.version === expected.version)
    ) {
      return plugin;
    }
    return undefined;
  }, 30_000, `插件 ${id} 进入 ${expected.status}`);
}

async function pluginPage(
  base: string,
  cookie: string,
  id: string,
  title: string,
): Promise<{ path: string; bytes: number }> {
  const status = await hostStatus(base, cookie);
  const page = status.pluginPages?.find((item) => item.owner === id && item.settings === true);
  if (!page?.path) throw new Error(`插件 ${id} 没有注册设置页`);
  const response = await fetch(new URL(page.path.replace(/^\//, ""), base), {
    headers: { cookie },
    signal: AbortSignal.timeout(20_000),
  });
  const html = await response.text();
  if (!response.ok) throw new Error(`插件设置页打开失败：HTTP ${response.status}`);
  if (!html.includes(`<title>${title}</title>`)) throw new Error(`插件设置页标题不是「${title}」`);
  if (!html.includes('id="fish-code"') || !html.includes("鱼友往来")) {
    throw new Error("插件设置页缺少鱼码或核心导航标记");
  }
  return { path: page.path, bytes: Buffer.byteLength(html) };
}

async function readPluginState(base: string, cookie: string, id: string): Promise<PluginState> {
  const payload = await hostJson<{ ok?: boolean; state?: PluginState }>(
    base,
    `plugins/${id}/api/state`,
    cookie,
    { label: "读取鱼塘来信状态" },
  );
  if (payload.ok !== true || !payload.state) throw new Error("鱼塘来信状态接口返回格式无效");
  return payload.state;
}

async function savePluginSettings(
  base: string,
  cookie: string,
  id: string,
  settings: Record<string, unknown>,
): Promise<PluginState> {
  const payload = await hostJson<{ ok?: boolean; state?: PluginState }>(
    base,
    `plugins/${id}/api/settings`,
    cookie,
    {
      method: "POST",
      body: settings,
      label: "保存鱼塘来信设置",
    },
  );
  if (payload.ok !== true || !payload.state) throw new Error("保存设置接口返回格式无效");
  return payload.state;
}

async function pluginAction(
  base: string,
  cookie: string,
  id: string,
  action: "reload" | "stop" | "start",
): Promise<void> {
  const payload = await hostJson<{ ok?: boolean }>(base, "api/plugin", cookie, {
    method: "POST",
    body: { id, action },
    label: `${action} 插件`,
  });
  if (payload.ok !== true) throw new Error(`${action} 插件没有返回成功`);
}

function assertSettings(state: PluginState, expectedSettings: Record<string, unknown>): void {
  const settings = state.settings;
  if (!settings) throw new Error("状态中没有设置");
  for (const [key, expected] of Object.entries(expectedSettings)) {
    if (settings[key] !== expected) {
      throw new Error(`设置 ${key} 为 ${String(settings[key])}，期望 ${String(expected)}`);
    }
  }
  if (settings.hasAuthCode !== false) throw new Error("自动试装不应写入或回显授权码");
}

function identityCode(state: PluginState): string {
  const code = state.identity?.code;
  if (!code) throw new Error("插件状态中没有鱼码");
  return code;
}

export async function performCheck(
  report: TrialReport,
  name: string,
  work: () => Promise<string | void>,
): Promise<string | undefined> {
  const started = Date.now();
  try {
    const detail = await work();
    report.checks.push({
      name,
      status: "pass",
      ...(detail ? { detail } : {}),
      durationMs: Date.now() - started,
    });
    return detail || undefined;
  } catch (error) {
    report.checks.push({
      name,
      status: "fail",
      detail: errorMessage(error),
      durationMs: Date.now() - started,
    });
    throw error;
  }
}

export async function runFreshTrial(options: {
  whalelife: string;
  catalog: string;
  version: string;
  report: TrialReport;
  id?: string;
  title?: string;
}): Promise<void> {
  const id = options.id ?? PLUGIN_ID;
  const title = options.title ?? PLUGIN_TITLE;
  let trial: RunningTrial | undefined;
  let primaryError: unknown;
  try {
    await performCheck(options.report, "启动正式试装工具", async () => {
      trial = await startCommunityTrial({
        whalelife: options.whalelife,
        catalog: options.catalog,
        version: options.version,
        id,
      });
      return trial.base;
    });
    const cookie = await loginLocal(trial!.base);

    await performCheck(options.report, "安装并启用", async () => {
      const plugin = await waitForPlugin(trial!.base, cookie, id, {
        status: "active",
        enabled: true,
        version: options.version,
      });
      return `版本 ${plugin.version}，状态 ${plugin.status}`;
    });

    await performCheck(options.report, "设置页渲染", async () => {
      const page = await pluginPage(trial!.base, cookie, id, title);
      return `${page.path}，${page.bytes} 字节`;
    });

    let originalIdentity = "";
    await performCheck(options.report, "保存非秘密设置", async () => {
      const before = await readPluginState(trial!.base, cookie, id);
      originalIdentity = identityCode(before);
      const saved = await savePluginSettings(trial!.base, cookie, id, TEST_SETTINGS);
      assertSettings(saved, TEST_SETTINGS);
      if (identityCode(saved) !== originalIdentity) throw new Error("保存设置后鱼码发生变化");
      return `鱼码 ${originalIdentity}，授权码保持为空`;
    });

    await performCheck(options.report, "重载后保留设置和鱼码", async () => {
      await pluginAction(trial!.base, cookie, id, "reload");
      await waitForPlugin(trial!.base, cookie, id, {
        status: "active",
        enabled: true,
        version: options.version,
      });
      const state = await readPluginState(trial!.base, cookie, id);
      assertSettings(state, TEST_SETTINGS);
      if (identityCode(state) !== originalIdentity) throw new Error("重载后鱼码发生变化");
      await pluginPage(trial!.base, cookie, id, title);
      return "设置、鱼码与设置页均保留";
    });

    await performCheck(options.report, "停用与重新启用", async () => {
      await pluginAction(trial!.base, cookie, id, "stop");
      await waitForPlugin(trial!.base, cookie, id, {
        status: "stopped",
        enabled: false,
        version: options.version,
      });
      await pluginAction(trial!.base, cookie, id, "start");
      await waitForPlugin(trial!.base, cookie, id, {
        status: "active",
        enabled: true,
        version: options.version,
      });
      const state = await readPluginState(trial!.base, cookie, id);
      assertSettings(state, TEST_SETTINGS);
      if (identityCode(state) !== originalIdentity) throw new Error("重新启用后鱼码发生变化");
      return "停用、重新启用后状态与持久数据正常";
    });
  } catch (error) {
    primaryError = error;
  } finally {
    if (trial) {
      try {
        const cleanup = await finishCommunityTrial(trial);
        const ok = cleanup.exitCode === 0 && cleanup.leftover.length === 0;
        options.report.checks.push({
          name: "关闭并清理临时实例",
          status: ok ? "pass" : "fail",
          detail: ok
            ? "退出码 0，未留下临时目录"
            : `退出码 ${cleanup.exitCode}，残留 ${cleanup.leftover.join("、") || "无"}`,
        });
        if (!ok && !primaryError) primaryError = new Error("临时实例未正常关闭或清理");
      } catch (error) {
        options.report.checks.push({
          name: "关闭并清理临时实例",
          status: "fail",
          detail: errorMessage(error),
        });
        if (!primaryError) primaryError = error;
      }
    }
  }
  if (primaryError) throw primaryError;
}

export async function localConsoleHelpers(base: string): Promise<{
  cookie: string;
  status: HostStatus;
  login: () => Promise<string>;
}> {
  const cookie = await loginLocal(base);
  return { cookie, status: await hostStatus(base, cookie), login: () => loginLocal(base) };
}

export async function localPluginState(
  base: string,
  cookie: string,
  id = PLUGIN_ID,
): Promise<PluginState> {
  return readPluginState(base, cookie, id);
}

export async function localSaveSettings(
  base: string,
  cookie: string,
  id = PLUGIN_ID,
): Promise<PluginState> {
  return savePluginSettings(base, cookie, id, TEST_SETTINGS);
}

export async function localPluginPage(
  base: string,
  cookie: string,
  id = PLUGIN_ID,
  title = PLUGIN_TITLE,
): Promise<{ path: string; bytes: number }> {
  return pluginPage(base, cookie, id, title);
}

export function assertSavedTestSettings(state: PluginState): void {
  assertSettings(state, TEST_SETTINGS);
}

export function assertIdentityCode(state: PluginState, expected: string): void {
  if (identityCode(state) !== expected) throw new Error("鱼码与升级前不一致");
}

export function localIdentityCode(state: PluginState): string {
  return identityCode(state);
}

export async function localSaveUpgradeSettings(
  base: string,
  cookie: string,
  id = PLUGIN_ID,
): Promise<PluginState> {
  return savePluginSettings(base, cookie, id, UPGRADE_SETTINGS);
}

export function assertUpgradeSettings(state: PluginState): void {
  assertSettings(state, UPGRADE_SETTINGS);
}
