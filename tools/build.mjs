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
 *   2. news.md の記事ごとに activities/<id>.html を、interview.md の記事ごとに interview/<id>.html を生成する
 *      （公開URLは https://clh.or.jp/activities/<id> など。Cloudflare Pages は .html を省いて配信する）
 *      記事ごとの title / description / OGP / 構造化データ（NewsArticle／Article）付き。
 *   3. sitemap.xml と llms.txt の記事・インタビュー・会員企業の一覧を作り直す
 *   4'. 構造化データ（JSON-LD）を整える：団体情報（会員企業・理事を含む）を index.html から全ページにそろえ、
 *      一覧ページ（/activities・/interview）には掲載記事の ItemList を入れる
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
const interviewText = read('interview.md');
const interviews = CLHNews.parseNews(interviewText).filter((a) => a.id);

// 記事の種類ごとの設定（テンプレート・出力先・パンくず・構造化データの型）
const COLLECTIONS = [
  { dir: 'activities', template: 'activities.html', items: articles, label: content.news_title, type: 'NewsArticle' },
  { dir: 'interview', template: 'interview.html', items: interviews, label: 'インタビュー', type: 'Article' },
];const version = content.version;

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
  const fetch = (url) => Promise.resolve({ ok: true, status: 200,
    text: () => Promise.resolve(String(url).includes('interview.md') ? interviewText : newsText) });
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

function articleHead(head, a, col) {
  const url = `${ORIGIN}/${col.dir}/${a.id}`;
  const title = `${a.title} | ${col.label} | ${SITE_NAME}`;
  const desc = summarize(a.body);
  // 一覧用の写真（photo:）があればそれを OGP にする。なければ本文の最初の画像
  const img = a.photo ? { src: a.photo, alt: a.company ? `${a.company} ${a.title}` : a.title } : firstImage(a.body);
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
        '@type': col.type,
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
        ...(a.company ? { about: { '@type': 'Organization', name: a.company, ...(a.url ? { url: a.url } : {}) } } : {}),
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'トップ', item: `${ORIGIN}/` },
          { '@type': 'ListItem', position: 2, name: col.label, item: `${ORIGIN}/${col.dir}` },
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
// <script> の中身は書き換えない（JS の文字列 '<a href="' + url … まで壊してしまうため。
// ページ内のスクリプトは実行時に自前でパスを直している）
function absolutizePaths(html) {
  // 開始タグ <script src="..."> の属性は書き換え対象。中身（〜</script> の手前まで）だけを除外する
  return html.split(/(?<=<script\b[^>]*>)([\s\S]*?)(?=<\/script>)/i).map((part, i) => (i % 2 ? part :
    part.replace(/(src|href)="(?![a-z][a-z0-9+.-]*:|\/|#)([^"]*)"/gi, (_, attr, url) => {
      if (url === 'index.html') url = '';
      else if (url.startsWith('index.html#')) url = url.slice('index.html'.length);
      return `${attr}="/${url}"`;
    }))).join('');
}

// ---------------------------------------------------------------- 会員企業・理事（index.html の会員企業ブロックが正本）
function stripTags(h) { return h.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim(); }
function readMembers(html) {
  const partners = [...html.matchAll(/<a class="logo-item" href="([^"]+)"[\s\S]*?<span class="logo-name">([^<]+)<\/span>/g)]
    .map((m) => ({ name: m[2].trim(), url: m[1], tier: 'パートナー法人会員' }));
  const regular = [...html.matchAll(/<(a|div) class="name-card"(?: href="([^"]+)")?[^>]*>([^<]+)<\/\1>/g)]
    .map((m) => ({ name: m[3].trim(), url: m[2] || '', tier: 'メンバー法人会員' }));
  return [...partners, ...regular];
}
function readBoard() {
  return [1, 2, 3, 4, 5].filter((i) => content[`member${i}_name`]).map((i) => ({
    name: content[`member${i}_name`], role: content[`member${i}_role`], desc: content[`member${i}_desc`] || '',
  }));
}

// JSON-LD の Organization を、会員企業と理事つきの正本にそろえる
function orgNode(base, members, board) {
  const org = { ...base };
  delete org.member; delete org.knowsAbout; delete org.areaServed;
  org.areaServed = { '@type': 'AdministrativeArea', name: '広島県' };
  org.knowsAbout = ['資源循環', 'サーキュラーエコノミー', '使い捨て食品容器のリサイクル', '紙コップの回収・再資源化', '産学官連携'];
  org.member = [
    ...board.map((b) => ({ '@type': 'OrganizationRole', roleName: b.role, member: { '@type': 'Person', name: b.name.replace(/\s+/g, ' '), description: b.desc } })),
    ...members.map((m) => ({ '@type': 'OrganizationRole', roleName: m.tier, member: { '@type': 'Organization', name: m.name, ...(m.url ? { url: m.url } : {}) } })),
  ];
  return org;
}
function setLd(html, fn) {
  const re = /(<script type="application\/ld\+json">\n?)([\s\S]*?)(\n?<\/script>)/;
  const m = html.match(re);
  if (!m) return html;
  const ld = fn(JSON.parse(m[2]));
  return html.replace(re, `$1${JSON.stringify(ld, null, 1)}$3`);
}

// ---------------------------------------------------------------- 実行
const PAGES = ['index.html', 'activities.html', 'interview.html', 'recruit.html', '404.html', 'pccp/index.html'];

function syncVersion(html) {
  return html.replace(/(\.js\?v=)[0-9.]+/g, '$1' + version);
}

console.log(`build: v${version} / 記事 ${articles.length} 件 / インタビュー ${interviews.length} 件`);

// 1. 各ページに文言を埋め込む
for (const page of PAGES) {
  const src = syncVersion(read(page));
  const { muts } = await runPageScript(src);
  write(page, applyMutations(src, muts));
}

// 1'. 構造化データを整える
const members = readMembers(read('index.html'));
const board = readBoard();
const baseOrg = JSON.parse(read('index.html').match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1])['@graph']
  .find((n) => n['@type'] === 'Organization');
const ORG = orgNode(baseOrg, members, board);
const itemList = (items, dir) => ({
  '@type': 'ItemList',
  itemListElement: items.map((a, i) => ({ '@type': 'ListItem', position: i + 1, url: `${ORIGIN}/${dir}/${a.id}`, name: a.title })),
});
for (const page of PAGES) {
  if (page === '404.html') continue;
  write(page, setLd(read(page), (ld) => {
    ld['@graph'] = ld['@graph'].map((n) => {
      if (n['@type'] === 'Organization') return ORG;
      if (n['@type'] === 'CollectionPage' && page === 'activities.html') return { ...n, mainEntity: itemList(articles, 'activities') };
      if (n['@type'] === 'CollectionPage' && page === 'interview.html') return { ...n, mainEntity: itemList(interviews, 'interview') };
      return n;
    });
    return ld;
  }));
}

// 2. 記事ページを生成（お知らせ・インタビュー）
for (const col of COLLECTIONS) {
  const template = read(col.template);
  const keep = new Set();
  for (const a of col.items) {
    const { muts, title } = await runPageScript(template, { articleId: a.id });
    let html = applyMutations(template, muts);
    html = absolutizePaths(html);
    html = html.replace(/<body([^>]*)>/, `<body$1 data-article-id="${escAttr(a.id)}">`);
    const [head, rest] = html.split('</head>');
    html = articleHead(head, a, col) + '</head>' + rest;
    if (title) html = html.replace(/<title>[\s\S]*?<\/title>/, `<title>${escText(title)}</title>`);
    const srcName = col.dir === 'interview' ? 'interview.md' : 'news.md';
    html = html.replace('<!DOCTYPE html>', `<!DOCTYPE html>\n<!-- このファイルは tools/build.mjs が ${srcName} から自動生成しています。直接編集しないこと。 -->`);
    const file = `${col.dir}/${a.id}.html`;
    keep.add(file);
    write(file, html);
  }
  // 元の .md から消えた記事のページを削除
  fs.mkdirSync(path.join(ROOT, col.dir), { recursive: true });
  for (const f of fs.readdirSync(path.join(ROOT, col.dir))) {
    const file = `${col.dir}/${f}`;
    if (f.endsWith('.html') && !keep.has(file)) {
      fs.unlinkSync(path.join(ROOT, file));
      console.log('  削除: ' + file);
    }
  }
}

// 3. sitemap.xml
const latest = articles.map((a) => a.date).sort().pop() || '';
const latestInterview = interviews.map((a) => a.date).sort().pop() || '';
const urls = [
  { loc: `${ORIGIN}/`, priority: '1.0', lastmod: latest },
  { loc: `${ORIGIN}/activities`, priority: '0.8', lastmod: latest },
  { loc: `${ORIGIN}/interview`, priority: '0.8', lastmod: latestInterview },
  { loc: `${ORIGIN}/pccp/`, priority: '0.8' },
  { loc: `${ORIGIN}/recruit`, priority: '0.7' },
  ...articles.map((a) => ({ loc: `${ORIGIN}/activities/${a.id}`, priority: '0.6', lastmod: a.date })),
  ...interviews.map((a) => ({ loc: `${ORIGIN}/interview/${a.id}`, priority: '0.6', lastmod: a.date })),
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
  const list = articles.map((a) => `- [${a.title}](${ORIGIN}/activities/${a.id}) (${a.date}): ${summarize(a.body, 90)}`).join('\n');
  let out = llms.replace(new RegExp(BEGIN + '[\\s\\S]*?' + END), `${BEGIN}\n${list}\n${END}`);
  const IB = '<!-- interviews:begin -->';
  const IE = '<!-- interviews:end -->';
  if (out.includes(IB) && out.includes(IE)) {
    const ilist = interviews.map((a) => `- [${a.company}：${a.title}](${ORIGIN}/interview/${a.id}) (${a.date}): ${summarize(a.body, 90)}`).join('\n');
    out = out.replace(new RegExp(IB + '[\\s\\S]*?' + IE), `${IB}\n${ilist}\n${IE}`);
  }
  const MB = '<!-- members:begin -->';
  const ME = '<!-- members:end -->';
  if (out.includes(MB) && out.includes(ME)) {
    const mlist = [
      ...board.map((b) => `- ${b.role}：${b.name}（${b.desc}）`),
      ...['パートナー法人会員', 'メンバー法人会員'].map((t) => `- ${t}：` + members.filter((m) => m.tier === t).map((m) => m.name).join('、')),
    ].join('\n');
    out = out.replace(new RegExp(MB + '[\\s\\S]*?' + ME), `${MB}\n${mlist}\n${ME}`);
  }
  write('llms.txt', out);
} else {
  console.warn('  注意: llms.txt に記事一覧のマーカーがありません');
}

console.log('build: 完了');
