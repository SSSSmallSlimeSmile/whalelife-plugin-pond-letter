/*! Copyright (c) 2026 Pond Letter contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */


import { avatar, icon, promptAction, sticker } from "./desk.js";

export function createReviews({ $, el, api, getState, applyState, refresh, toast, fmtTime, labelForCode, isPrivacyError }) {
  const notes = new Map();
  const edits = new Map();
  const busy = new Set();
  const edited = (item) => item.body !== item.base;
  const dirty = () => [...edits.values()].some(edited) || [...notes.values()].some(Boolean);
  const button = (text, onClick, disabled, style = "") =>
    el("button", { type: "button", class: "btn small " + style, onClick, disabled, text });

  function recipient(draft) {
    if (draft.toType === "pond") return draft.toName || "鱼塘";
    if (draft.members?.length) return draft.toName || "原信成员";
    return labelForCode(draft.toId, draft.toName);
  }

  function heading(draft, status, style = "") {
    return el("header", { class: "item-head" },
      el("div", { class: "review-address" },
        draft.toType === "pond" || draft.members?.length ? icon("pond") : avatar(draft.toId),
        el("div", {}, el("div", { class: "item-title", text: "寄给 " + recipient(draft) }),
          el("div", { class: "item-sub", text: (draft.createdBy === "fish" ? "鱼起草" : "主人起草") + " · " +
            fmtTime(draft.decidedAt || draft.sentAt || draft.sendingAt || draft.createdAt) }))),
      el("span", { class: "badge " + style, text: status }));
  }

  async function run(id, operation) {
    if (busy.has(id)) return;
    busy.add(id);
    render();
    try {
      await operation();
    } catch (err) {
      toast(err.message, "error");
      await refresh({ silent: true });
    } finally {
      busy.delete(id);
      render();
    }
  }

  function editCard(id, draft, edit) {
    const blocked = busy.has(id);
    const changed = !draft || edit.base !== draft.body;
    const textarea = el("textarea", { rows: "6", maxlength: "4000", value: edit.body, disabled: blocked,
      onInput: (event) => { edit.body = event.target.value; } });
    const cancel = async () => {
      if (edited(edit) && !await promptAction("将舍弃编辑框中还没有保存的改动。", {
        title: "结束编辑？", accept: "舍弃改动", danger: true,
      })) return;
      edits.delete(id);
      render();
    };
    const save = async () => {
      const body = edit.body.trim();
      if (!body) return toast("正文不能为空", "error");
      if (changed && !await promptAction("已展示最新版本。保存将用你的正文替换它。", {
        title: "确定覆盖另一处的修改？", accept: "覆盖并保存", danger: true,
      })) return;
      await run(id, async () => {
        const data = await api("/draft", { method: "POST", body: { id, body, expectedBody: draft.body } });
        edits.delete(id);
        applyState(data.state);
        toast("草稿已保存", "ok");
      });
    };
    return el("article", { class: "item-card", dataset: { review: id } },
      draft ? heading(draft, "编辑中") : null,
      changed ? el("div", { class: "privacy-warning" },
        draft ? "草稿已在别处修改。请先核对最新版本。" : "原草稿已处理，请先复制保留你的修改。",
        draft ? el("pre", { class: "draft-body", text: draft.body }) : null) : null,
      el("label", { class: "field" }, el("span", { text: "正文" }), textarea),
      el("div", { class: "item-actions" },
        button("取消", cancel, blocked), draft ? button("保存", save, blocked, "primary") : null));
  }

  function pendingCard(draft, review) {
    const { id } = draft;
    if (edits.has(id)) return editCard(id, draft, edits.get(id));
    const blocked = busy.has(id);
    const note = el("input", { type: "text", maxlength: "120", placeholder: "备注（可选）", "aria-label": "处理备注",
      disabled: blocked, value: notes.get(id) || "", onInput: () => notes.set(id, note.value) });
    const edit = () => {
      edits.set(id, { base: draft.body, body: draft.body });
      render();
      const row = [...$("drafts-pending").children].find((item) => item.dataset.review === id);
      row?.querySelector("textarea")?.focus();
    };
    const group = draft.toType === "pond" || !!draft.members?.length;
    const names = review.recipients.map((item) => labelForCode(item.code, item.name));
    return el("article", { class: "item-card" },
      heading(draft, blocked ? "处理中" : "等待确认"),
      group && names.length ? el("div", { class: "review-recipients", text: "实际投递 " + names.length + " 位 · " + names.join("、") }) : null,
      review.skipped.length ? el("div", { class: "item-sub", text: "将跳过 " + review.skipped.join("、") }) : null,
      review.error ? el("div", { class: "privacy-warning", text: review.error }) : null,
      draft.privacy?.findings?.length ? el("div", { class: "privacy-warning" },
        el("strong", { text: "隐私提醒" }), draft.privacy.findings.map((finding) => finding.message).join(" ")) : null,
      draft.decisionNote ? el("div", { class: "item-sub", text: draft.decisionNote }) : null,
      draft.error ? el("div", { class: "item-sub", text: "上次寄出失败 · " + draft.error }) : null,
      el("pre", { class: "draft-body", text: draft.body }),
      el("div", { class: "item-actions" }, note,
        button("编辑", edit, blocked),
        button("拒绝", () => decide(draft, review, "reject"), blocked, "danger"),
        button("寄出", () => decide(draft, review, "approve"), blocked || !names.length || !getState().configured, "primary")));
  }

  async function decide(draft, review, action) {
    const { id } = draft;
    const approve = action === "approve";
    if (!approve && !await promptAction("这封草稿会移到已处理记录中，信件不会寄出。", {
      title: "拒绝寄给 " + recipient(draft) + " 的草稿？", accept: "拒绝草稿", danger: true,
    })) return;
    if (approve && (draft.toType === "pond" || draft.members?.length || review.recipients.length > 1)) {
      const names = review.recipients.map((item) => labelForCode(item.code, item.name)).join("、");
      if (!await promptAction(names, { title: "寄给这 " + review.recipients.length + " 位鱼友？", accept: "确认群发" })) return;
    }
    await run(id, async () => {
      const payload = { id, action, note: notes.get(id)?.trim(), expectedBody: draft.body,
        expectedRecipientCodes: review.recipients.map((item) => item.code) };
      let data;
      try {
        data = await api("/draft-decide", { method: "POST", body: payload });
      } catch (err) {
        if (!approve || !isPrivacyError(err)) throw err;
        if (!await promptAction(err.message, { title: "这封信可能包含隐私", accept: "仍然寄出", danger: true })) return;
        data = await api("/draft-decide", { method: "POST", body: { ...payload, confirmPrivate: true } });
      }
      notes.delete(id);
      applyState(data.state);
      if (!approve) return toast("草稿已拒绝", "ok");
      const { sent, errors } = data.result;
      toast(errors?.length ? "已寄出 " + sent + " 封，另有未完成项 · " + errors[0] : "已寄出 " + sent + " 封信", errors?.length ? "error" : "ok");
    });
  }

  function recoveryCard(draft) {
    const blocked = busy.has(draft.id);
    const recover = async (outcome) => {
      const sent = outcome === "sent";
      const message = sent
        ? "请在 QQ 邮箱发件箱核对每位收信人的记录。标记后不会再次寄出。"
        : "请先确认所有收信人都没有投递记录。返回待确认后，仍需你手动确认寄出。";
      if (!await promptAction(message, { title: "已逐一核对发件箱？", accept: sent ? "标记已寄出" : "返回待确认" })) return;
      await run(draft.id, async () => {
        const data = await api("/draft-recover", { method: "POST", body: { id: draft.id, outcome } });
        applyState(data.state);
        toast(sent ? "已标记为已寄出" : "已恢复到待确认", "ok");
      });
    };
    return el("article", { class: "item-card" }, heading(draft, "寄出中或结果待核对", "warn"),
      el("div", { class: "item-sub", text: "插件不会自动重发。请等待寄出完成，如果结果仍不明确，请先核对 QQ 邮箱发件箱。" }),
      el("pre", { class: "draft-body", text: draft.body }),
      draft.error ? el("div", { class: "item-sub", text: draft.error }) : null,
      el("div", { class: "item-actions" },
        button("已核对，标记为已寄出", () => recover("sent"), blocked),
        button("未寄出，返回待确认", () => recover("pending"), blocked)));
  }

  const historyDate = (draft) => Date.parse(draft.decidedAt || draft.sentAt || draft.createdAt);
  function render() {
    const { drafts, draftReviews } = getState();
    const pending = drafts.filter((d) => d.status === "pending");
    const sending = drafts.filter((d) => d.status === "sending");
    const history = drafts.filter((d) => d.status !== "pending" && d.status !== "sending");
    const reviews = new Map(draftReviews.map((review) => [review.id, review]));
    for (const key of notes.keys()) if (!reviews.has(key)) notes.delete(key);
    const list = $("drafts-pending");
    list.replaceChildren(...sending.map(recoveryCard));
    for (const draft of pending) {
      const review = reviews.get(draft.id);
      if (review) list.append(pendingCard(draft, review));
    }
    for (const [id, edit] of edits) {
      if (!reviews.has(id) && edited(edit)) list.append(editCard(id, null, edit));
    }
    if (!list.childElementCount) {
      list.append(el("div", { class: "empty-desk" }, sticker("sleep"),
        el("strong", { text: "没有要确认的信啦" }), "鱼写好需要你过目的信，会放在这里。"));
    }
    $("history-section").hidden = history.length === 0;
    $("history-count").textContent = history.length + " 封";
    $("drafts-history").replaceChildren(...history.sort((a, b) => historyDate(b) - historyDate(a)).map((draft) => {
      const sent = draft.status === "sent";
      return el("details", { class: "item-card" },
        el("summary", {}, heading(draft, sent ? "已寄出" : "已拒绝", sent ? "ok" : "warn"), icon("next")),
        el("pre", { class: "draft-body", text: draft.body }),
        draft.decisionNote ? el("div", { class: "item-sub", text: "备注 · " + draft.decisionNote }) : null,
        draft.error ? el("div", { class: "item-sub", text: draft.error }) : null);
    }));
  }
  return { render, dirty };
}
