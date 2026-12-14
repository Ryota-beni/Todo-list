'use strict';

/*
 * PC・スマホ同期（/api/sync を使う）
 * - 同じ合言葉の端末どうしで state を共有する
 * - 変更は少し待ってまとめて送信。画面に戻ったときと30秒ごとに取得
 * - サーバー側はバージョン比較つき更新。他端末が先に更新していたら(409)どちらを残すか聞く
 * app.js の state / STORAGE_KEY / render を使う
 */

(() => {
  const META_KEY = 'tree-todo-sync';
  const API = '/api/sync';
  const MIN_LEN = 12;
  const POLL_MS = 30000;

  let meta = loadMeta();     // { key, version, dirty }
  let editSeq = 0;           // ローカル変更の通し番号（通信中の変更を検出する）
  let busy = false;
  let pendingPush = false;
  let pushTimer = null;
  let status = { kind: 'off', text: '未設定' };

  const $ = id => document.getElementById(id);

  function loadMeta() {
    try { return JSON.parse(localStorage.getItem(META_KEY)) || {}; } catch { return {}; }
  }
  function saveMeta() {
    if (meta.key) localStorage.setItem(META_KEY, JSON.stringify(meta));
    else localStorage.removeItem(META_KEY);
  }

  // ---------- 通信 ----------
  async function api(method, body) {
    const res = await fetch(API, {
      method,
      headers: { 'X-Sync-Key': meta.key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  }

  function hasLocalData() {
    return state.roots.length > 0;
  }

  // 入力中に画面を描き直すと入力が消えるので、その間はサーバーの内容を反映しない
  function userTyping() {
    const a = document.activeElement;
    return !!a && !!a.closest && !!a.closest('#tree') && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT') && a.type !== 'checkbox';
  }

  function applyRemote(srv) {
    state = srv.data;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); // save() を通さない＝再送しない
    meta.version = srv.version;
    meta.dirty = false;
    saveMeta();
    render();
  }

  function schedulePush(delay = 1000) {
    clearTimeout(pushTimer);
    pushTimer = setTimeout(push, delay);
  }

  async function push() {
    clearTimeout(pushTimer);
    if (!meta.key || !meta.dirty) return;
    if (busy) { pendingPush = true; return; }
    busy = true;
    setStatus('busy', '同期中…');
    const seq = editSeq;
    let conflict = false;
    try {
      const r = await api('PUT', { baseVersion: meta.version || 0, data: state });
      if (r.status === 200) {
        meta.version = r.json.version;
        if (seq === editSeq) meta.dirty = false;
        saveMeta();
        setStatus('ok', '同期済み');
      } else if (r.status === 409) {
        conflict = true;
      } else {
        setStatus('err', r.json.error || `エラー (${r.status})`);
      }
    } catch {
      setStatus('err', 'オフライン（つながったら送るよ）');
    } finally {
      busy = false;
    }
    if (conflict) await resolveConflict();
    if (pendingPush || (meta.dirty && seq !== editSeq)) { pendingPush = false; schedulePush(300); }
  }

  async function resolveConflict() {
    busy = true;
    try {
      const r = await api('GET');
      if (r.status !== 200) { setStatus('err', r.json.error || `エラー (${r.status})`); return; }
      const useRemote = !r.json.data || confirm(
        '別の端末で先に更新されてたよ。\n\n' +
        'OK：別の端末の内容を読み込む（この端末の未同期の変更は消える）\n' +
        'キャンセル：この端末の内容でサーバーを上書きする');
      if (useRemote && r.json.data) {
        applyRemote(r.json);
        setStatus('ok', '同期済み');
      } else {
        meta.version = r.json.version;
        meta.dirty = true;
        saveMeta();
        pendingPush = true;
      }
    } catch {
      setStatus('err', 'オフライン（つながったら送るよ）');
    } finally {
      busy = false;
    }
  }

  async function pull() {
    if (!meta.key || busy) return;
    if (meta.dirty) return push();
    busy = true;
    const seq = editSeq;
    setStatus('busy', '同期中…');
    try {
      const r = await api('GET');
      if (r.status !== 200) { setStatus('err', r.json.error || `エラー (${r.status})`); return; }
      const srv = r.json;
      if (seq !== editSeq) {
        // 取得中にこの端末で編集された → 送信側（push）に任せる
      } else if (srv.version > (meta.version || 0) && srv.data) {
        if (!userTyping()) applyRemote(srv);
      } else if (srv.version === 0 && hasLocalData()) {
        meta.dirty = true; saveMeta(); pendingPush = true;
      }
      setStatus('ok', '同期済み');
    } catch {
      setStatus('err', 'オフライン');
    } finally {
      busy = false;
    }
    if (pendingPush || meta.dirty) { pendingPush = false; schedulePush(300); }
  }

  async function connect(key) {
    key = key.trim();
    const fromLink = key.match(/#sync=([^\s]+)/); // 同期用リンクを丸ごと貼られた場合
    if (fromLink) key = decodeURIComponent(fromLink[1]);
    if (key.length < MIN_LEN) { alert(`合言葉は${MIN_LEN}文字以上にしてね`); return false; }
    meta = { key, version: 0, dirty: false };
    setStatus('busy', '接続中…');
    let r;
    try {
      r = await api('GET');
    } catch {
      meta = {}; setStatus('off', '未設定');
      alert('サーバーにつながらなかった。電波を確認してもう一度試してね');
      return false;
    }
    if (r.status !== 200) {
      meta = {}; setStatus('off', '未設定');
      let msg = '接続できなかった：' + (r.json.error || r.status);
      if (r.json.hint) {
        const h = r.json.hint;
        msg += '\n\n【調査用】\n環境：' + (h.vercelEnv || '不明') +
          '\nRedisっぽい環境変数：' + (h.redisLikeEnvNames.length ? h.redisLikeEnvNames.join(', ') : 'なし');
      }
      alert(msg);
      return false;
    }
    const srv = r.json;
    if (srv.version === 0 || !srv.data) {
      meta.dirty = hasLocalData();
    } else if (!hasLocalData() || JSON.stringify(srv.data) === JSON.stringify(state)) {
      applyRemote(srv);
    } else if (confirm(
      'この合言葉には、もう保存されたデータがあるよ。\n\n' +
      'OK：サーバーのデータを使う（この端末のデータは置き換わる）\n' +
      'キャンセル：この端末のデータでサーバーを上書きする')) {
      applyRemote(srv);
    } else {
      meta.version = srv.version;
      meta.dirty = true;
    }
    saveMeta();
    setStatus('ok', '同期済み');
    if (meta.dirty) await push();
    return true;
  }

  function disconnect() {
    clearTimeout(pushTimer);
    meta = {};
    saveMeta();
    setStatus('off', '未設定');
  }

  // ---------- app.js からの通知 ----------
  window.syncNotifyChange = () => {
    if (!meta.key) return;
    editSeq++;
    if (!meta.dirty) { meta.dirty = true; saveMeta(); }
    schedulePush();
  };

  // ---------- UI ----------
  function setStatus(kind, text) {
    status = { kind, text };
    $('sync-dot').className = 'sync-dot ' + ({ ok: 'ok', busy: 'busy', err: 'err' }[kind] || '');
    $('sync-label').textContent = kind === 'off' ? '同期' : kind === 'err' ? '同期エラー' : kind === 'busy' ? '同期中…' : '同期済み';
    $('sync-btn').title = text;
    $('sync-status-text').textContent = text;
  }

  function syncLink() {
    return location.origin + location.pathname + '#sync=' + encodeURIComponent(meta.key);
  }

  function hideQr() {
    $('sync-qr').hidden = true;
    $('sync-qr').replaceChildren();
    $('sync-qr-btn').textContent = 'QRコードを表示';
  }

  function toggleQr() {
    if (!$('sync-qr').hidden) return hideQr();
    if (typeof qrcode !== 'function') { alert('QRコードを作れなかった（読み込み失敗）'); return; }
    const qr = qrcode(0, 'M'); // 0 = サイズ自動
    qr.addData(syncLink());
    qr.make();
    // ライブラリが作るSVGは図形だけ（入力文字列は埋め込まれない）
    $('sync-qr').innerHTML = qr.createSvgTag({ cellSize: 4, margin: 4, scalable: true });
    $('sync-qr').hidden = false;
    $('sync-qr-btn').textContent = 'QRコードを隠す';
  }

  function openDialog() {
    const on = !!meta.key;
    hideQr();
    $('sync-off').hidden = on;
    $('sync-on').hidden = !on;
    if (on) $('sync-link').value = syncLink();
    else { $('sync-key').value = ''; $('sync-off').querySelector('details').open = false; }
    $('sync-dialog').showModal();
  }

  function randomKey() {
    const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
    const buf = crypto.getRandomValues(new Uint32Array(20));
    const s = Array.from(buf, n => chars[n % chars.length]).join('');
    return s.match(/.{5}/g).join('-');
  }

  $('sync-btn').addEventListener('click', openDialog);
  $('sync-qr-btn').addEventListener('click', toggleQr);
  $('sync-dialog').addEventListener('close', hideQr); // 閉じたらQRを消しておく
  $('sync-gen').addEventListener('click', () => { $('sync-key').value = randomKey(); });
  $('sync-quick').addEventListener('click', async () => {
    $('sync-quick').disabled = true;
    try {
      if (await connect(randomKey())) { openDialog(); toggleQr(); }
    } finally {
      $('sync-quick').disabled = false;
    }
  });
  $('sync-connect').addEventListener('click', async () => {
    if (await connect($('sync-key').value)) { openDialog(); toggleQr(); } // 始めたらすぐスマホ用QRを出す
  });
  $('sync-key').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); $('sync-connect').click(); }
  });
  $('sync-copy').addEventListener('click', async () => {
    const input = $('sync-link');
    try { await navigator.clipboard.writeText(input.value); }
    catch { input.select(); document.execCommand('copy'); }
    $('sync-copy').textContent = 'コピーした';
    setTimeout(() => { $('sync-copy').textContent = 'コピー'; }, 1500);
  });
  $('sync-now').addEventListener('click', () => { meta.dirty ? push() : pull(); });
  $('sync-disconnect').addEventListener('click', () => {
    if (confirm('この端末の同期を解除する？（この端末のデータは残るよ）')) { disconnect(); $('sync-dialog').close(); }
  });

  // ---------- 自動同期 ----------
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') pull();
    else if (meta.dirty) push(); // アプリを切り替える前に送っておく
  });
  window.addEventListener('online', () => pull());
  setInterval(() => { if (document.visibilityState === 'visible') pull(); }, POLL_MS);

  // ---------- 起動時 ----------
  (async () => {
    const m = location.hash.match(/^#sync=(.+)$/);
    if (m) {
      history.replaceState(null, '', location.pathname + location.search); // 合言葉をURLに残さない
      const key = decodeURIComponent(m[1]);
      if (key !== meta.key) { await connect(key); return; }
    }
    if (meta.key) { setStatus('ok', '同期済み'); pull(); }
    else setStatus('off', '未設定');
  })();
})();
