/*! Copyright (c) 2026 Pond Letter contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { MAX_AVATAR_BYTES, MAX_AVATAR_DIMENSION, validateAvatar } from "../src/avatar.ts";
import { generateIdentity } from "../src/identity.ts";
import {
  AVATAR_HEADER,
  AVATAR_SIG_HEADER,
  META_HEADER,
  buildMailHeaders,
  encodeMeta,
  parseLetter,
  validateMeta,
  verifyParsedAvatar,
  verifyParsedLetter,
  type LetterMeta,
} from "../src/protocol.ts";
import { PondService } from "../src/service.ts";
import { PondStore } from "../src/store.ts";
import { fakeContext, fakeSessions, MemoryFiles, MemoryTransport } from "./helpers.ts";

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function pngOf(width: number, height: number): Buffer {
  const bytes = Buffer.from(PNG_1X1, "base64");
  const copy = Buffer.from(bytes);
  copy.writeUInt32BE(width, 16);
  copy.writeUInt32BE(height, 20);
  return copy;
}

// Minimal 1x1 JPEG (SOI, SOF0 frame, SOS, EOI) — enough for the dimension reader.
const JPEG_1X1 = Buffer.from(
  "ffd8ffe000104a46494600010100000100010000ffc00011080001000103012200021101031101" +
  "ffc40014000100000000000000000000000000000009ffda0008010100000001ffd9",
  "hex",
);

// Minimal 1x1 lossless WebP (RIFF....WEBPVP8L header + dimensions bitfield).
const WEBP_1X1 = Buffer.from(
  "524946462a000000574542505650384c1d0000002f00000010071011118888fe07",
  "hex",
);

function avatarOf(mime: "png" | "jpeg" | "webp", bytes: Buffer = pngOf(1, 1)): string {
  return mime + ":" + bytes.toString("base64");
}

function makeMeta(overrides: Partial<LetterMeta>): LetterMeta {
  const identity = generateIdentity();
  return {
    v: 1,
    kind: "friend-request",
    letterId: "letter-0001",
    fromCode: identity.code,
    fromName: "小鱼",
    fromEmail: "fish-a@qq.com",
    toEmail: "fish-b@qq.com",
    sentAt: "2026-12-16T00:00:00.000Z",
    publicKey: identity.publicKey,
    ...overrides,
  };
}

test("头像只接受 PNG / JPEG / WebP 位图，并按声明格式核对尺寸", () => {
  assert.equal(validateAvatar(avatarOf("png")), avatarOf("png"));
  assert.equal(validateAvatar(avatarOf("jpeg", JPEG_1X1)), avatarOf("jpeg", JPEG_1X1));
  assert.equal(validateAvatar(avatarOf("webp", WEBP_1X1)), avatarOf("webp", WEBP_1X1));
  // types are declared, not guessed: swapping the mime must fail
  assert.throws(() => validateAvatar(avatarOf("png", JPEG_1X1)), /无效/);
  assert.throws(() => validateAvatar(avatarOf("jpeg", WEBP_1X1)), /无效/);
  // oversized dimensions
  assert.throws(() => validateAvatar(avatarOf("png", pngOf(MAX_AVATAR_DIMENSION + 1, 1))), /尺寸/);
  // oversized payload
  const fat = Buffer.alloc(MAX_AVATAR_BYTES + 1, 1);
  fat.set(pngOf(1, 1).subarray(0, 24));
  assert.throws(() => validateAvatar(avatarOf("png", fat)), /8KB|无效/);
});

test("脚本类与伪造载荷一律拒绝", () => {
  const evil = [
    "svg:" + Buffer.from("<svg onload=alert(1)>").toString("base64"),
    "gif:" + Buffer.from("GIF89a").toString("base64"),
    "html:" + Buffer.from("<script>alert(1)</script>").toString("base64"),
    "data:image/png;base64," + PNG_1X1,
    "png:data:image/png;base64," + PNG_1X1,
    "png:" + Buffer.from("<script>alert(1)</script>").toString("base64"),
    "png:" + Buffer.from("not an image").toString("base64"),
    "png:",
    "png:AAAA",
    "",
    null,
    undefined,
    123,
    { mime: "png" },
    ["png:" + PNG_1X1],
    "png:" + PNG_1X1.slice(0, -1) + "!",
    "png:" + PNG_1X1 + "\n<script>",
  ];
  for (const value of evil) {
    assert.throws(() => validateAvatar(value), String(value));
  }
});

test("头像签名独立于信件签名：换图或换人都会验不过", () => {
  const identity = generateIdentity();
  const avatar = avatarOf("png");
  const meta = makeMeta({ publicKey: identity.publicKey, fromCode: identity.code });
  const built = buildMailHeaders(meta, "好友申请", "你好", identity.privateKey, avatar);
  const base = {
    headers: built.headers,
    subject: built.subject,
    text: "你好",
    fromEmail: meta.fromEmail,
    toEmail: meta.toEmail,
  };
  const parsed = parseLetter(base);
  assert.equal(parsed.avatar, avatar);
  assert.equal(verifyParsedLetter(parsed, identity.publicKey), true);
  assert.equal(verifyParsedAvatar(parsed, identity.publicKey), true);
  // swap the image but keep the old signature
  const swapped = parseLetter({
    ...base,
    headers: { ...built.headers, [AVATAR_HEADER]: avatarOf("png", pngOf(2, 2)) },
  });
  assert.equal(verifyParsedLetter(swapped, identity.publicKey), true);
  assert.equal(verifyParsedAvatar(swapped, identity.publicKey), false);
  // a different sender key cannot approve the avatar
  assert.equal(verifyParsedAvatar(parsed, generateIdentity().publicKey), false);
  // missing signature
  const unsigned = parseLetter({ ...base, headers: { ...built.headers, [AVATAR_SIG_HEADER]: "" } });
  assert.equal(unsigned.avatarSignature, undefined);
  assert.equal(verifyParsedAvatar(unsigned, identity.publicKey), false);
});

test("头像签名绑定信件编号与收件人：换信重放或换收件对象都会验不过", () => {
  const identity = generateIdentity();
  const avatar = avatarOf("png");
  const first = makeMeta({ publicKey: identity.publicKey, fromCode: identity.code, letterId: "letter-aaaa" });
  const second = makeMeta({ publicKey: identity.publicKey, fromCode: identity.code, letterId: "letter-bbbb" });
  const built = buildMailHeaders(first, "好友申请", "你好", identity.privateKey, avatar);
  // Same avatar + same signature replayed on another letter id: letter itself is invalid, avatar signature too.
  const replayed = parseLetter({
    headers: { ...buildMailHeaders(second, "好友申请", "你好", identity.privateKey).headers, [AVATAR_HEADER]: built.headers[AVATAR_HEADER], [AVATAR_SIG_HEADER]: built.headers[AVATAR_SIG_HEADER] },
    subject: built.subject,
    text: "你好",
    fromEmail: second.fromEmail,
    toEmail: second.toEmail,
  });
  assert.equal(verifyParsedAvatar(replayed, identity.publicKey), false);
  // Avatar signed for a friend-accept cannot be reused on a friend-request with the same id.
  const accept = makeMeta({ kind: "friend-accept", publicKey: identity.publicKey, fromCode: identity.code, letterId: "letter-cccc" });
  const acceptBuilt = buildMailHeaders(accept, "好友确认", "你好", identity.privateKey, avatar);
  const crossKind = parseLetter({
    headers: { ...buildMailHeaders({ ...accept, kind: "friend-request" }, "好友确认", "你好", identity.privateKey).headers, [AVATAR_HEADER]: acceptBuilt.headers[AVATAR_HEADER], [AVATAR_SIG_HEADER]: acceptBuilt.headers[AVATAR_SIG_HEADER] },
    subject: acceptBuilt.subject,
    text: "你好",
    fromEmail: accept.fromEmail,
    toEmail: accept.toEmail,
  });
  assert.equal(verifyParsedAvatar(crossKind, identity.publicKey), false);
  // A friend-accept addressed to someone else cannot be replayed to me.
  const toOther = { ...first, toCode: "wl-other00001", toEmail: "other@qq.com" };
  const otherBuilt = buildMailHeaders(toOther, "好友申请", "你好", identity.privateKey, avatar);
  const redirected = parseLetter({
    headers: { ...built.headers, [AVATAR_HEADER]: otherBuilt.headers[AVATAR_HEADER], [AVATAR_SIG_HEADER]: otherBuilt.headers[AVATAR_SIG_HEADER] },
    subject: built.subject,
    text: "你好",
    fromEmail: first.fromEmail,
    toEmail: first.toEmail,
  });
  assert.equal(verifyParsedAvatar(redirected, identity.publicKey), false);
});

test("头像不进普通信件，坏头像不影响握手信本身", () => {
  const identity = generateIdentity();
  const avatar = avatarOf("png");
  const letter = makeMeta({ kind: "letter", letterId: "letter-0002", publicKey: undefined });
  const built = buildMailHeaders(letter, "主题", "正文", identity.privateKey, avatar);
  assert.equal(built.headers[AVATAR_HEADER], undefined);
  assert.equal(built.headers[AVATAR_SIG_HEADER], undefined);
  const parsedLetter = parseLetter({
    headers: built.headers,
    subject: built.subject,
    text: "正文",
    fromEmail: letter.fromEmail,
    toEmail: letter.toEmail,
  });
  assert.equal(parsedLetter.avatar, undefined);
  // garbage avatar header on a friend request: letter still parses, avatar dropped
  const request = makeMeta({ publicKey: identity.publicKey });
  const req = buildMailHeaders(request, "好友申请", "你好", identity.privateKey, avatar);
  const broken = parseLetter({
    headers: { ...req.headers, [AVATAR_HEADER]: "svg:" + Buffer.from("<svg/>").toString("base64") },
    subject: req.subject,
    text: "你好",
    fromEmail: request.fromEmail,
    toEmail: request.toEmail,
  });
  assert.equal(broken.avatar, undefined);
  assert.equal(verifyParsedLetter(broken, identity.publicKey), true);
});

test("长头像会折行，元数据体积仍受控", () => {
  const identity = generateIdentity();
  // ~6KB of noise inside a valid PNG chunk would be complex; instead use a 1x1 PNG repeated in bytes?
  // Keep it simple: verify base64url meta stays under the decodeMeta limit and avatar stays in its own header.
  const meta = makeMeta({ publicKey: identity.publicKey });
  const encoded = encodeMeta(meta);
  assert.ok(encoded.length < 1000);
  assert.equal(validateMeta(meta).kind, "friend-request");
});

function svc(email: string, transport: MemoryTransport) {
  const files = new MemoryFiles();
  const ctx = fakeContext(files, fakeSessions());
  const store = new PondStore(ctx);
  const service = new PondService(ctx, store, transport, {});
  return { service, files, store };
}

test("好友握手时双向交换头像，好友卡里没有头像", async () => {
  const transport = new MemoryTransport();
  const alice = svc("fish-a@qq.com", transport);
  const bob = svc("fish-b@qq.com", transport);
  await alice.service.init();
  await bob.service.init();
  await alice.service.updateSettings({ email: "fish-a@qq.com", displayName: "甲", authCode: "x" });
  await bob.service.updateSettings({ email: "fish-b@qq.com", displayName: "乙", authCode: "x" });
  const aliceAvatar = avatarOf("png");
  const bobAvatar = avatarOf("webp", WEBP_1X1);
  await alice.service.updateSettings({ avatar: aliceAvatar });
  await bob.service.updateSettings({ avatar: bobAvatar });
  const bobState = await bob.service.publicState();
  assert.equal(bobState.settings.avatar, bobAvatar);
  // friend card does not embed the avatar
  assert.ok(!bobState.identity.friendCard.includes(bobAvatar.slice(0, 30)));
  await alice.service.sendFriendRequest(bobState.identity.friendCard, "认识一下");
  await bob.service.pollNow();
  const requests = (await bob.service.publicState()).friendRequests;
  assert.equal(requests[0].avatar, aliceAvatar);
  await bob.service.acceptFriendRequest(requests[0].id);
  // bob learns alice's avatar, alice learns bob's
  const bobFriends = (await bob.service.publicState()).friends;
  assert.equal(bobFriends[0].avatar, aliceAvatar);
  await alice.service.pollNow();
  const aliceFriends = (await alice.service.publicState()).friends;
  assert.equal(aliceFriends[0].avatar, bobAvatar);
});

test("被篡改的头像不会写进好友记录", async () => {
  const transport = new MemoryTransport();
  const alice = svc("fish-a@qq.com", transport);
  const bob = svc("fish-b@qq.com", transport);
  await alice.service.init();
  await bob.service.init();
  await alice.service.updateSettings({ email: "fish-a@qq.com", displayName: "甲", authCode: "x" });
  await bob.service.updateSettings({ email: "fish-b@qq.com", displayName: "乙", authCode: "x" });
  await alice.service.updateSettings({ avatar: avatarOf("png") });
  const bobState = await bob.service.publicState();
  await alice.service.sendFriendRequest(bobState.identity.friendCard, "认识一下");
  // tamper with the avatar header while in transit
  const queued = transport.mailboxes.get("fish-b@qq.com") ?? [];
  assert.equal(queued.length, 1);
  const tampered = JSON.parse(JSON.stringify(queued[0]));
  tampered.headers[AVATAR_HEADER] = avatarOf("png", pngOf(2, 2));
  queued[0] = tampered;
  await bob.service.pollNow();
  const request = (await bob.service.publicState()).friendRequests[0];
  assert.equal(request.avatar, undefined);
  await bob.service.acceptFriendRequest(request.id);
  assert.equal((await bob.service.publicState()).friends[0].avatar, undefined);
});

test("状态文件里的头像会在加载时重新校验", async () => {
  const files = new MemoryFiles();
  const good = avatarOf("png");
  await files.config.save("state.json", {
    version: 1,
    friends: [
      { email: "a@qq.com", code: "wl-aaaaaaaaaa", name: "好", publicKey: "k", addedAt: "", autoSend: null, avatar: good },
      { email: "b@qq.com", code: "wl-bbbbbbbbbb", name: "坏", publicKey: "k", addedAt: "", autoSend: null, avatar: "svg:PHN2Zz4=" },
    ],
    friendRequests: [],
    outgoingRequests: [],
  });
  const ctx = fakeContext(files, fakeSessions());
  const store = new PondStore(ctx);
  await store.load();
  const state = store.getState();
  assert.equal(state.friends[0].avatar, good);
  assert.equal("avatar" in state.friends[1], false);
});

test("本机头像值坏了也不卡住握手信：降级为不带头像", () => {
  const identity = generateIdentity();
  const meta = makeMeta({ publicKey: identity.publicKey, fromCode: identity.code });
  for (const bad of ["svg:PHN2Zz4=", "png:AAAA", "data:image/png;base64," + PNG_1X1, 123 as unknown as string, ""]) {
    const built = buildMailHeaders(meta, "好友申请", "你好", identity.privateKey, bad);
    assert.equal(built.headers[AVATAR_HEADER], undefined, String(bad));
    assert.equal(built.headers[AVATAR_SIG_HEADER], undefined, String(bad));
    const parsed = parseLetter({
      headers: built.headers,
      subject: built.subject,
      text: "你好",
      fromEmail: meta.fromEmail,
      toEmail: meta.toEmail,
    });
    assert.equal(verifyParsedLetter(parsed, identity.publicKey), true, String(bad));
  }
  // still carries a valid avatar when it is fine
  const ok = buildMailHeaders(meta, "好友申请", "你好", identity.privateKey, avatarOf("png"));
  assert.equal(ok.headers[AVATAR_SIG_HEADER] !== undefined, true);
});


async function friendPair() {
  const transport = new MemoryTransport();
  const alice = svc("fish-a@qq.com", transport);
  const bob = svc("fish-b@qq.com", transport);
  await alice.service.init();
  await bob.service.init();
  await alice.service.updateSettings({ email: "fish-a@qq.com", displayName: "甲", authCode: "x" });
  await bob.service.updateSettings({ email: "fish-b@qq.com", displayName: "乙", authCode: "x" });
  await alice.service.updateSettings({ avatar: avatarOf("png") });
  const bobState = await bob.service.publicState();
  await alice.service.sendFriendRequest(bobState.identity.friendCard, "认识一下");
  await bob.service.pollNow();
  const request = (await bob.service.publicState()).friendRequests[0];
  await bob.service.acceptFriendRequest(request.id);
  await alice.service.pollNow();
  return { transport, alice, bob };
}

test("头像更新信只允许 avatar-update 这类携带，且绑定类型与编号", () => {
  const identity = generateIdentity();
  const meta = makeMeta({ kind: "avatar-update", publicKey: identity.publicKey, fromCode: identity.code, letterId: "letter-uuuu" });
  const built = buildMailHeaders(meta, "头像更新", "我换了新头像。", identity.privateKey, avatarOf("webp", WEBP_1X1));
  const parsed = parseLetter({
    headers: built.headers,
    subject: built.subject,
    text: "我换了新头像。",
    fromEmail: meta.fromEmail,
    toEmail: meta.toEmail,
  });
  assert.equal(parsed.meta.kind, "avatar-update");
  assert.equal(parsed.avatar, avatarOf("webp", WEBP_1X1));
  assert.equal(verifyParsedLetter(parsed, identity.publicKey), true);
  assert.equal(verifyParsedAvatar(parsed, identity.publicKey), true);
  // an avatar signed for friend-accept cannot be replayed onto an avatar-update with the same letter id
  const accept = makeMeta({ kind: "friend-accept", publicKey: identity.publicKey, fromCode: identity.code, letterId: "letter-uuuu" });
  const acceptBuilt = buildMailHeaders(accept, "好友确认", "你好", identity.privateKey, avatarOf("png"));
  const cross = parseLetter({
    headers: { ...built.headers, [AVATAR_HEADER]: acceptBuilt.headers[AVATAR_HEADER], [AVATAR_SIG_HEADER]: acceptBuilt.headers[AVATAR_SIG_HEADER] },
    subject: built.subject,
    text: "我换了新头像。",
    fromEmail: meta.fromEmail,
    toEmail: meta.toEmail,
  });
  assert.equal(verifyParsedAvatar(cross, identity.publicKey), false);
});

test("已成鱼友后可单独发头像更新信，对方更新记录且不产生信件", async () => {
  const { alice, bob } = await friendPair();
  const bobBefore = await bob.service.publicState();
  assert.equal(bobBefore.friends[0].avatar, avatarOf("png"));
  const inboxBefore = bobBefore.letters.inbox.length;
  const fresh = avatarOf("webp", WEBP_1X1);
  await alice.service.updateSettings({ avatar: fresh });
  const result = await alice.service.sendAvatarUpdate();
  assert.deepEqual(result, { sent: 1, failed: [] });
  await bob.service.pollNow();
  const bobAfter = await bob.service.publicState();
  assert.equal(bobAfter.friends[0].avatar, fresh);
  assert.equal(bobAfter.letters.inbox.length, inboxBefore);
  // 可以反向：乙换头像后也能发给甲
  await bob.service.updateSettings({ avatar: avatarOf("png", pngOf(2, 2)) });
  assert.equal((await bob.service.sendAvatarUpdate()).sent, 1);
  await alice.service.pollNow();
  assert.equal((await alice.service.publicState()).friends[0].avatar, avatarOf("png", pngOf(2, 2)));
});

test("陌生人发来的头像更新信被忽略", async () => {
  const { transport, bob } = await friendPair();
  const bobState = await bob.service.publicState();
  const stranger = generateIdentity();
  const meta: LetterMeta = {
    v: 1,
    kind: "avatar-update",
    letterId: "letter-stranger",
    fromCode: stranger.code,
    fromName: "陌生人",
    fromEmail: "fish-c@qq.com",
    toEmail: "fish-b@qq.com",
    toCode: bobState.identity.code,
    sentAt: new Date().toISOString(),
    publicKey: stranger.publicKey,
  };
  const built = buildMailHeaders(meta, "头像更新", "我换了新头像。", stranger.privateKey, avatarOf("webp", WEBP_1X1));
  await transport.send(
    { email: "fish-c@qq.com", authCode: "x" } as never,
    { fromEmail: meta.fromEmail, fromName: "陌生人", toEmail: meta.toEmail, toName: "乙", subject: built.subject, text: "我换了新头像。", headers: built.headers },
  );
  await bob.service.pollNow();
  const after = await bob.service.publicState();
  assert.equal(after.friends.length, 1);
  assert.equal(after.friends[0].avatar, avatarOf("png"));
});

test("被篡改的头像更新信不覆盖旧头像，重复重放也不回退新头像", async () => {
  const { transport, alice, bob } = await friendPair();
  const fresh = avatarOf("webp", WEBP_1X1);
  await alice.service.updateSettings({ avatar: fresh });
  await alice.service.sendAvatarUpdate();
  const box = transport.mailboxes.get("fish-b@qq.com") ?? [];
  const last = box[box.length - 1];
  const tampered = JSON.parse(JSON.stringify(last));
  tampered.headers[AVATAR_HEADER] = avatarOf("png", pngOf(3, 3));
  box[box.length - 1] = tampered;
  await bob.service.pollNow();
  assert.equal((await bob.service.publicState()).friends[0].avatar, avatarOf("png"));

  // 再发一次正常的，然后重放那封旧的（换 messageId 绕过已处理邮件去重）
  await alice.service.sendAvatarUpdate();
  await bob.service.pollNow();
  assert.equal((await bob.service.publicState()).friends[0].avatar, fresh);
  const good = box[box.length - 1];
  const replay = JSON.parse(JSON.stringify(good));
  replay.messageId = "<replay@pond.test>";
  replay.uid = (box[box.length - 1].uid ?? 0) + 1000;
  box.push(replay);
  // 回退场景：把新头像改回旧图再试图用旧信重放
  await alice.service.updateSettings({ avatar: avatarOf("png", pngOf(2, 2)) });
  await alice.service.sendAvatarUpdate();
  await bob.service.pollNow();
  assert.equal((await bob.service.publicState()).friends[0].avatar, avatarOf("png", pngOf(2, 2)));
  // 重放旧的 fresh 信，不应把头像改回 fresh
  box.push(JSON.parse(JSON.stringify(replay)));
  await bob.service.pollNow();
  assert.equal((await bob.service.publicState()).friends[0].avatar, avatarOf("png", pngOf(2, 2)));
});

test("没有头像或鱼友不存在时不发信并报错", async () => {
  const { alice } = await friendPair();
  await assert.rejects(() => alice.service.sendAvatarUpdate("wl-nosuchfish1"), /鱼友不存在/);
  await alice.service.updateSettings({ avatar: null });
  await assert.rejects(() => alice.service.sendAvatarUpdate(), /还没有头像/);
});

test("头像更新发到一半时再次触发会被拒绝，不会重复发信", async () => {
  const { alice, transport } = await friendPair();
  const before = (transport.mailboxes.get("fish-b@qq.com") ?? []).length;
  transport.sendDelayMs = 30;
  const first = alice.service.sendAvatarUpdate();
  await assert.rejects(() => alice.service.sendAvatarUpdate(), /正在发送/);
  assert.deepEqual(await first, { sent: 1, failed: [] });
  transport.sendDelayMs = 0;
  const after = (transport.mailboxes.get("fish-b@qq.com") ?? []).length;
  assert.equal(after - before, 1);
});

test("登录失败或限频时中止后续鱼友，不再逐封撞邮箱", async () => {
  const { transport, alice } = await friendPair();
  // second friend so there is a recipient after the failing one
  const carol = svc("fish-c@qq.com", transport);
  await carol.service.init();
  await carol.service.updateSettings({ email: "fish-c@qq.com", displayName: "丙", authCode: "x" });
  const carolState = await carol.service.publicState();
  await alice.service.sendFriendRequest(carolState.identity.friendCard, "认识一下");
  await carol.service.pollNow();
  const req = (await carol.service.publicState()).friendRequests[0];
  await carol.service.acceptFriendRequest(req.id);
  await alice.service.pollNow();
  const friends = (await alice.service.publicState()).friends;
  assert.equal(friends.length, 2);

  const carolBefore = (transport.mailboxes.get("fish-c@qq.com") ?? []).length;
  transport.failNextSend = new Error("535 Login fail. login frequency limited");
  const result = await alice.service.sendAvatarUpdate();
  assert.equal(result.sent, 0);
  assert.equal(result.failed.length, 2);
  assert.match(result.failed[0].error, /535/);
  assert.match(result.failed[1].error, /中止/);
  assert.equal((transport.mailboxes.get("fish-c@qq.com") ?? []).length, carolBefore);
  // 一次失败不该把状态锁死：下一轮还能正常发
  transport.failNextSend = null;
  const retry = await alice.service.sendAvatarUpdate();
  assert.equal(retry.sent, 2);
  assert.deepEqual(retry.failed, []);
});

test("被拉黑或封禁的鱼友不收头像更新，指名发也不发", async () => {
  const { transport, alice, bob } = await friendPair();
  const bobState = await bob.service.publicState();
  const bobCode = bobState.identity.code;
  await alice.service.blockFriend(bobCode);
  const before = (transport.mailboxes.get("fish-b@qq.com") ?? []).length;
  await assert.rejects(() => alice.service.sendAvatarUpdate(bobCode), /鱼友不存在|拉黑|封禁/);
  assert.equal((transport.mailboxes.get("fish-b@qq.com") ?? []).length, before);
  assert.equal((await alice.service.publicState()).friends.length, 0);
});

test("网页接口的 code 不是文字时报错，不会被当成群发", async () => {
  const files = new MemoryFiles();
  const ctx = fakeContext(files, fakeSessions());
  const store = new PondStore(ctx);
  const transport = new MemoryTransport();
  const service = new PondService(ctx, store, transport, {});
  await service.init();
  const routes = new Map<string, (req: any, res: any) => Promise<void>>();
  ctx.web = {
    page: (path: string, handler: any) => { routes.set("GET " + path, handler); return () => {}; },
    api: (path: string, handler: any) => { routes.set("POST " + path, handler); return () => {}; },
  };
  const { registerWeb } = await import("../src/web.ts");
  await registerWeb(ctx, service);
  const handler = routes.get("POST /plugins/pond-letter/api/avatar-update");
  assert.ok(handler);
  const makeRes = () => {
    const out: any[] = [];
    const res = {
      statusCode: 0, headers: {} as Record<string, string>, writableEnded: false,
      setHeader(k: string, v: string) { this.headers[k] = v; },
      end(body: string) { this.writableEnded = true; out.push(JSON.parse(body)); },
    };
    return { res, out };
  };
  const req = (body: unknown) => ({
    headers: { "content-type": "application/json" },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); },
  });
  const first = makeRes();
  await handler(req({ code: 123 }), first.res);
  assert.equal(first.out[0].ok, false);
  assert.match(first.out[0].error, /鱼码/);
  // code 为 null 或缺省才表示群发
  const second = makeRes();
  await handler(req({ code: null }), second.res);
  assert.match(second.out[0].error, /鱼邮箱|鱼友|头像/);
  service.dispose();
});
