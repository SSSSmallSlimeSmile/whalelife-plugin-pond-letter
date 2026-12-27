/*! Copyright (c) 2026 Pond Letter contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { consoleFixture, incoming, outgoing, peer, mailboxFiles } from "./console-fixture.ts";

test("信箱全文检索跨过摘要，支持鱼友备注、鱼码与鱼塘，搜索不已读也不传回整封信", async (t) => {
  const { api } = await consoleFixture(t, await mailboxFiles());
  const search = (query: unknown) => api("letters-search", { query });
  const result = await search("  WINDMILL  ");
  assert.equal(result.ok, true);
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].id, incoming.id);
  assert.match(result.matches[0].preview, /Windmill 海边的风车/);
  assert.ok(result.matches[0].preview.length <= 120);
  assert.doesNotMatch(JSON.stringify(result), /@qq.com|memory-only|fromEmail/);
  assert.equal((await search(peer.remark)).matches.length, 3);
  assert.equal((await search(peer.code)).matches.length, 3);
  assert.equal((await search("小队")).matches[0].id, outgoing.id);
  assert.deepEqual((await search("seawind@qq.com")).matches, []);
  assert.equal((await search(" ")).ok, false);
  assert.equal((await search("长".repeat(81))).ok, false);
  assert.equal((await search(2)).ok, false);
  assert.ok((await api("state")).state.letters.inbox.every((l: any) => !l.readAt));
});

test("只批量标记选中的来信，支持恢复未读，无效选择不产生部分改动", async (t) => {
  const files = await mailboxFiles();
  const { api, service } = await consoleFixture(t, files);
  const mark = (ids: unknown, action: unknown) => api("letters-mark", { ids, action });
  for (const ids of [[], [incoming.id, "missing"], [incoming.id, outgoing.id], [null], "l_wave"]) {
    assert.equal((await mark(ids, "read")).ok, false);
  }
  assert.equal((await mark([incoming.id], "oops")).ok, false);
  assert.equal((await service.unreadCount()).unread, 2);
  const first = await mark([incoming.id], "read");
  assert.deepEqual(first.changedIds, [incoming.id]);
  assert.equal((await service.unreadCount()).unread, 1);
  const second = await mark([incoming.id, "l_wave", "l_wave"], "read");
  assert.deepEqual(second.changedIds, ["l_wave"]);
  assert.equal((await service.unreadCount()).unread, 0);
  assert.equal((await mark(second.changedIds, "unread")).ok, true);
  const loaded = await consoleFixture(t, files);
  const after = await loaded.api("state");
  assert.ok(after.state.letters.inbox.find((l: any) => l.id === incoming.id).readAt);
  assert.equal(after.state.letters.inbox.find((l: any) => l.id === "l_wave").readAt, undefined);
});

test("来信和去信可以本地加星，超过原有 500 封滚动上限时仍能找到星标信", async (t) => {
  const files = await mailboxFiles();
  await files.config.save("state.json", {
    version: 1, friends: [peer], letters: [
      incoming, outgoing, ...Array.from({ length: 498 }, (_, i) => ({ ...incoming, id: "l_" + i, body: "海盐" })),
    ],
  });
  const { api, service } = await consoleFixture(t, files);
  const first = await api("letters-mark", { ids: [incoming.id, outgoing.id], action: "star" });
  assert.deepEqual(first.changedIds, [incoming.id, outgoing.id]);
  for (let i = 0; i < 3; i++) {
    await service.sendOwnerLetter({ toType: "friend", toId: peer.code, body: "你好呀" });
  }
  const reopened = await consoleFixture(t, files);
  const { state } = await reopened.api("state");
  const letter = state.letters.inbox.find((l: any) => l.id === incoming.id);
  assert.ok(letter.starred);
  assert.equal(letter.readAt, undefined);
  assert.ok(state.letters.outbox.find((l: any) => l.id === outgoing.id).starred);
  assert.equal(state.letters.inbox.length + state.letters.outbox.length, 500);
  assert.equal((await reopened.api("letters-mark", { ids: [incoming.id], action: "unstar" })).ok, true);
  assert.ok(!(await reopened.api("state")).state.letters.inbox.find((l: any) => l.id === incoming.id).starred);
  assert.equal((await reopened.service.unreadCount()).unread, state.letters.inbox.length);
});

test("主人存的私人草稿跨重载可续写，不进入鱼的待确认清单，不被旧窗口覆盖或删除", async (t) => {
  const files = await mailboxFiles();
  const { api, service, transport } = await consoleFixture(t, files);
  const content = "我还没想好，这句先不要给鱼看。  \n";
  const draft = { action: "save", body: content, toType: "friend", toId: peer.code, replyTo: incoming.id };
  const { composition } = await api("composition", draft);
  assert.equal(composition.body, content);
  assert.equal(composition.replyTo, incoming.id);
  assert.equal((await service.unreadCount()).pendingDrafts, 0);
  assert.ok(!JSON.stringify(await service.publicState()).includes("先不要给鱼看"));
  assert.equal(transport.mailboxes.size, 0);
  const reopened = await consoleFixture(t, files);
  assert.deepEqual((await reopened.api("state")).state.compositions, [composition]);
  const previous = { id: composition.id, revision: composition.revision };
  const updated = await reopened.api("composition", { ...draft, ...previous, body: "终于写好啦！" });
  assert.equal(updated.composition.id, composition.id);
  assert.ok(updated.composition.revision > composition.revision);
  for (const action of ["save", "remove"]) {
    assert.equal((await reopened.api("composition", { ...draft, ...previous, action })).ok, false);
  }
  assert.equal((await reopened.api("state")).state.compositions[0].body, "终于写好啦！");
  assert.equal((await reopened.api("composition", { action: "remove", id: composition.id, revision: updated.composition.revision })).ok, true);
  assert.deepEqual((await reopened.api("state")).state.compositions, []);
  for (const bad of [{body: ""}, {body: "鲸".repeat(4001)}, {toType: "members", replyTo: ""}, {toType: "other"}]) {
    assert.equal((await reopened.api("composition", { ...draft, ...bad })).ok, false);
  }
  assert.equal((await reopened.api("composition", {action: "save", body: "等想好给谁再寄"})).ok, true);
  assert.equal(reopened.transport.mailboxes.size, 0);
});

test("寄出私人草稿会锁定版本，失败可再编辑，成功只消耗一次", async (t) => {
  const { api, transport, service } = await consoleFixture(t, await mailboxFiles());
  const message = { toType: "friend", toId: peer.code, body: "夹在信封里的小贝壳" };
  const { composition } = await api("composition", { action: "save", ...message });
  const send = (revision: number) => api("letters-send", {
    ...message, compositionId: composition.id, compositionRevision: revision,
  });
  assert.equal((await send(8)).ok, false);
  assert.equal(transport.mailboxes.size, 0);
  const before = service.listLetters({ folder: "outbox" });
  transport.failNextSend = new Error("模拟无法投递");
  assert.equal((await send(composition.revision)).ok, false);
  assert.deepEqual((await api("state")).state.compositions, [composition]);
  assert.deepEqual(service.listLetters({ folder: "outbox" }), before);
  assert.ok(!JSON.stringify(await service.publicState()).includes(message.body));
  assert.deepEqual((await api("letters-search", { query: message.body })).matches, []);
  const attempts = await Promise.all([send(1), send(1)]);
  assert.equal(attempts.filter((item) => item.ok).length, 1);
  assert.equal(transport.mailboxes.get(peer.email)?.length, 1);
  assert.equal(service.listLetters({ folder: "outbox" }).length, before.length + 1);
  assert.deepEqual((await api("state")).state.compositions, []);
  assert.equal((await send(1)).ok, false);
});

test("私人草稿群发部分成功时仍保留每位收件人的结果，不恢复已投递的草稿", async (t) => {
  const files = await mailboxFiles();
  const other = { ...peer, code: "wl-deepsea002", email: "blue@qq.com", name: "小蓝" };
  await files.config.save("state.json", { version: 1, friends: [peer, other] });
  const { api, transport, service } = await consoleFixture(t, files);
  const codes = [peer.code, other.code];
  const saved = await api("ponds", { name: "潮汐", memberCodes: codes });
  const message = { toType: "pond", toId: saved.state.ponds[0].id, body: "晚风捎来一封信" };
  const { composition } = await api("composition", { action: "save", ...message });
  transport.failNextSend = new Error("模拟单个地址投递失败");
  const result = await api("letters-send", {
    ...message, compositionId: composition.id, compositionRevision: composition.revision,
    expectedRecipientCodes: codes,
  });
  assert.equal(result.sent, 1);
  assert.equal(result.failed, 1);
  assert.deepEqual(service.listLetters({ folder: "outbox" }).map(l => l.status).sort(), ["failed", "sent"]);
  assert.deepEqual((await api("state")).state.compositions, []);
});

test("群发预览只读原信，真正投递前若鱼塘成员与确认名单不同则停止", async (t) => {
  const { api, transport } = await consoleFixture(t, await mailboxFiles());
  const original = await api("letter?id=" + incoming.id + "&markRead=0");
  assert.equal(original.letter.readAt, undefined);
  const saved = await api("ponds", { name: "星光", memberCodes: [peer.code] });
  const message = { toType: "pond", toId: saved.state.ponds[0].id, body: "今晚看星星" };
  for (const expectedRecipientCodes of [[], ["wl-someone001"], [peer.code, peer.code], 2]) {
    const result = await api("letters-send", { ...message, expectedRecipientCodes });
    assert.equal(result.ok, false);
    assert.equal(transport.mailboxes.size, 0);
  }
  const sent = await api("letters-send", { ...message, expectedRecipientCodes: [peer.code] });
  assert.equal(sent.sent, 1);
  assert.equal(transport.mailboxes.get(peer.email)?.length, 1);
  assert.ok((await api("letter?id=" + incoming.id)).letter.readAt);
});

test("待确认草稿显示实际收件人，旧标签页不能覆盖、拒绝或寄出已修改的正文或变更后的名单", async (t) => {
  const files = await mailboxFiles();
  const id = "d_stale";
  const old = "旧的内容";
  const body = "新写好的回信";
  await files.config.save("state.json", {
    version: 1, friends: [peer], ponds: [{ id: "p_1", name: "晚风", memberCodes: [peer.code], createdAt: incoming.sentAt }],
    drafts: [{ id, status: "pending", createdBy: "fish", toType: "pond", toName: "晚风", toId: "p_1",
      createdAt: incoming.sentAt, body: old, subject: "" }],
  });
  const { api, transport } = await consoleFixture(t, files);
  const state = (await api("state")).state;
  assert.deepEqual(state.draftReviews, [{ id, recipients: [{ code: peer.code, name: peer.name }], skipped: [] }]);
  assert.equal((await api("draft", { id, body, expectedBody: old })).ok, true);
  assert.equal((await api("draft", { id, body: "另一份修改", expectedBody: old })).ok, false);
  for (const action of ["approve", "reject"]) {
    assert.equal((await api("draft-decide", { id, action, expectedBody: old })).ok, false);
  }
  const approval = { id, action: "approve", expectedBody: body };
  assert.equal((await api("draft-decide", { ...approval, expectedRecipientCodes: ["wl-someone001"] })).ok, false);
  assert.equal(transport.mailboxes.size, 0);
  assert.equal((await api("state")).state.drafts[0].body, body);
  const sent = await api("draft-decide", { ...approval, expectedRecipientCodes: [peer.code] });
  assert.equal(sent.result.sent, 1);
  assert.equal(transport.mailboxes.get(peer.email)?.length, 1);
  assert.deepEqual(sent.state.draftReviews, []);
});
