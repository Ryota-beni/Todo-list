'use strict';

/*
 * 同期API（Vercel Serverless Function）
 *   GET  /api/sync            -> { version, updatedAt, data }   （未保存なら version: 0, data: null）
 *   PUT  /api/sync  { baseVersion, data } -> { version } / 409 { version }（他端末が先に更新）
 * 認証: ヘッダ X-Sync-Key に合言葉。サーバーでは SHA-256 したものをキーに使う（合言葉自体は保存しない）
 * 保存先: Redis。Upstash の REST API（*_REST_API_URL など）か、通常の Redis（REDIS_URL など redis:// 形式）
 */

const crypto = require('crypto');

const MIN_KEY_LEN = 12;
const MAX_BODY = 4 * 1024 * 1024;

// 比較と更新を1回で行う（他端末の更新を上書きしないため）
const CAS_SCRIPT = `
local v = tonumber(redis.call('HGET', KEYS[1], 'v') or '0')
if v ~= tonumber(ARGV[1]) then return {0, v} end
redis.call('HSET', KEYS[1], 'v', v + 1, 'd', ARGV[2], 't', ARGV[3])
return {1, v + 1}
`;

// 接続情報を探す。Vercel で接続するときのプレフィックス次第で名前が変わるので、名前の末尾で探す
//  1. Upstash REST: <何か>_REST_API_URL + _TOKEN / <何か>_REDIS_REST_URL + _TOKEN
//  2. 通常の Redis: REDIS_URL / KV_URL / <何か>_REDIS_URL / <何か>_KV_URL（redis:// か rediss://）
function redisConfig() {
  const env = process.env;
  const names = Object.keys(env).sort();
  const rest = [
    ['KV_REST_API_URL', 'KV_REST_API_TOKEN'],
    ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
  ];
  for (const n of names) {
    if (n.endsWith('_REST_API_URL') || n.endsWith('_REDIS_REST_URL')) rest.push([n, n.replace(/_URL$/, '_TOKEN')]);
  }
  for (const [u, t] of rest) {
    if (env[u] && env[t] && /^https?:\/\//.test(env[u])) return { type: 'rest', url: env[u], token: env[t] };
  }
  const tcp = ['REDIS_URL', 'KV_URL', ...names.filter(n => /_(REDIS|KV)_URL$/.test(n))];
  for (const n of tcp) {
    if (env[n] && /^rediss?:\/\//.test(env[n])) return { type: 'tcp', url: env[n] };
  }
  return null;
}

// 設定が見つからないときの手がかり（値は出さない。名前と環境だけ）
function configHint() {
  return {
    vercelEnv: process.env.VERCEL_ENV || null,
    redisLikeEnvNames: Object.keys(process.env).filter(n => /REDIS|UPSTASH|^KV_|_KV_/.test(n)).sort(),
  };
}

let tcpClient = null; // 関数インスタンスが生きている間は使い回す

async function getTcpClient(url) {
  if (tcpClient && tcpClient.isReady) return tcpClient;
  const { createClient } = require('redis');
  const client = createClient({ url, socket: { connectTimeout: 5000 } });
  client.on('error', () => {}); // 未処理エラーで関数が落ちないように（呼び出し側で失敗を返す）
  await client.connect();
  tcpClient = client;
  return client;
}

async function redis(cfg, command) {
  if (cfg.type === 'tcp') {
    try {
      const client = await getTcpClient(cfg.url);
      return await client.sendCommand(command.map(String));
    } catch (e) {
      if (tcpClient) { tcpClient.disconnect().catch(() => {}); tcpClient = null; }
      throw e;
    }
  }
  const r = await fetch(cfg.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok || json.error) throw new Error(json.error || `redis HTTP ${r.status}`);
  return json.result;
}

function send(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}

async function readBody(req) {
  // Vercel は req.body を用意する。無い環境（ローカル検証）ではストリームから読む
  if (req.body !== undefined) {
    return typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  }
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new Error('too large');
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function isValidState(s) {
  return s && typeof s === 'object' && s.items && typeof s.items === 'object' && Array.isArray(s.roots);
}

module.exports = async function handler(req, res) {
  const cfg = redisConfig();
  if (!cfg) return send(res, 500, { error: 'サーバーにRedisが設定されていない（Vercel の Storage で Redis を接続して Redeploy してね）', hint: configHint() });

  const pass = req.headers['x-sync-key'];
  if (typeof pass !== 'string' || pass.length < MIN_KEY_LEN) {
    return send(res, 401, { error: `合言葉は${MIN_KEY_LEN}文字以上にしてね` });
  }
  const key = 'todo:' + crypto.createHash('sha256').update('tree-todo:' + pass).digest('hex');

  try {
    if (req.method === 'GET') {
      const [v, d, t] = await redis(cfg, ['HMGET', key, 'v', 'd', 't']);
      return send(res, 200, {
        version: Number(v || 0),
        updatedAt: Number(t || 0),
        data: d ? JSON.parse(d) : null,
      });
    }

    if (req.method === 'PUT') {
      let body;
      try { body = await readBody(req); } catch { return send(res, 400, { error: '不正なリクエスト' }); }
      const base = Number(body && body.baseVersion);
      if (!Number.isInteger(base) || base < 0 || !isValidState(body.data)) {
        return send(res, 400, { error: '不正なデータ' });
      }
      const json = JSON.stringify(body.data);
      if (json.length > MAX_BODY) return send(res, 413, { error: 'データが大きすぎる' });

      const [ok, version] = await redis(cfg, ['EVAL', CAS_SCRIPT, '1', key, String(base), json, String(Date.now())]);
      if (Number(ok) === 1) return send(res, 200, { version: Number(version) });
      return send(res, 409, { error: '他の端末で更新されている', version: Number(version) });
    }

    res.setHeader('Allow', 'GET, PUT');
    return send(res, 405, { error: 'Method Not Allowed' });
  } catch (e) {
    console.error(e);
    return send(res, 502, { error: '保存先との通信に失敗した' });
  }
};
