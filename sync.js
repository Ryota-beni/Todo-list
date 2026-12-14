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
  const BACKUP_KEY = 'tree-todo-backup'; // 置き換え前のこの端末のデータ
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

  // 2つのデータの項目を全部合わせる（項目IDはランダムなので、別端末で作った項目どうしはぶつからない）
  function mergeStates(a, b) {
    const out = JSON.parse(JSON.stringify(a));
    for (const [id, it] of Object.entries(b.items || {})) {
      const cur = out.items[id];
      if (!cur) {
        out.items[id] = JSON.parse(JSON.stringify(it));
      } else {
        // 同じ項目：子と前提は両方の分を残す（その他は a 優先）
        for (const c of it.children || []) if (!cur.children.includes(c)) cur.children.push(c);
        for (const d of it.deps || []) if (!cur.deps.includes(d)) cur.deps.push(d);
      }
    }
    for (const id of b.roots || []) if (!out.roots.includes(id)) out.roots.push(id);
    // 整合性：存在しない参照を消す・親が見つからない項目は大項目にする・二重登録をなくす
    const placed = new Set();
    const clean = ids => ids.filter(id => out.items[id] && !placed.has(id) && placed.add(id));
    out.roots = clean(out.roots);
    for (const id of out.roots) out.items[id].parentId = null;
    const walk = ids => ids.forEach(id => {
      const it = out.items[id];
      it.children = clean(it.children || []);
      it.children.forEach(c => { out.items[c].parentId = id; });
      walk(it.children);
    });
    walk(out.roots);
    for (const [id, it] of Object.entries(out.items)) {
      if (!placed.has(id)) { it.parentId = null; out.roots.push(id); placed.add(id); walk([id]); }
      it.deps = (it.deps || []).filter(d => out.items[d] && d !== id);
    }
    return out;
  }

  function loadBackup() {
    try { return JSON.parse(localStorage.getItem(BACKUP_KEY)); } catch { return null; }
  }

  // この端末にしかない項目があれば、置き換える前に保存しておく
  function backupIfLosing(next) {
    const lost = Object.keys(state.items).filter(id => !next.items || !next.items[id]);
    if (lost.length === 0) return;
    localStorage.setItem(BACKUP_KEY, JSON.stringify({ savedAt: Date.now(), count: lost.length, data: state }));
  }

  function applyRemote(srv, { backup = false } = {}) {
    if (backup) backupIfLosing(srv.data);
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
        applyRemote(r.json, { backup: true });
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
      'この合言葉には、もう別の端末のデータがあるよ。\n\n' +
      'OK：両方の項目を合わせる（おすすめ）\n' +
      'キャンセル：どちらか片方だけ残す')) {
      state = mergeStates(srv.data, state);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      render();
      meta.version = srv.version;
      meta.dirty = true;
    } else if (confirm(
      'どっちを残す？\n\n' +
      'OK：別の端末（サーバー）のデータを使う（この端末のデータはバックアップしておく）\n' +
      'キャンセル：この端末のデータでサーバーを上書きする')) {
      applyRemote(srv, { backup: true });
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

  function updateBackupUi() {
    const b = loadBackup();
    $('sync-backup').hidden = !b;
    if (b) $('sync-backup-text').textContent =
      `${new Date(b.savedAt).toLocaleString()} に置き換えられたデータのバックアップがあるよ（この端末にしかなかった項目：${b.count}件）`;
  }

  function openDialog() {
    const on = !!meta.key;
    hideQr();
    stopScan();
    updateBackupUi();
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
  $('sync-backup-merge').addEventListener('click', () => {
    const b = loadBackup();
    if (!b) return;
    state = mergeStates(state, b.data);
    localStorage.removeItem(BACKUP_KEY);
    save(); // 同期中なら他の端末にも送られる
    render();
    updateBackupUi();
    alert('バックアップの項目を合わせたよ');
  });
  $('sync-backup-discard').addEventListener('click', () => {
    if (confirm('バックアップを消す？（元に戻せないよ）')) { localStorage.removeItem(BACKUP_KEY); updateBackupUi(); }
  });
  $('sync-dialog').addEventListener('close', () => { hideQr(); stopScan(); }); // 閉じたらQRとカメラを止める

  // ---------- QR読み取り（カメラ） ----------
  // ブラウザ標準の BarcodeDetector があればそれを使い、無ければ（iPhone など）同梱の jsQR を読み込んで使う
  let scan = null; // { stream, timer, detector }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = src; el.onload = resolve; el.onerror = () => reject(new Error('load failed: ' + src));
      document.head.append(el);
    });
  }

  async function makeDecoder() {
    if ('BarcodeDetector' in window) {
      try {
        const formats = await BarcodeDetector.getSupportedFormats();
        if (formats.includes('qr_code')) {
          const det = new BarcodeDetector({ formats: ['qr_code'] });
          return async video => { const r = await det.detect(video); return r[0] ? r[0].rawValue : null; };
        }
      } catch { /* jsQR に切り替える */ }
    }
    if (typeof jsQR !== 'function') await loadScript('vendor/jsQR.js');
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    return async video => {
      const w = video.videoWidth, hgt = video.videoHeight;
      if (!w || !hgt) return null;
      const scale = Math.min(1, 640 / Math.max(w, hgt)); // 大きすぎると重いので縮小
      canvas.width = Math.round(w * scale); canvas.height = Math.round(hgt * scale);
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const code = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
      return code ? code.data : null;
    };
  }

  function scanStatus(text) { $('sync-scan-status').textContent = text; }

  function stopScan() {
    if (scan) {
      clearTimeout(scan.timer);
      scan.stream && scan.stream.getTracks().forEach(t => t.stop());
      scan = null;
    }
    $('sync-video').srcObject = null;
    $('sync-scanner').hidden = true;
    $('sync-off').querySelector('.sync-choices').hidden = false;
  }

  async function startScan() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      alert('この画面ではカメラが使えないみたい。「カメラが使えないとき」からリンクを貼り付けてね');
      return;
    }
    $('sync-off').querySelector('.sync-choices').hidden = true;
    $('sync-scanner').hidden = false;
    scanStatus('カメラを起動中…');
    const me = scan = { stream: null, timer: null };
    try {
      const [stream, decode] = await Promise.all([
        navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false }),
        makeDecoder(),
      ]);
      if (scan !== me) { stream.getTracks().forEach(t => t.stop()); return; } // 起動中にやめた
      me.stream = stream;
      const video = $('sync-video');
      video.srcObject = stream;
      await video.play().catch(() => {});
      scanStatus('1台目に出てるQRをカメラに映してね');
      let warned = false;
      const tick = async () => {
        if (scan !== me) return;
        let text = null;
        try { text = await decode(video); } catch { /* 次のフレームで再挑戦 */ }
        if (scan !== me) return;
        if (text && /#sync=/.test(text)) {
          stopScan();
          if (await connect(text)) { openDialog(); }
          return;
        }
        if (text && !warned) { warned = true; scanStatus('それは同期用のQRじゃないみたい。1台目の「同期」に出てるQRを映してね'); }
        me.timer = setTimeout(tick, 200);
      };
      tick();
    } catch (e) {
      if (scan !== me) return;
      stopScan();
      const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
      alert(denied
        ? 'カメラの使用が許可されてないよ。設定でこのアプリ（またはブラウザ）のカメラを許可するか、「カメラが使えないとき」からリンクを貼り付けてね'
        : 'カメラを起動できなかった：' + (e && e.message ? e.message : e));
    }
  }

  $('sync-scan').addEventListener('click', startScan);
  $('sync-scan-cancel').addEventListener('click', stopScan);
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

  // ---------- 起動時・リンクを開いたとき ----------
  // URL の #sync=合言葉 を拾って同期を始める。読み込み済みのページでリンクを開いた場合（hashchange）も同じ
  async function handleSyncHash() {
    const m = location.hash.match(/^#sync=(.+)$/);
    if (!m) return false;
    history.replaceState(null, '', location.pathname + location.search); // 合言葉をURLに残さない
    const key = decodeURIComponent(m[1]);
    if (key === meta.key) return false;
    await connect(key);
    return true;
  }
  window.addEventListener('hashchange', handleSyncHash);

  (async () => {
    if (await handleSyncHash()) return;
    if (meta.key) { setStatus('ok', '同期済み'); pull(); }
    else setStatus('off', '未設定');
  })();
})();
