/*! Copyright (c) 2026 Pond Letter contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { avatar, icon, promptAction } from "./desk.js";

export function createComposer({ $, el, api, getState, applyState, refresh, toast, friendLabel, isPrivacyError, fmtTime }) {
  const dialog = $("compose-panel");
  const editor = $("compose-body");
  const select = $("compose-to");
  const send = $("compose-send-btn");
  const save = $("compose-save-btn");
  const quote = $("compose-quote");
  const notice = $("compose-error");
  let current;
  let original;
  let busy = false;
  let initial = "";
  let recipients = [];
  const snapshot = () => JSON.stringify([select.value, editor.value, current?.replyTo]);
  const dirty = () => dialog.open && snapshot() !== initial;

  function error(text = "") {
    notice.hidden = !text;
    notice.textContent = text;
  }

  function fields() {
    const value = select.value;
    const splitAt = value.indexOf(":");
    return {
      toType: value === "members" ? "members" : splitAt < 0 ? "friend" : value.slice(0, splitAt),
      toId: splitAt < 0 ? undefined : value.slice(splitAt + 1),
      replyTo: current.replyTo || undefined,
      body: editor.value,
    };
  }

  function displayTargets() {
    const state = getState();
    const { toType, toId } = fields();
    const pond = state.ponds.find((item) => item.id === toId);
    const group = toType === "pond" || toType === "members";
    const members = toType === "members" ? original?.members : pond?.members;
    const targets = group
      ? (members || []).filter((m) => m.code !== state.identity.code)
      : toId ? [{ code: toId }] : [];
    const skipped = [];
    recipients = [];
    for (const member of targets) {
      const friend = state.friends.find((item) => item.code === member.code);
      if (friend) recipients.push(friend);
      else skipped.push(member.name || member.code);
    }
    const hint = $("compose-to-hint");
    hint.replaceChildren();
    if (group && recipients.length) {
      hint.append(el("div", { class: "recipients" },
        el("strong", { text: "实际投递 " + recipients.length + " 位" }),
        recipients.map((f) => el("span", { title: f.code }, avatar(f.code), friendLabel(f)))));
    }
    if (skipped.length) hint.append(el("div", { text: "不在鱼友列表，不会投递给 " + skipped.join("、") }));
    if (!recipients.length && select.value) hint.append("暂时无法投递给此对象。");
    if (!state.configured) hint.append("请先配置邮箱，现在可以存为私人草稿。");
    if (!select.value && !state.friends.length) hint.append("还没有鱼友，可以先存草稿，稍后再选收信人。");
    if (current.replyTo && !original) hint.append("找不到原信，可改为新信继续编辑。");
    hint.hidden = !hint.childNodes.length;
    send.disabled = !state.configured || !recipients.length || busy || (current.replyTo && !original);
    select.disabled = busy || !!current.replyTo;
  }

  function updateStatus() {
    $("compose-count").textContent = editor.value.length + " / 4000";
    $("compose-status").textContent = dirty() ? "尚未保存" : current.id ? "已存入私人草稿" : "草稿只保存在本机";
  }

  function populateTargets() {
    const { friends, ponds } = getState();
    select.replaceChildren(el("option", { value: "", text: "选择一位鱼友或一个鱼塘" }));
    const addGroup = (label, items) => {
      if (items.length) select.appendChild(el("optgroup", { label }, items.map(([value, text]) => el("option", { value, text }))));
    };
    addGroup("鱼友", friends.map((f) => ["friend:" + f.code, friendLabel(f) + " · " + f.code]));
    addGroup("鱼塘", ponds.map((p) => ["pond:" + p.id, p.name + " · " + p.members.length + " 位成员"]));
    if (current.toType === "members") {
      select.appendChild(el("option", { value: "members", text: "回复全部 · " + (original?.pondName || "原信成员") }));
      select.value = "members";
    } else if (current.toId) {
      const key = current.toType + ":" + current.toId;
      select.value = key;
      if (!select.value) {
        select.appendChild(el("option", { value: key, text: "收信对象已不在列表中" }));
        select.value = key;
      }
    }
    $("compose-title").textContent = current.toType === "members" ? "回复全部" : current.replyTo ? "回信" : "写一封信";
    $("compose-hint").textContent = current.replyTo ? "只寄出你写下的正文" : "鱼塘邮局";
    $("detach-reply").hidden = !current.replyTo;
    quote.hidden = !current.replyTo || !original;
    quote.querySelector("pre").textContent = original?.body || "";
    displayTargets();
  }

  async function chooseReplyDraft(matches, context) {
    const picker = $("reply-drafts");
    const choices = $("reply-choices");
    const opener = document.activeElement;
    const isGroup = context.toType === "members";
    const friend = getState().friends.find((f) => f.code === context.toId);
    const target = isGroup
      ? "回复全部" + (context.letter?.pondName ? " · " + context.letter.pondName : "")
      : context.toType === "pond"
        ? "鱼塘 · " + (getState().ponds.find((p) => p.id === context.toId)?.name || "原鱼塘")
        : "回信给 " + friendLabel(friend, context.letter?.fromName || context.toId);
    $("reply-drafts-title").textContent = "继续上次回信？";
    $("reply-drafts-target").textContent = target;
    $("reply-drafts-target").title = target;
    $("reply-scope-note").textContent = matches.length + " 份匹配的私人草稿";
    choices.replaceChildren();
    for (const [index, draft] of matches.entries()) {
      const when = fmtTime(draft.updatedAt);
      const plain = draft.body.trim().replace(/\s+/g, " ");
      const preview = plain.length > 100 ? plain.slice(0, 100) + "…" : plain;
      choices.append(el("label", { class: "reply-choice" },
        el("input", { type: "radio", name: "reply-draft", value: String(index), checked: index === 0,
          "aria-label": when + "，" + preview }),
        el("span", { class: "reply-choice-text" }, el("time", { datetime: draft.updatedAt, text: "修改于 " + when }), el("span", { class: "reply-choice-preview", text: preview }))));
    }
    picker.returnValue = "";
    const answer = new Promise((resolve) => picker.addEventListener("close", () => {
      const index = choices.querySelector("input:checked")?.value;
      const choice = picker.returnValue;
      choices.replaceChildren();
      if (choice !== "resume" && choice !== "new" && opener?.isConnected) opener.focus({ preventScroll: true });
      resolve(choice === "resume" ? matches[index] : choice === "new" ? false : null);
    }, { once: true }));
    picker.showModal();
    choices.scrollTop = 0;
    choices.querySelector("input:checked")?.focus({ preventScroll: true });
    return answer;
  }

  async function open(context = {}) {
    if (!getState() || dialog.open || busy) return;
    // Entering from the private drafts box already identifies an exact revision.
    if (!context.id && context.replyTo) {
      const matches = (getState().compositions || []).filter((draft) =>
        draft.replyTo === context.replyTo && draft.toType === context.toType && draft.toId === context.toId
      ).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      if (matches.length) {
        busy = true;
        let choice;
        try { choice = await chooseReplyDraft(matches, context); } finally { busy = false; }
        if (choice == null) return;
        if (choice) context = { ...choice, letter: context.letter };
      }
    }
    current = { ...context };
    original = context.letter;
    if (context.replyTo && !original) {
      busy = true;
      try {
        const data = await api("/letter?id=" + encodeURIComponent(context.replyTo) + "&markRead=0");
        original = data.letter;
      } catch {
        original = null;
      } finally {
        busy = false;
      }
    }
    editor.value = context.body || "";
    quote.open = false;
    error();
    populateTargets();
    initial = context.body && !context.id ? "" : snapshot();
    updateStatus();
    $("toast").classList.add("hidden");
    dialog.showModal();
    (select.value ? editor : select).focus({ preventScroll: true });
    dialog.scrollTop = 0;
  }

  function close() {
    dialog.close();
    editor.value = "";
    quote.querySelector("pre").textContent = "";
    select.replaceChildren();
    current = null;
    original = null;
    recipients = [];
    initial = "";
    error();
  }

  async function requestClose() {
    if (busy || !dialog.open) return;
    if (!dirty()) return close();
    const saveable = !!editor.value.trim();
    const answer = await promptAction(saveable
      ? "存入私人草稿后，可以在「草稿」里继续写。鱼看不到这份草稿。"
      : "关闭会放弃本次修改，已保存的原稿仍会保留。", {
      title: "还有未保存的修改", accept: saveable ? "存草稿并关闭" : "放弃修改",
      cancel: "继续编辑", alternative: saveable ? "放弃修改" : "", danger: !saveable,
    });
    if (answer === "discard" || (answer && !saveable)) close();
    else if (answer) await savePrivate(true);
  }

  function setBusy(value) {
    busy = value;
    for (const id of ["compose-cancel-btn", "compose-cancel-btn-2", "detach-reply"]) $(id).disabled = value;
    editor.readOnly = value;
    save.disabled = value;
    select.disabled = value || !!current?.replyTo;
    if (value) send.disabled = true;
    else if (dialog.open) displayTargets();
  }

  async function savePrivate(closeAfterSave) {
    if (busy || !dialog.open) return;
    if (!editor.value.trim()) return error("写点内容再存草稿吧。");
    error();
    setBusy(true);
    try {
      const { composition } = await api("/composition", {
        method: "POST", body: { action: "save", id: current.id, revision: current.revision, ...fields() },
      });
      current = composition;
      initial = snapshot();
      const state = getState();
      state.compositions = [composition, ...state.compositions.filter((item) => item.id !== composition.id)];
      updateStatus();
      if (closeAfterSave) close();
      applyState(state);
      toast("已存入私人草稿", "ok");
    } catch (err) {
      error(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function submit(event) {
    event.preventDefault();
    if (busy || send.disabled) return;
    const payload = {
      ...fields(), body: editor.value.trim(),
      compositionId: current.id, compositionRevision: current.revision,
      expectedRecipientCodes: recipients.map((item) => item.code),
    };
    if (!payload.body) return error("请填写正文");
    error();
    setBusy(true);
    try {
      if (payload.toType !== "friend") {
        const confirmed = await promptAction(recipients.map((f) => friendLabel(f) + " · " + f.code).join("\n"), {
          title: "确认分别寄给这 " + recipients.length + " 位鱼友？", accept: "确认群发",
        });
        if (!confirmed) return;
      }
      let data;
      try {
        data = await api("/letters-send", { method: "POST", body: payload });
      } catch (err) {
        if (!isPrivacyError(err)) throw err;
        if (!await promptAction(err.message, { title: "寄出前再确认一下", accept: "仍然寄出", cancel: "返回修改", danger: true })) return;
        data = await api("/letters-send", { method: "POST", body: { ...payload, confirmPrivate: true } });
      }
      close();
      applyState(data.state);
      const errors = data.errors || [];
      toast(errors.length ? "已寄出 " + data.sent + " 封。" + errors.join(" · ") :
        data.sent === 1 ? "信已寄出" : "已寄出 " + data.sent + " 封信", errors.length ? "error" : "ok");
    } catch (err) {
      error(err.message);
      await refresh({ silent: true });
    } finally {
      setBusy(false);
    }
  }

  function renderPrivate() {
    const state = getState();
    const items = state.compositions || [];
    $("private-count").textContent = items.length + " / 50";
    $("private-drafts").replaceChildren(...items.map((item) => {
      const name = item.toType === "members" ? "回复全部" :
        item.toType === "pond" ? state.ponds.find((pond) => pond.id === item.toId)?.name :
        item.toId ? friendLabel(state.friends.find((f) => f.code === item.toId), item.toId) : "";
      const recipient = item.toId || item.replyTo ? "寄给 " + (name || "已移除的鱼塘") : "未选择收信人";
      return el("div", { class: "item-card personal-draft" },
        el("div", { class: "item-head" },
          el("div", {}, el("div", { class: "item-title", text: recipient }),
            el("div", { class: "item-sub", text: "保存于 " + fmtTime(item.updatedAt) })),
          el("div", { class: "item-actions" },
            el("button", { type: "button", class: "btn small", onClick: () => open(item) }, icon("edit"), "续写"),
            el("button", { type: "button", class: "icon-btn", "aria-label": "删除私人草稿", title: "删除私人草稿",
              onClick: () => removePrivate(item) }, icon("trash")))),
        el("p", { class: "personal-preview", text: item.body.slice(0, 160) }));
    }));
    $("private-section").hidden = !items.length;
  }

  async function removePrivate(item) {
    if (!await promptAction("删除后无法恢复这份私人草稿。", { title: "删除草稿？", accept: "删除", danger: true })) return;
    try {
      await api("/composition", { method: "POST", body: { action: "remove", id: item.id, revision: item.revision } });
      await refresh({ silent: true });
      toast("草稿已删除", "ok");
    } catch (err) {
      toast(err.message, "error");
    }
  }

  select.addEventListener("change", () => { displayTargets(); error(); updateStatus(); });
  editor.addEventListener("input", () => { error(); updateStatus(); });
  $("compose-form").addEventListener("submit", submit);
  $("compose-cancel-btn").addEventListener("click", requestClose);
  $("compose-cancel-btn-2").addEventListener("click", requestClose);
  $("detach-reply").addEventListener("click", () => {
    current = { ...current, toType: "friend", toId: undefined, replyTo: undefined };
    original = null;
    populateTargets();
    updateStatus();
    select.focus();
  });
  save.addEventListener("click", () => savePrivate(true));
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); void requestClose(); });
  dialog.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      void savePrivate(false);
    }
  });
  window.addEventListener("beforeunload", (event) => {
    if (dirty()) { event.preventDefault(); event.returnValue = ""; }
  });
  return { open, renderPrivate };
}
