// テスト環境（preview.clh.or.jp）専用のコメント保存 API（Cloudflare Pages Function）。
//
//   GET    /api/comments              … 全コメントの一覧（?path=/xxx でページを絞り込み）
//   POST   /api/comments              … コメントを追加
//   PATCH  /api/comments?id=<id>      … 対応済み（resolved）の切り替え・返信（対応内容）の追加
//   DELETE /api/comments?id=<id>      … コメントを削除
//
// 保存先は Workers KV（バインディング名 COMMENTS）。Cloudflare 側で preview 環境にだけ
// つないであるので、本番（clh.or.jp）では env.COMMENTS が無く、常に 404 を返す。
// KV のキーは 1コメント1キー（c:<作成時刻>:<乱数>）。

const PRODUCTION_HOSTS = ['clh.or.jp', 'www.clh.or.jp'];
const PREFIX = 'c:';
const LIMITS = { path: 300, selector: 600, excerpt: 160, name: 40, body: 2000 };
const MAX_LIST = 1000;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex',
    },
  });

const notFound = () => new Response('Not Found', { status: 404 });

function str(v, max) {
  if (typeof v !== 'string') return '';
  return v.replace(/\u0000/g, '').trim().slice(0, max);
}
function num(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.min(max, Math.max(min, Math.round(n * 1000) / 1000));
}

// 書き込みは同じサイトの画面からだけ受け付ける（よそのページからの投稿を防ぐ）
function sameOrigin(request, url) {
  const origin = request.headers.get('Origin');
  return !origin || origin === url.origin;
}

async function listAll(kv) {
  const keys = [];
  let cursor;
  do {
    const page = await kv.list({ prefix: PREFIX, cursor });
    keys.push(...page.keys.map((k) => k.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor && keys.length < MAX_LIST);
  const values = await Promise.all(keys.slice(0, MAX_LIST).map((k) => kv.get(k, 'json')));
  return values.filter(Boolean).sort((a, b) => (a.created < b.created ? -1 : 1));
}

export async function onRequest({ request, env }) {
  const url = new URL(request.url);
  const kv = env.COMMENTS;
  if (!kv || PRODUCTION_HOSTS.includes(url.hostname)) return notFound();

  const method = request.method.toUpperCase();

  if (method === 'GET') {
    const path = url.searchParams.get('path');
    const all = await listAll(kv);
    return json({ comments: path ? all.filter((c) => c.path === path) : all });
  }

  if (!sameOrigin(request, url)) return json({ error: 'forbidden' }, 403);

  if (method === 'POST') {
    let data;
    try { data = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
    const body = str(data.body, LIMITS.body);
    const path = str(data.path, LIMITS.path);
    if (!body) return json({ error: '本文を入力してください' }, 400);
    if (!path.startsWith('/')) return json({ error: 'invalid path' }, 400);

    const created = new Date().toISOString();
    const id = PREFIX + created + ':' + crypto.randomUUID().slice(0, 8);
    const comment = {
      id,
      path,
      selector: str(data.selector, LIMITS.selector),
      excerpt: str(data.excerpt, LIMITS.excerpt),
      x: num(data.x, 0, 1),           // 要素内のクリック位置（幅に対する割合）
      y: num(data.y, 0, 1),           // 要素内のクリック位置（高さに対する割合）
      vw: num(data.vw, 0, 10000),     // 投稿時の画面幅（px）
      name: str(data.name, LIMITS.name) || '名無し',
      body,
      created,
      resolved: false,
    };
    await kv.put(id, JSON.stringify(comment));
    return json({ comment }, 201);
  }

  const id = url.searchParams.get('id') || '';
  if (!id.startsWith(PREFIX) || id.length > 80) return json({ error: 'invalid id' }, 400);
  const current = await kv.get(id, 'json');
  if (!current) return json({ error: 'not found' }, 404);

  if (method === 'PATCH') {
    let data;
    try { data = await request.json(); } catch { return json({ error: 'invalid json' }, 400); }
    const now = new Date().toISOString();
    const comment = { ...current, updated: now };
    if (typeof data.resolved === 'boolean') comment.resolved = data.resolved;
    // 対応内容などの返信を1件追加する（{ reply: { name, body } }）
    if (data.reply && typeof data.reply === 'object') {
      const body = str(data.reply.body, LIMITS.body);
      if (!body) return json({ error: '返信の本文を入力してください' }, 400);
      const replies = Array.isArray(current.replies) ? current.replies.slice(-49) : [];
      replies.push({ name: str(data.reply.name, LIMITS.name) || '名無し', body, created: now });
      comment.replies = replies;
    }
    await kv.put(id, JSON.stringify(comment));
    return json({ comment });
  }

  if (method === 'DELETE') {
    await kv.delete(id);
    return json({ deleted: id });
  }

  return json({ error: 'method not allowed' }, 405);
}
