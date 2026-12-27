/*! Copyright (c) 2026 Pond Letter contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { createServer } from "node:http";
import { once } from "node:events";
import type { TestContext } from "node:test";
import type { PluginHandler } from "whalelife";
import { PondService } from "../src/service.ts";
import { PondStore } from "../src/store.ts";
import { registerWeb } from "../src/web.ts";
import { fakeContext, MemoryFiles, MemoryTransport } from "./helpers.ts";

/** Exercise the plugin's real page and HTTP routes. All files, sessions and mail are in memory. */
export async function consoleFixture(t: TestContext, files = new MemoryFiles()) {
  const transport = new MemoryTransport();
  const ctx = fakeContext(files);
  const service = new PondService(ctx, new PondStore(ctx), transport);
  t.after(() => service.dispose());
  const routes = new Map<string, PluginHandler>();
  const register = (method: string) => (path: string, handler: PluginHandler) => {
    const key = method + " " + path;
    routes.set(key, handler);
    return () => { routes.delete(key); };
  };
  ctx.web = { page: register("GET"), api: register("POST") };
  await service.init();
  await registerWeb(ctx, service);

  const server = createServer(async (req, res) => {
    const handler = routes.get(req.method + " " + (req.url || "").split("?")[0]);
    if (!handler) return res.writeHead(404).end();
    await handler(req, res, { signal: ctx.signal });
  });
  t.after(async () => {
    if (!server.listening) return;
    const stopped = once(server, "close");
    server.close();
    server.closeAllConnections();
    await stopped;
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("无法启动本机测试服务");
  const base = "http://127.0.0.1:" + address.port + "/plugins/pond-letter/";
  const api = async (path: string, body?: unknown) => {
    const result = await fetch(base + "api/" + path, body === undefined ? {} : {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (result.status === 404) throw Error("没有注册接口 " + path);
    return await result.json() as any;
  };
  return { service, transport, files, base, api };
}

export const peer = {
  code: "wl-seawind001", name: "海盐", remark: "风铃", email: "seawind@qq.com",
  publicKey: "test-key", autoSend: false, addedAt: "2026-04-05T10:00:00.000Z",
};

export const incoming = {
  id: "l_summer", direction: "in", fromName: peer.name, fromCode: peer.code, fromEmail: peer.email,
  toName: "小鲸", toEmail: "little@qq.com", subject: "", status: "received",
  body: "夏天就快过去了。".repeat(22) + "Windmill 海边的风车还在转。",
  sentAt: "2026-09-03T10:00:00.000Z", receivedAt: "2026-09-03T10:01:00.000Z",
};

export const outgoing = {
  id: "l_hello", direction: "out", fromName: "小鲸", fromCode: "wl-little0012", fromEmail: "little@qq.com",
  toName: peer.name, toCode: peer.code, toEmail: peer.email, subject: "", status: "sent",
  body: "今年也去看花火大会吧。", sentAt: "2026-09-01T10:00:00.000Z", pondName: "夏日小队",
};

export async function mailboxFiles() {
  const files = new MemoryFiles();
  await files.config.save("state.json", {
    version: 1, friends: [peer], letters: [outgoing, incoming, { ...incoming, id: "l_wave", body: "去海边吧。" }],
  });
  await files.config.save("settings.json", {
    email: "little@qq.com", displayName: "小鲸", authCode: "memory-only",
  });
  return files;
}
