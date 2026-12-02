#!/usr/bin/env node
/*
 * サイトの静的HTMLを最新の content.js / news.md に合わせて書き出すスクリプト。
 * 外部ライブラリ不使用（Node 18 以降）。リポジトリ直下で実行する:
 *
 *   node tools/build.mjs
 *
 * やること
 *   1. 各ページ（index / activities / recruit / 404 / pccp）の文言を HTML に埋め込む
 *      ブラウザで動く差し込みスクリプトをそのまま偽の DOM 上で実行し、結果を
 *      HTML に書き戻す。JavaScript を実行しない AI・クローラーにも本文が見える。
 *      ブラウザ側のスクリプトは従来どおり動き、同じ内容で上書きする。
 *   2. news.md の記事ごとに activities/<id>.html を生成する
 *      （公開URLは https://clh.or.jp/activities/<id> 。Cloudflare Pages は .html を省いて配信する）
 *      記事ごとの title / description / OGP / 構造化データ（NewsArticle）付き。
 *   3. sitemap.xml と llms.txt の記事一覧を作り直す
 *   4. 全HTMLの <script src="...?v=x.y.z"> を content.js の version にそろえる
 *
 * 記事・文言・会員企業などを変えたら、コミット前に必ず実行すること。
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'https://clh.or.jp';
const SITE_NAME = 'サーキュラー・ラボ・広島';
const ARTICLE_DIR = 'activities';

const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const write = (p, s) => {
  const full = path.join(ROOT, p);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const before = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null;
  if (before !== s) {
    fs.writeFileSync(full, s);
    console.log('  更新: ' + p);
  }
};

// ---------------------------------------------------------------- 共通データ
const content = vm.runInNewContext(read('content.js') + '\n;content');
const newsWindow = {};
vm.runInNewContext(read('news.js'), { window: newsWindow });
const CLHNews = newsWindow.CLHNews;
const newsText = read('news.md');
const articles = CLHNews.parseNews(newsText).filter((a) => a.id);
const version = content.version;

const escAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escText = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ---------------------------------------------------------------- HTML 操作
// id を持つ要素の「開始タグ」と「中身」の位置を返す（同名タグの入れ子を数えて閉じタグを探す）
function findById(html, id) {
  const open = new RegExp('<([a-zA-Z][a-zA-Z0-9]*)\\b[^>]*\\sid="' + id + '"[^>]*>');
  const m = open.exec(html);
  if (!m) return null;
  const tag = m[1].toLowerCase();
  const start = m.index;
  const innerStart = start + m[0].length;
  const re = new RegExp('<(/?)' + tag + '\\b[^>]*>', 'gi');
  re.lastIndex = innerStart;
  let depth = 1;
  let t;
  while ((t = re.exec(html))) {
    if (t[1]) depth--;
    else if (!/\/>$/.test(t[0])) depth++;
    if (depth === 0) return { start, openTag: m[0], innerStart, innerEnd: t.index };
  }
  throw new Error('閉じタグが見つかりません: #' + id);
}

function setOpenTagAttr(openTag, name, value) {
  const re = new RegExp('\\s' + name + '(="[^"]*")?(?=[\\s>/])');
  if (value === null) return openTag.replace(re, '');
  const attr = value === true ? ' ' + name : ' ' + name + '="' + escAttr(value) + '"';
  return re.test(openTag) ? openTag.replace(re, attr) : openTag.replace(/\s*(\/?)>$/, attr + '$1>');
}

function applyMutations(html, muts) {
  for (const [id, m] of Object.entries(muts)) {
    const loc = findById(html, id);
    if (!loc) continue;
    let openTag = loc.openTag;
    if ('hidden' in m) openTag = setOpenTagAttr(openTag, 'hidden', m.hidden ? true : null);
    if ('href' in m) openTag = setOpenTagAttr(openTag, 'href', m.href);
    let inner = html.slice(loc.innerStart, loc.innerEnd);
    if ('html' in m) inner = m.html;
    html = html.slice(0, loc.start) + openTag + inner + html.slice(loc.innerEnd);
  }
  return html;
}

// ---------------------------------------------------------------- 偽 DOM でページのスクリプトを実行
// ページ末尾のインラインスクリプト（document.getElementById を使うもの）を実行し、
// 要素への書き込み（innerHTML / textContent / hidden / href）を記録する。
async function runPageScript(html, { search = '', articleId = null } = {}) {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const main = scripts.filter((s) => s.includes('getElementById')).pop();
  if (!main) return { muts: {}, title: null };

  const muts = {};
  const noop = () => {};
  const classList = { add: noop, remove: noop, toggle: noop, contains: () => false };
  const makeEl = (id) => {
    const rec = (muts[id] ||= {});
    return {
      set innerHTML(v) { rec.html = String(v); },
      get innerHTML() { return rec.html ?? ''; },
      set textContent(v) { rec.html = escText(v); },
      set hidden(v) { rec.hidden = !!v; },
      set href(v) { rec.href = String(v); },
      classList, style: {},
      setAttribute: noop, removeAttribute: noop, getAttribute: () => null,
      addEventListener: noop, scrollIntoView: noop,
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ top: 0 }),
    };
  };
  let title = null;
  const document = {
    getElementById: (id) => (html.includes('id="' + id + '"') ? makeEl(id) : null),
    querySelectorAll: () => [],
    documentElement: { classList, className: '' },
    body: { getAttribute: (n) => (n === 'data-article-id' ? articleId : null) },
    set title(v) { title = String(v); },
    get title() { return title || ''; },
  };
  const location = { search, hash: '', replace: noop, href: ORIGIN + '/' };
  const fetch = () => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(newsText) });
  const window = { addEventListener: noop, CLHNews, content, location };
  const ctx = {
    window, document, location, fetch, content, URLSearchParams, console,
    setTimeout: noop, clearTimeout: noop,
  };
  vm.runInNewContext(main, ctx);
  // fetch().then().then() の連鎖を流し切る
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  return { muts, title };
}

// ---------------------------------------------------------------- 画像サイズ（OGP 用）
function imageSize(file) {
  try {
    const b = fs.readFileSync(path.join(ROOT, file));
    if (b[0] === 0x89 && b.toString('ascii', 1, 4) === 'PNG') return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
    if (b[0] === 0xff && b[1] === 0xd8) {
      let i = 2;
      while (i < b.length) {
        if (b[i] !== 0xff) { i++; continue; }
        const marker = b[i + 1];
        const len = b.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
        }
        i += 2 + len;
      }
    }
  } catch { /* 読めなければサイズ指定なし */ }
  return null;
}

// ---------------------------------------------------------------- 記事ページの head
function plainText(md) {
  return md
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/^#+\s.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}
function summarize(md, max = 120) {
  const firstPara = md.split(/\n{2,}/).map(plainText).find((p) => p.length > 0) || '';
  return firstPara.length > max ? firstPara.slice(0, max - 1) + '…' : firstPara;
}
function firstImage(md) {
  const m = md.match(/!\[([^\]]*)\]\(([^)\s]+)\)/);
  return m ? { alt: m[1], src: m[2] } : null;
}

function articleHead(head, a) {
  const url = `${ORIGIN}/${ARTICLE_DIR}/${a.id}`;
  const title = `${a.title} | 活動レポート・お知らせ | ${SITE_NAME}`;
  const desc = summarize(a.body);
  const img = firstImage(a.body);
  const imgPath = img && !/^https?:/.test(img.src) ? img.src.replace(/^\//, '') : null;
  const imgUrl = img ? (imgPath ? `${ORIGIN}/${imgPath}` : img.src) : `${ORIGIN}/assets/og-image.png`;
  const size = imgPath ? imageSize(imgPath) : img ? null : { w: 1200, h: 630 };
  const imgAlt = img ? img.alt || a.title : `${SITE_NAME} ロゴ`;

  // 組織情報はテンプレート（activities.html）の JSON-LD をそのまま引き継ぐ
  const baseLd = JSON.parse(head.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  const org = baseLd['@graph'].find((n) => n['@type'] === 'Organization');
  const ld = {
    '@context': 'https://schema.org',
    '@graph': [
      org,
      { '@type': 'WebSite', '@id': `${ORIGIN}/#website`, url: `${ORIGIN}/`, name: SITE_NAME, inLanguage: 'ja', publisher: { '@id': `${ORIGIN}/#org` } },
      {
        '@type': 'NewsArticle',
        '@id': `${url}#article`,
        mainEntityOfPage: url,
        url,
        headline: a.title,
        description: desc,
        image: [imgUrl],
        datePublished: a.date,
        dateModified: a.date,
        inLanguage: 'ja',
        author: { '@id': `${ORIGIN}/#org` },
        publisher: { '@id': `${ORIGIN}/#org` },
        isPartOf: { '@id': `${ORIGIN}/#website` },
        ...(a.project === 'pccp' ? { about: { '@type': 'Thing', name: 'PCCP（Paper Cup Circulation Partnership）', url: `${ORIGIN}/pccp/` } } : {}),
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'トップ', item: `${ORIGIN}/` },
          { '@type': 'ListItem', position: 2, name: content.news_title, item: `${ORIGIN}/activities` },
          { '@type': 'ListItem', position: 3, name: a.title, item: url },
        ],
      },
    ],
  };

  const meta = (re, tag) => { head = re.test(head) ? head.replace(re, tag) : head; };
  meta(/<title>[\s\S]*?<\/title>/, `<title>${escText(title)}</title>`);
  meta(/<meta name="description"[^>]*>/, `<meta name="description" content="${escAttr(desc)}">`);
  meta(/<meta property="og:type"[^>]*>/, '<meta property="og:type" content="article">');
  meta(/<meta property="og:title"[^>]*>/, `<meta property="og:title" content="${escAttr(a.title)}">`);
  meta(/<meta property="og:description"[^>]*>/, `<meta property="og:description" content="${escAttr(desc)}">`);
  meta(/<meta property="og:url"[^>]*>/, `<meta property="og:url" content="${url}">`);
  meta(/<meta property="og:image" [^>]*>/, `<meta property="og:image" content="${escAttr(imgUrl)}">`);
  head = head.replace(/<meta property="og:image:(width|height)"[^>]*>\n/g, '');
  if (size) {
    head = head.replace(/(<meta property="og:image" [^>]*>\n)/,
      `$1<meta property="og:image:width" content="${size.w}">\n<meta property="og:image:height" content="${size.h}">\n`);
  }
  meta(/<meta property="og:image:alt"[^>]*>/, `<meta property="og:image:alt" content="${escAttr(imgAlt)}">`);
  head = head.replace(/(<meta property="og:image:alt"[^>]*>\n)/,
    `$1<meta property="article:published_time" content="${escAttr(a.date)}">\n`);
  meta(/<link rel="canonical"[^>]*>/, `<link rel="canonical" href="${url}">`);
  meta(/<script type="application\/ld\+json">[\s\S]*?<\/script>/,
    '<script type="application/ld+json">\n' + JSON.stringify(ld, null, 1) + '\n</script>');
  return head;
}

// 相対パス（assets/... や news.md など）を、/activities/ 配下でも壊れないようルート絶対パスにする
function absolutizePaths(html) {
  return html.replace(/(src|href)="(?![a-z][a-z0-9+.-]*:|\/|#)([^"]*)"/gi, (_, attr, url) => {
    if (url === 'index.html') url = '';
    else if (url.startsWith('index.html#')) url = url.slice('index.html'.length);
    return `${attr}="/${url}"`;
  });
}

// ---------------------------------------------------------------- 実行
const PAGES = ['index.html', 'activities.html', 'recruit.html', '404.html', 'pccp/index.html'];

function syncVersion(html) {
  return html.replace(/(\.js\?v=)[0-9.]+/g, '$1' + version);
}

console.log(`build: v${version} / 記事 ${articles.length} 件`);

// 1. 各ページに文言を埋め込む
for (const page of PAGES) {
  const src = syncVersion(read(page));
  const { muts } = await runPageScript(src);
  write(page, applyMutations(src, muts));
}

// 2. 記事ページを生成
const template = read('activities.html');
const keep = new Set();
for (const a of articles) {
  const { muts, title } = await runPageScript(template, { articleId: a.id });
  let html = applyMutations(template, muts);
  html = absolutizePaths(html);
  html = html.replace(/<body([^>]*)>/, `<body$1 data-article-id="${escAttr(a.id)}">`);
  const [head, rest] = html.split('</head>');
  html = articleHead(head, a) + '</head>' + rest;
  if (title) html = html.replace(/<title>[\s\S]*?<\/title>/, `<title>${escText(title)}</title>`);
  html = html.replace('<!DOCTYPE html>', '<!DOCTYPE html>\n<!-- このファイルは tools/build.mjs が news.md から自動生成しています。直接編集しないこと。 -->');
  const file = `${ARTICLE_DIR}/${a.id}.html`;
  keep.add(file);
  write(file, html);
}
// news.md から消えた記事のページを削除
for (const f of fs.readdirSync(path.join(ROOT, ARTICLE_DIR))) {
  const file = `${ARTICLE_DIR}/${f}`;
  if (f.endsWith('.html') && !keep.has(file)) {
    fs.unlinkSync(path.join(ROOT, file));
    console.log('  削除: ' + file);
  }
}

// 3. sitemap.xml
const latest = articles.map((a) => a.date).sort().pop() || '';
const urls = [
  { loc: `${ORIGIN}/`, priority: '1.0', lastmod: latest },
  { loc: `${ORIGIN}/activities`, priority: '0.8', lastmod: latest },
  { loc: `${ORIGIN}/pccp/`, priority: '0.8' },
  { loc: `${ORIGIN}/recruit`, priority: '0.7' },
  ...articles.map((a) => ({ loc: `${ORIGIN}/${ARTICLE_DIR}/${a.id}`, priority: '0.6', lastmod: a.date })),
];
write('sitemap.xml',
  '<?xml version="1.0" encoding="UTF-8"?>\n'
  + '<!-- tools/build.mjs が自動生成しています。直接編集しないこと。 -->\n'
  + '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
  + urls.map((u) => `  <url><loc>${u.loc}</loc>${u.lastmod ? `<lastmod>${u.lastmod}</lastmod>` : ''}<priority>${u.priority}</priority></url>`).join('\n')
  + '\n</urlset>\n');

// 4. llms.txt の記事一覧（マーカーの間だけ書き換える）
const llms = read('llms.txt');
const BEGIN = '<!-- articles:begin -->';
const END = '<!-- articles:end -->';
if (llms.includes(BEGIN) && llms.includes(END)) {
  const list = articles.map((a) => `- [${a.title}](${ORIGIN}/${ARTICLE_DIR}/${a.id}) (${a.date}): ${summarize(a.body, 90)}`).join('\n');
  write('llms.txt', llms.replace(new RegExp(BEGIN + '[\\s\\S]*?' + END), `${BEGIN}\n${list}\n${END}`));
} else {
  console.warn('  注意: llms.txt に記事一覧のマーカーがありません');
}

console.log('build: 完了');
