// 旧URL（/activities?id=<記事ID>）を新URL（/activities/<記事ID>）へ 301 転送する
// Cloudflare Pages Function。
//
// Cloudflare Pages の _redirects は「?」以降（クエリ）を条件にできないため、ここで行う。
// このファイルが動くのは /activities へのアクセスだけで、id が無いとき・記事が
// 見つからないときは、これまでどおり静的な activities.html をそのまま返す。
// （ブラウザ側にも activities.html 内に同じ転送処理があり、こちらは保険として残している）
export async function onRequest(context) {
  const url = new URL(context.request.url);
  const id = url.searchParams.get('id');

  if (id && /^[A-Za-z0-9-]+$/.test(id)) {
    const target = new URL('/activities/' + id, url.origin);
    const page = await context.env.ASSETS.fetch(new Request(target, { method: 'HEAD' }));
    if (page.ok) return Response.redirect(target.toString(), 301);
  }
  return context.next();
}
