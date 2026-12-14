'use strict';

/*
 * 同期API（Vercel Serverless Function）
 *   GET  /api/sync            -> { version, updatedAt, data }   （未保存なら version: 0, data: null）
 *   PUT  /api/sync  { baseVersion, data } -> { version } / 409 { version }（他端末が先に更新）
 * 認証: ヘッダ X-Sync-Key に合言葉。サーバーでは SHA-256 したものをキーに使う（合言葉自体は保存しない）
 * 保存先: Upstash Redis（REST API）。Vercel の Upstash 連携が入れる環境変数を読む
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

// Upstash の REST 接続情報を探す。
// Vercel で接続するときのプレフィックス次第で名前が変わるので、
// 「<何か>_REST_API_URL / <何か>_REST_API_TOKEN」「<何か>_REDIS_REST_URL / <何か>_REDIS_REST_TOKEN」の組を全部見る
function redisConfig() {
  const env = process.env;
  const pairs = [
    ['KV_REST_API_URL', 'KV_REST_API_TOKEN'],
    ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
  ];
  for (const name of Object.keys(env).sort()) {
    if (name.endsWith('_REST_API_URL')) pairs.push([name, name.replace(/_URL$/, '_TOKEN')]);
    if (name.endsWith('_REDIS_REST_URL')) pairs.push([name, name.replace(/_URL$/, '_TOKEN')]);
  }
  for (const [u, t] of pairs) {
    if (env[u] && env[t] && /^https?:\/\//.test(env[u])) return { url: env[u], token: env[t] };
  }
  return null;
}

async function redis(cfg, command) {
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
  if (!cfg) return send(res, 500, { error: 'サーバーにRedisが設定されていない（Vercel の Storage で Upstash を接続して Redeploy してね）' });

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
