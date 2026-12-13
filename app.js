'use strict';

/*
 * データ構造
 * state.items[id] = { id, title, memo, done, parentId, children: [id], deps: [id], expanded }
 *   deps = この項目をクリアする前に完了が必要な項目（前提）
 * state.roots = 大項目の id 配列（表示順）
 */

const STORAGE_KEY = 'tree-todo-v1';

let state = load();

// 保存しないUI状態
const ui = {
  memoOpen: new Set(),
  depOpen: new Set(),
  addingTo: null,   // 子項目追加入力を出している親 id
  editing: null,    // タイトル編集中の id
  depFilter: {},    // id -> 絞り込み文字列
};

// ---------- 永続化 ----------
function load() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const data = JSON.parse(raw);
      if (data && data.items && Array.isArray(data.roots)) return data;
    }
  } catch (e) {
    console.error('読み込み失敗', e);
  }
  return { items: {}, roots: [] };
}

function save() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  if (window.syncNotifyChange) window.syncNotifyChange(); // sync.js へ変更を通知
}

// ---------- モデル操作 ----------
function newId() {
  return 'i' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function addItem(title, parentId = null) {
  title = title.trim();
  if (!title) return null;
  const id = newId();
  state.items[id] = { id, title, memo: '', done: false, parentId, children: [], deps: [], expanded: false };
  if (parentId) {
    state.items[parentId].children.push(id);
    state.items[parentId].expanded = true;
  } else {
    state.roots.push(id);
  }
  save();
  return id;
}

function collectSubtree(id, out = []) {
  out.push(id);
  for (const c of state.items[id].children) collectSubtree(c, out);
  return out;
}

function deleteItem(id) {
  const item = state.items[id];
  const ids = new Set(collectSubtree(id));
  const siblings = item.parentId ? state.items[item.parentId].children : state.roots;
  siblings.splice(siblings.indexOf(id), 1);
  for (const x of ids) delete state.items[x];
  // 他の項目からの前提参照も消す
  for (const it of Object.values(state.items)) {
    it.deps = it.deps.filter(d => !ids.has(d));
  }
  save();
}

function prereqs(id) {
  return state.items[id].deps.map(d => state.items[d]).filter(Boolean);
}

function dependents(id) {
  return Object.values(state.items).filter(it => it.deps.includes(id));
}

function pendingPrereqs(id) {
  return prereqs(id).filter(p => !p.done);
}

// from から前提を辿って target に到達できるか（循環チェック用）
function reaches(from, target, seen = new Set()) {
  if (from === target) return true;
  if (seen.has(from)) return false;
  seen.add(from);
  const it = state.items[from];
  return !!it && it.deps.some(d => reaches(d, target, seen));
}

// id の前提に cand を追加してよいか
function canAddDep(id, cand) {
  return id !== cand && !reaches(cand, id);
}

function pathOf(id) {
  const parts = [];
  let cur = state.items[id];
  while (cur) {
    parts.unshift(cur.title);
    cur = cur.parentId ? state.items[cur.parentId] : null;
  }
  return parts;
}

// ツリー表示順で全項目
function allInOrder() {
  const out = [];
  const walk = ids => ids.forEach(id => { out.push(id); walk(state.items[id].children); });
  walk(state.roots);
  return out;
}

function countDone(id) {
  let total = 0, done = 0;
  for (const c of collectSubtree(id).slice(1)) {
    total++;
    if (state.items[c].done) done++;
  }
  return { total, done };
}

// ---------- 描画ヘルパ ----------
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

// ---------- 描画 ----------
const treeEl = document.getElementById('tree');
const emptyEl = document.getElementById('empty');

let pendingFocus = null; // 描画後にフォーカスする要素

function render() {
  const scrollY = window.scrollY;
  pendingFocus = null;
  treeEl.replaceChildren(...state.roots.map(renderNode));
  emptyEl.hidden = state.roots.length > 0;
  window.scrollTo(0, scrollY);
  if (pendingFocus) {
    pendingFocus.focus({ preventScroll: true });
    if (pendingFocus.select && pendingFocus.value) pendingFocus.select();
  }
}

function renderNode(id) {
  const it = state.items[id];
  const pending = pendingPrereqs(id);
  const hasDeps = it.deps.length > 0;
  const blocked = !it.done && pending.length > 0;
  const unlocked = !it.done && hasDeps && pending.length === 0;
  const warn = it.done && pending.length > 0;
  const { total, done } = countDone(id);

  const rowClass = ['row', blocked && 'blocked', unlocked && 'unlocked', warn && 'warn', it.done && 'done']
    .filter(Boolean).join(' ');

  const toggle = h('button', {
    type: 'button',
    class: 'toggle' + (it.children.length ? '' : ' leaf'),
    title: it.expanded ? '閉じる' : '開く',
    onclick: () => { it.expanded = !it.expanded; if (!it.expanded && ui.addingTo === id) ui.addingTo = null; save(); render(); },
  }, it.expanded ? '▼' : '▶');

  const checkbox = h('input', {
    type: 'checkbox',
    checked: it.done,
    disabled: blocked,
    title: blocked ? '前提項目が未完了: ' + pending.map(p => p.title).join(', ') : '',
    onchange: e => { it.done = e.target.checked; save(); render(); },
  });

  let titleEl;
  if (ui.editing === id) {
    titleEl = h('input', {
      type: 'text', class: 'title-edit', value: it.title,
      onkeydown: e => {
        if (e.key === 'Enter') e.target.blur();
        if (e.key === 'Escape') { ui.editing = null; render(); }
      },
      onblur: e => {
        if (ui.editing !== id) return;
        const v = e.target.value.trim();
        if (v) it.title = v;
        ui.editing = null; save(); render();
      },
    });
    pendingFocus = titleEl;
  } else {
    titleEl = h('span', {
      class: 'title', title: 'ダブルクリックで編集',
      ondblclick: () => { ui.editing = id; render(); },
    }, it.title);
  }

  const badges = [];
  if (blocked) badges.push(h('span', { class: 'badge lock', title: pending.map(p => p.title).join(', ') }, `🔒 前提あと${pending.length}`));
  if (unlocked) badges.push(h('span', { class: 'badge open' }, '✓ 着手OK'));
  if (warn) badges.push(h('span', { class: 'badge', title: '完了済みだが前提が未完了' }, '⚠'));
  if (total) badges.push(h('span', { class: 'badge', title: '配下の完了数' }, `${done}/${total}`));
  if (it.memo.trim()) badges.push(h('span', { class: 'badge', title: it.memo }, '📝'));

  const actions = h('div', { class: 'actions' },
    it.expanded && h('button', {
      type: 'button', class: 'add', title: '下の項目を追加',
      onclick: () => { ui.addingTo = id; render(); },
    }, '＋'),
    h('button', {
      type: 'button', title: 'メモ', class: ui.memoOpen.has(id) ? 'active' : '',
      onclick: () => { toggleSet(ui.memoOpen, id); render(); },
    }, '📝'),
    h('button', {
      type: 'button', title: '関連（前提）設定', class: ui.depOpen.has(id) ? 'active' : '',
      onclick: () => { toggleSet(ui.depOpen, id); render(); },
    }, '🔗'),
    h('button', {
      type: 'button', title: '名前を変更',
      onclick: () => { ui.editing = id; render(); },
    }, '✎'),
    h('button', {
      type: 'button', title: '削除',
      onclick: () => {
        const n = collectSubtree(id).length - 1;
        const msg = n ? `「${it.title}」と配下の${n}項目を削除する？` : `「${it.title}」を削除する？`;
        if (confirm(msg)) { deleteItem(id); render(); }
      },
    }, '🗑'),
  );

  const li = h('li', { 'data-id': id },
    h('div', { class: rowClass, id: 'row-' + id }, toggle, checkbox, titleEl, ...badges, actions),
    ui.memoOpen.has(id) && renderMemo(it),
    ui.depOpen.has(id) && renderDeps(it),
  );

  if (it.expanded) {
    const ul = h('ul', { class: 'children' }, ...it.children.map(renderNode));
    if (ui.addingTo === id) ul.append(renderAddRow(id));
    li.append(ul);
  }
  return li;
}

function renderAddRow(parentId) {
  const input = h('input', {
    type: 'text', placeholder: '下の項目を追加（Enterで連続追加 / Escで閉じる）',
    onkeydown: e => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        if (addItem(input.value, parentId)) render();
      } else if (e.key === 'Escape') {
        ui.addingTo = null; render();
      }
    },
  });
  pendingFocus = input;
  return h('li', {},
    h('div', { class: 'add-row' },
      input,
      h('button', { type: 'button', onclick: () => { if (addItem(input.value, parentId)) render(); } }, '追加'),
      h('button', { type: 'button', onclick: () => { ui.addingTo = null; render(); } }, '閉じる'),
    ),
  );
}

function renderMemo(it) {
  return h('div', { class: 'panel' },
    h('h4', {}, 'メモ'),
    h('textarea', {
      value: it.memo,
      placeholder: 'メモを書く（自動保存）',
      oninput: e => {
        const had = !!it.memo.trim();
        it.memo = e.target.value; save();
        if (had !== !!it.memo.trim()) { // 📝バッジの有無が変わったときだけ再描画
          const pos = e.target.selectionStart;
          render();
          const ta = document.querySelector(`li[data-id="${it.id}"] > .panel textarea`);
          if (ta) { ta.focus(); ta.setSelectionRange(pos, pos); }
        }
      },
    }),
  );
}

function renderDeps(it) {
  const filter = (ui.depFilter[it.id] || '').toLowerCase();
  const search = h('input', {
    type: 'text', class: 'dep-search', placeholder: '項目を絞り込み', value: ui.depFilter[it.id] || '',
    oninput: e => {
      ui.depFilter[it.id] = e.target.value;
      const pos = e.target.selectionStart;
      render();
      const again = document.querySelector(`#dep-search-${it.id}`);
      if (again) { again.focus(); again.setSelectionRange(pos, pos); }
    },
  });
  search.id = 'dep-search-' + it.id;

  const list = h('div', { class: 'dep-list' });
  for (const cid of allInOrder()) {
    if (cid === it.id) continue;
    const path = pathOf(cid);
    if (filter && !path.join(' ').toLowerCase().includes(filter)) continue;
    const checked = it.deps.includes(cid);
    const allowed = checked || canAddDep(it.id, cid);
    list.append(h('label', { class: allowed ? '' : 'disabled', title: allowed ? '' : '循環するので設定不可' },
      h('input', {
        type: 'checkbox', checked, disabled: !allowed,
        onchange: e => {
          if (e.target.checked) { if (canAddDep(it.id, cid)) it.deps.push(cid); }
          else it.deps = it.deps.filter(d => d !== cid);
          save(); render();
        },
      }),
      path.length > 1 && h('span', { class: 'path' }, path.slice(0, -1).join(' › ') + ' › '),
      h('span', {}, path[path.length - 1]),
      state.items[cid].done && ' ✅',
    ));
  }
  if (!list.childElementCount) list.append(h('div', { class: 'path' }, '該当なし'));

  const deps = dependents(it.id);
  return h('div', { class: 'panel' },
    h('h4', {}, 'この項目の前提（チェックした項目が完了しないとクリアできない）'),
    search,
    list,
    h('div', { class: 'dep-sub' },
      h('h4', {}, '前提：'),
      prereqs(it.id).length ? linkList(prereqs(it.id)) : h('span', { class: 'path' }, 'なし'),
      h('h4', { style: 'margin-top:6px' }, 'この項目を待っている項目：'),
      deps.length ? linkList(deps) : h('span', { class: 'path' }, 'なし'),
    ),
  );
}

function linkList(items) {
  return h('div', {}, ...items.flatMap((p, i) => [
    i ? '、' : '',
    h('button', { type: 'button', class: 'link' + (p.done ? ' done-item' : ''), onclick: () => reveal(p.id) },
      p.title + (p.done ? ' ✅' : '')),
  ]));
}

// 対象項目まで祖先を開いてスクロール＆ハイライト
function reveal(id) {
  let cur = state.items[id];
  while (cur && cur.parentId) {
    cur = state.items[cur.parentId];
    cur.expanded = true;
  }
  save(); render();
  const row = document.getElementById('row-' + id);
  if (!row) return;
  row.scrollIntoView({ behavior: 'smooth', block: 'center' });
  row.classList.add('flash');
  setTimeout(() => row.classList.remove('flash'), 1200);
}

function toggleSet(set, v) {
  set.has(v) ? set.delete(v) : set.add(v);
}

// ---------- トップレベル操作 ----------
document.getElementById('root-form').addEventListener('submit', e => {
  e.preventDefault();
  const input = document.getElementById('root-input');
  if (addItem(input.value)) { input.value = ''; render(); }
});

function setAllExpanded(v) {
  for (const it of Object.values(state.items)) it.expanded = v;
  if (!v) ui.addingTo = null;
  save(); render();
}
document.getElementById('expand-all').addEventListener('click', () => setAllExpanded(true));
document.getElementById('collapse-all').addEventListener('click', () => setAllExpanded(false));

document.getElementById('export').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
  const a = h('a', { href: URL.createObjectURL(blob), download: `todo-${new Date().toISOString().slice(0, 10)}.json` });
  a.click();
  URL.revokeObjectURL(a.href);
});

document.getElementById('import').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!data || typeof data.items !== 'object' || !Array.isArray(data.roots)) throw new Error('形式が違う');
    if (!confirm('今のデータを上書きしてインポートする？')) return;
    state = data;
    save(); render();
  } catch (err) {
    alert('インポート失敗: ' + err.message);
  }
});

render();
