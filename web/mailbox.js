/*! Copyright (c) 2026 Pond Letter contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { avatar, icon, sticker } from "./desk.js";

export function createMailbox({
  $, api, el, toast, getState, isVisible, isEditing, refresh, stateChanged, labelForCode,
  sanctionBadge, observedLetterTime, compareConversationDescending, fmtTime, fmtClock, fmtDayLabel,
  openLetter, closeLetter, getSelection, openCompose, switchTab,
}) {
  const folders = ["inbox", "outbox", "starred"];
  const list = $("mail-list");
  const scroll = $("mail-scroll");
  const filter = $("mail-filter");
  const search = $("mail-search");
  const sort = $("mail-sort");
  const readAll = $("read-all");
  let folder = "inbox";
  let ascending = false;
  let limit = 50;
  let results = [];
  let hits = null;
  let searching = false;
  let errorMessage = "";
  let searchTimer;
  let request = 0;
  let source = "";
  let marking = false;
  let multi = false;
  const picked = new Set();
  const inverse = { read: "unread", unread: "read", star: "unstar", unstar: "star" };
  const actionLabel = { read: "标为已读", unread: "标为未读", star: "添加星标", unstar: "取消星标" };

  function setMulti(value) {
    picked.clear();
    multi = value;
    if (value && (getSelection() || $("tab-mail").hasAttribute("aria-busy"))) closeLetter(false);
    render();
    (value ? $("multi-exit") : $("multi-toggle")).focus({ preventScroll: true });
  }

  function toggleItem(id) {
    if (marking) return;
    if (picked.has(id)) picked.delete(id);
    else picked.add(id);
    render();
  }

  function renderMulti() {
    $("multi-bar").hidden = !multi;
    $("multi-toggle").hidden = multi;
    if (!multi) return;
    // A search refresh temporarily empties results before the server responds.
    if (!searching && !errorMessage) {
      const valid = new Set(results.map((item) => item.id));
      for (const id of picked) if (!valid.has(id)) picked.delete(id);
    }
    const selected = results.filter((item) => picked.has(item.id));
    const incoming = selected.filter((l) => l.direction === "in");
    $("multi-count").textContent = "已选 " + picked.size + " 封";
    const selectAll = $("multi-all");
    selectAll.textContent = "全选 " + results.length;
    selectAll.title = "选择当前筛选结果中的全部 " + results.length + " 封，包括尚未加载的信件";
    selectAll.setAttribute("aria-label", selectAll.title);
    selectAll.disabled = marking || !results.length || selected.length === results.length;
    $("multi-clear").disabled = marking || !picked.size;
    const available = {
      read: incoming.some((l) => !l.readAt), unread: incoming.some((l) => l.readAt),
      star: selected.some((l) => !l.starred), unstar: selected.some((l) => l.starred),
    };
    for (const action of Object.keys(available)) {
      const button = $("multi-" + action);
      button.disabled = marking || !available[action];
      button.onclick = () => mark((action === "read" || action === "unread" ? incoming : selected).map((l) => l.id), action, true);
    }
  }

  function searchText() {
    return search.value.trim().replace(/\s+/g, " ");
  }

  function highlighted(text) {
    const query = searchText();
    const index = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
    if (index < 0) return text;
    return [text.slice(0, index), el("mark", { text: text.slice(index, index + query.length) }), text.slice(index + query.length)];
  }

  function runSearch() {
    const id = ++request;
    clearTimeout(searchTimer);
    const query = searchText();
    searching = !!query;
    hits = null;
    errorMessage = "";
    render();
    if (!query) return;
    searchTimer = setTimeout(async () => {
      try {
        const data = await api("/letters-search", { method: "POST", body: { query } });
        if (id !== request) return;
        hits = new Map(data.matches.map((item) => [item.id, item.preview]));
      } catch (error) {
        if (id !== request) return;
        errorMessage = error.message;
      }
      if (id !== request) return;
      searching = false;
      render();
    }, 150);
  }

  function resetPosition() {
    scroll.scrollTop = 0;
    limit = 50;
    if (getSelection() || $("tab-mail").hasAttribute("aria-busy")) closeLetter(false);
  }

  function clearFilter() {
    picked.clear();
    filter.value = "all";
    search.value = "";
    resetPosition();
    runSearch();
  }

  function changeFolder(next) {
    if (folder !== next || filter.value !== "all") picked.clear();
    folder = next;
    filter.value = "all";
    resetPosition();
    render();
  }

  function timeLabel(iso) {
    const day = fmtDayLabel(iso);
    if (day === "今天") return fmtClock(iso);
    if (day === "昨天") return day;
    const date = new Date(iso);
    const sameYear = date.getFullYear() === new Date().getFullYear();
    return fmtTime(iso).slice(sameYear ? 5 : 0, 10).replaceAll("-", "/");
  }

  function row(item) {
    const incoming = item.direction === "in";
    const code = incoming ? item.fromCode : item.toCode;
    const label = labelForCode(code, incoming ? item.fromName : item.toName);
    const when = observedLetterTime(item);
    const unread = incoming && !item.readAt;
    const selected = multi ? picked.has(item.id) : item.id === getSelection();
    const body = hits?.get(item.id) ?? item.preview ?? "";
    const badge = item.status === "failed"
      ? el("span", { class: "badge warn", text: "失败" })
      : item.pondName ? el("span", { class: "badge", text: item.pondName, title: item.pondName }) : null;
    return el("div", {
      class: "mail-row" + (unread ? " unread" : "") + (selected ? " selected" : ""),
      dataset: { id: item.id },
    },
    el("button", {
      type: "button", class: "mail-item", "aria-current": multi ? undefined : String(selected),
      role: multi ? "checkbox" : undefined, "aria-checked": multi ? String(selected) : undefined,
      disabled: multi && marking,
      "aria-label": [incoming ? (unread ? "未读" : "已读") : "", multi && item.starred ? "已加星标" : "", incoming ? "来自" : "寄给", label, body].filter(Boolean).join(" "),
      onClick: () => multi ? toggleItem(item.id) : openLetter(item.id),
    },
    multi ? el("span", { class: "pick-slot", "aria-hidden": "true" }, el("span", { class: "pick-box" }, selected ? icon("check") : null)) : avatar(code),
    el("span", { class: "mail-caption" },
      el("span", { class: "mail-top" },
        el("span", { class: "mail-from", title: label }, !incoming ? "致 " : "", highlighted(label)),
        badge, sanctionBadge(code),
        multi && unread ? el("span", { class: "multi-unread-dot", "aria-hidden": "true", title: "未读" }) : null,
        multi && item.starred ? el("span", { class: "multi-star-marker", "aria-hidden": "true", title: "已加星标" }, icon("star")) : null,
        el("time", { class: "mail-time", text: timeLabel(when), datetime: when, title: fmtTime(when) })),
      el("span", { class: "mail-preview" }, highlighted(body)))),
    multi ? null : starButton(item));
  }

  function starButton(item) {
    const title = item.starred ? "取消星标" : "添加星标";
    return el("button", {
      type: "button", class: "icon-btn star-btn", title, "aria-label": title,
      "aria-pressed": String(!!item.starred), disabled: marking,
      onClick: () => mark([item.id], item.starred ? "unstar" : "star"),
    }, icon("star"));
  }

  async function mark(ids, action, undo = false, reverting = false) {
    if (marking || !ids.length) return;
    marking = true;
    render();
    try {
      const { changedIds, at } = await api("/letters-mark", { method: "POST", body: { ids, action } });
      const { inbox, outbox } = getState().letters;
      const changed = new Set(changedIds);
      for (const item of [...inbox, ...outbox]) {
        if (!changed.has(item.id)) continue;
        if (action === "read") item.readAt = at;
        if (action === "unread") delete item.readAt;
        if (action === "star") item.starred = true;
        if (action === "unstar") delete item.starred;
      }
      marking = false;
      stateChanged();
      if (undo && changedIds.length) {
        toast("已" + actionLabel[action] + " " + changedIds.length + " 封信", "info", {
          label: "撤销", run: () => mark(changedIds, inverse[action], false, true),
        });
      } else if (reverting) toast("本次更改已撤销", "ok");
      else if (action === "unread") toast("已恢复为未读", "ok");
      else if (folder === "starred" && action === "unstar") toast("已取消星标");
    } catch (error) {
      toast(error.message, "error", reverting ? {
        label: "重试撤销", run: () => mark(ids, action, false, true),
      } : null);
      await refresh({ silent: true });
    } finally {
      marking = false;
      render();
    }
  }

  function showEmpty(filtered) {
    const empty = $("mail-empty");
    empty.classList.toggle("hidden", !!results.length);
    if (results.length) return;
    const noFriends = !getState().friends.length;
    const message = errorMessage || (searching ? "正在查找…" : filtered ? "没有符合条件的信件" :
      folder === "starred" ? "点亮信件旁的小星星，就能在这里找到它。" :
      folder === "outbox" ? "还没有寄出的信。" : "还没有来信。");
    const button = (text, onClick) => el("button", { type: "button", class: "btn small", text, onClick });
    const action = errorMessage ? button("重新查找", runSearch) :
      filtered ? button("清除筛选", clearFilter) :
      folder === "starred" ? button("去收件箱", () => changeFolder("inbox")) :
      noFriends ? button("去加鱼友", () => switchTab("friends")) : button("写一封信", () => openCompose());
    empty.replaceChildren(sticker(filtered ? "find" : "sleep"), el("span", { text: message }));
    if (!searching) empty.append(action);
  }

  function render() {
    const state = getState();
    if (!state) return;
    const { inbox, outbox } = state.letters;
    const all = [...inbox, ...outbox];
    const key = JSON.stringify([all.map((l) => l.id), state.friends.map((f) => [f.code, f.name, f.remark])]);
    if (key !== source) {
      source = key;
      if (searchText()) return runSearch();
    }
    for (const name of folders) {
      const button = $("view-" + name + "-btn");
      button.classList.toggle("active", folder === name);
      button.setAttribute("aria-pressed", String(folder === name));
    }
    filter.querySelector('[value="failed"]').hidden = folder === "inbox";
    filter.querySelector('[value="unread"]').hidden = folder === "outbox";
    const active = folder === "starred" ? all.filter((l) => l.starred) : state.letters[folder];
    const filtered = !!searchText() || filter.value !== "all";
    results = searching || errorMessage ? [] : active.filter((item) => {
      if (hits && !hits.has(item.id)) return false;
      if (filter.value === "unread") return item.direction === "in" && !item.readAt;
      if (filter.value === "pond") return !!item.pondName;
      if (filter.value === "failed") return item.status === "failed";
      return true;
    }).sort(compareConversationDescending);
    if (ascending) results.reverse();

    $("mail-count").textContent = searching ? "" : results.length + " 封";
    const unread = results.filter((l) => l.direction === "in" && !l.readAt).map((l) => l.id);
    renderMulti();
    readAll.disabled = marking;
    readAll.hidden = multi || !unread.length;
    readAll.title = "将当前结果中的 " + unread.length + " 封未读来信标记为已读";
    readAll.replaceChildren(icon("read"), filtered || folder === "starred" ? "结果已读" : "全部已读");
    readAll.onclick = () => mark(unread, "read", true);
    const previous = scroll.scrollTop;
    const focus = document.activeElement;
    const focusedId = focus?.closest(".mail-row")?.dataset.id;
    list.replaceChildren(...results.slice(0, limit).map(row));
    if (results.length > limit) {
      list.append(el("button", {
        type: "button", class: "text-btn show-more",
        text: "加载更多（还有 " + (results.length - limit) + " 封）",
        onClick: () => {
          const next = limit;
          limit += 50;
          render();
          list.querySelectorAll(".mail-item")[next]?.focus({ preventScroll: true });
        },
      }));
    }
    showEmpty(filtered);
    scroll.scrollTop = previous;
    if (focusedId) {
      const selector = focus.classList.contains("star-btn") ? ".star-btn" : ".mail-item";
      list.querySelector('[data-id="' + CSS.escape(focusedId) + '"] ' + selector)?.focus({ preventScroll: true });
    }
  }

  for (const folder of folders) {
    $("view-" + folder + "-btn").addEventListener("click", () => changeFolder(folder));
  }
  $("multi-toggle").addEventListener("click", () => setMulti(true));
  $("multi-exit").addEventListener("click", () => setMulti(false));
  $("multi-all").addEventListener("click", () => {
    for (const item of results) picked.add(item.id);
    render();
  });
  $("multi-clear").addEventListener("click", () => { picked.clear(); render(); });
  filter.addEventListener("change", () => { picked.clear(); resetPosition(); render(); });
  search.addEventListener("input", () => { picked.clear(); resetPosition(); runSearch(); });
  sort.addEventListener("click", () => {
    ascending = !ascending;
    sort.title = ascending ? "切换到最新在前" : "切换到最早在前";
    sort.setAttribute("aria-label", sort.title);
    sort.classList.toggle("ascending", ascending);
    resetPosition();
    render();
  });
  document.addEventListener("keydown", (event) => {
    if (!isVisible() || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || document.querySelector("dialog[open]")) return;
    if (event.key === "Escape" && multi) {
      event.preventDefault();
      setMulti(false);
      return;
    }
    if (event.key === "/" && !event.shiftKey && !isEditing()) {
      event.preventDefault();
      if (getSelection() && !search.getClientRects().length) closeLetter(false);
      search.focus();
      search.select();
    }
    if (event.key === "Escape" && document.activeElement === search) {
      event.preventDefault();
      clearFilter();
      search.blur();
    }
    if (event.key === "Enter" && document.activeElement === search && results.length) {
      if (multi) toggleItem(results[0].id); else openLetter(results[0].id);
    }
  });
  function reveal(letter) {
    if (multi) setMulti(false);
    let index = results.findIndex((item) => item.id === letter.id);
    if (index < 0) {
      folder = letter.direction === "in" ? "inbox" : "outbox";
      clearFilter();
      index = results.findIndex((item) => item.id === letter.id);
    }
    if (index >= limit) { limit = index + 1; render(); }
    return results.map((item) => item.id);
  }
  function jumpTo(name) {
    picked.clear();
    folder = name === "starred" ? "starred" : "inbox";
    search.value = "";
    filter.value = name === "unread" ? "unread" : "all";
    resetPosition();
    runSearch();
    $("view-" + folder + "-btn").focus({ preventScroll: true });
  }
  return { render, mark, starButton, reveal, searchText, jumpTo };
}
