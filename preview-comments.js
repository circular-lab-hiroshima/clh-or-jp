/* テスト環境（preview.clh.or.jp など本番以外）で「ここを直したい」をコメントできる機能。
 *
 * 使い方: 右下の「コメント」→「＋ 場所を選んでコメント」→ ページ上の要素をクリック → 名前と本文を送信。
 * ページ上に番号付きのピンが立ち、一覧から返信（どう直したか）を書いたり、「対応済み」にしたり削除したりできる。
 * 保存先は /api/comments（functions/api/comments.js → Workers KV）。本番では何もしない。
 * 画面部品はすべて Shadow DOM の中に作り、サイトの CSS と干渉しないようにしている。
 * 利用者が書いた文字は必ず textContent で表示する（HTML として解釈しない）。
 */
(function () {
  'use strict';

  var PRODUCTION_HOSTS = ['clh.or.jp', 'www.clh.or.jp'];
  if (PRODUCTION_HOSTS.indexOf(location.hostname) !== -1) return;

  var API = '/api/comments';
  var NAME_KEY = 'clh-preview-comment-name';
  var PATH = location.pathname.replace(/\.html$/, '').replace(/\/index$/, '/') || '/';

  var state = { comments: [], open: false, picking: false, showResolved: false, available: true, replyingId: null };
  var host, root, ui = {};

  // ---------------------------------------------------------------- 小道具
  function el(tag, attrs, children) {
    var e = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'text') e.textContent = attrs[k];
      else if (k === 'on') Object.keys(attrs.on).forEach(function (ev) { e.addEventListener(ev, attrs.on[ev]); });
      else e.setAttribute(k, attrs[k]);
    });
    (children || []).forEach(function (c) { if (c) e.appendChild(c); });
    return e;
  }
  function storage(get, val) {
    try { return get ? localStorage.getItem(NAME_KEY) || '' : localStorage.setItem(NAME_KEY, val); } catch (e) { return ''; }
  }
  function fmtDate(iso) {
    var d = new Date(iso);
    if (isNaN(d)) return '';
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + d.getHours() + ':' + ('0' + d.getMinutes()).slice(-2);
  }

  // 要素を指す CSS セレクタ（近くの id を起点に、nth-of-type でたどる）
  function selectorFor(node) {
    var parts = [];
    while (node && node.nodeType === 1 && node !== document.documentElement) {
      if (node.id && document.querySelectorAll('#' + CSS.escape(node.id)).length === 1) {
        parts.unshift('#' + CSS.escape(node.id));
        return parts.join(' > ');
      }
      var tag = node.tagName.toLowerCase();
      var idx = 1, sib = node;
      while ((sib = sib.previousElementSibling)) if (sib.tagName === node.tagName) idx++;
      parts.unshift(tag + ':nth-of-type(' + idx + ')');
      if (tag === 'body') break;
      node = node.parentElement;
    }
    return parts.join(' > ');
  }
  function findTarget(c) {
    if (!c.selector) return null;
    try { return document.querySelector(c.selector); } catch (e) { return null; }
  }

  // ---------------------------------------------------------------- API
  function api(method, query, body) {
    return fetch(API + (query || ''), {
      method: method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store'
    }).then(function (res) {
      if (res.status === 404 && method === 'GET') { state.available = false; return null; }
      return res.json().then(function (data) {
        if (!res.ok) throw new Error(data && data.error || ('HTTP ' + res.status));
        return data;
      });
    });
  }
  function load() {
    return api('GET', '?path=' + encodeURIComponent(PATH)).then(function (data) {
      if (!data) return render();
      // 直前に自分で追加・変更したものは、KV の反映遅れで一覧に出ないことがあるので残す
      var byId = {};
      data.comments.forEach(function (c) { byId[c.id] = c; });
      state.comments.forEach(function (c) { if (c._local && !byId[c.id]) byId[c.id] = c; });
      state.comments = Object.keys(byId).map(function (k) { return byId[k]; })
        .filter(function (c) { return !c._deleted; })
        .sort(function (a, b) { return a.created < b.created ? -1 : 1; });
      render();
    }).catch(function (e) { showError('読み込めませんでした: ' + e.message); });
  }

  // ---------------------------------------------------------------- 描画
  var CSS_TEXT = [
    ':host{all:initial}',
    '[hidden]{display:none!important}',
    '*{box-sizing:border-box;font-family:"Hiragino Kaku Gothic ProN","Noto Sans JP",sans-serif}',
    '.fab{position:fixed;right:12px;bottom:52px;z-index:2147483000;padding:10px 18px;border:0;border-radius:999px;background:#B42020;color:#fff;font-size:13px;font-weight:700;cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.25)}',
    '.fab .n{display:inline-block;min-width:20px;margin-left:8px;padding:1px 6px;border-radius:999px;background:#fff;color:#B42020;font-size:11px}',
    '.panel{position:fixed;right:12px;bottom:100px;z-index:2147483000;width:min(380px,calc(100vw - 24px));max-height:min(70vh,640px);display:flex;flex-direction:column;background:#fff;color:#380C0C;border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.28);overflow:hidden;font-size:13px;line-height:1.6}',
    '.head{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid #F0D8B8;font-weight:700}',
    '.head .grow{flex:1}',
    '.btn{border:1px solid #F07820;background:#fff;color:#86400A;border-radius:999px;padding:6px 12px;font-size:12px;font-weight:700;cursor:pointer}',
    '.btn.primary{background:#B42020;border-color:#B42020;color:#fff}',
    '.btn.small{padding:3px 10px;font-size:11px}',
    '.x{border:0;background:none;font-size:18px;line-height:1;cursor:pointer;color:#6A2010}',
    '.list{overflow:auto;padding:8px 14px 14px}',
    '.empty{color:#6A2010;padding:12px 0}',
    '.item{padding:10px 0;border-bottom:1px solid #F7E7D2;cursor:pointer}',
    '.item.resolved{opacity:.75}',
    '.meta{display:flex;align-items:center;gap:6px;font-size:11px;color:#86400A}',
    '.num{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:50%;background:#B42020;color:#fff;font-size:11px;font-weight:700;flex:0 0 auto}',
    '.resolved .num{background:#999}',
    '.body{margin:4px 0;white-space:pre-wrap;word-break:break-word}',
    '.excerpt{font-size:11px;color:#999;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.actions{display:flex;gap:6px;margin-top:6px}',
    '.replies{margin:6px 0 0 10px;padding-left:10px;border-left:3px solid #F0D8B8}',
    '.reply{padding:4px 0}',
    '.reply .body{margin:2px 0 0}',
    '.replyform{margin-top:6px;display:flex;flex-direction:column;gap:6px}',
    '.replyform input[type=text],.replyform textarea{width:100%;padding:6px 8px;border:1px solid #F0D8B8;border-radius:6px;font-size:13px;color:#380C0C;background:#fff}',
    '.replyform textarea{height:72px;resize:vertical}',
    '.replyform .chk{display:flex;align-items:center;gap:6px;font-size:12px}',
    '.replyform .row{display:flex;justify-content:flex-end;gap:6px}',
    '.opts{display:flex;align-items:center;gap:6px;padding:8px 14px;border-top:1px solid #F0D8B8;font-size:12px}',
    '.err{padding:8px 14px;background:#FFF1F1;color:#B42020;font-size:12px}',
    '.pin{position:absolute;z-index:2147482000;width:26px;height:26px;margin:-13px 0 0 -13px;border-radius:50% 50% 50% 0;transform:rotate(-45deg);background:#B42020;border:2px solid #fff;box-shadow:0 3px 10px rgba(0,0,0,.35);cursor:pointer;display:flex;align-items:center;justify-content:center}',
    '.pin span{transform:rotate(45deg);color:#fff;font-size:11px;font-weight:700}',
    '.pin.resolved{background:#999}',
    '.hover{position:absolute;z-index:2147481000;pointer-events:none;border:2px dashed #B42020;background:rgba(180,32,32,.06);border-radius:4px}',
    '.flash{position:absolute;z-index:2147481000;pointer-events:none;border:3px solid #F07820;border-radius:6px;animation:fl 1.6s ease-out forwards}',
    '@keyframes fl{0%{opacity:1}100%{opacity:0}}',
    '.tip{position:fixed;left:50%;top:12px;transform:translateX(-50%);z-index:2147483000;padding:8px 16px;border-radius:999px;background:#380C0C;color:#fff;font-size:12px;font-weight:700}',
    '.form{position:absolute;z-index:2147483000;width:min(320px,calc(100vw - 24px));padding:12px;background:#fff;color:#380C0C;border-radius:12px;box-shadow:0 12px 40px rgba(0,0,0,.3);font-size:12px}',
    '.form label{display:block;margin:6px 0 2px;font-weight:700}',
    '.form input,.form textarea{width:100%;padding:6px 8px;border:1px solid #F0D8B8;border-radius:6px;font-size:13px;color:#380C0C;background:#fff}',
    '.form textarea{height:96px;resize:vertical}',
    '.form .row{display:flex;justify-content:flex-end;gap:6px;margin-top:8px}',
    '.form .target{font-size:11px;color:#999;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}'
  ].join('\n');

  function build() {
    host = el('div', { id: 'clh-preview-comments' });
    host.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;z-index:2147480000';
    document.body.appendChild(host);
    root = host.attachShadow({ mode: 'open' });
    root.appendChild(el('style', { text: CSS_TEXT }));
    ui.pins = el('div');
    root.appendChild(ui.pins);
    ui.fab = el('button', { class: 'fab', type: 'button', on: { click: togglePanel } });
    root.appendChild(ui.fab);
    ui.panel = el('div', { class: 'panel', hidden: '' });
    root.appendChild(ui.panel);
  }

  function render() {
    var visible = state.comments.filter(function (c) { return state.showResolved || !c.resolved; });
    var open = state.comments.filter(function (c) { return !c.resolved; }).length;

    // ボタン
    ui.fab.textContent = state.available ? 'コメント' : 'コメント（利用不可）';
    if (state.available && open) ui.fab.appendChild(el('span', { class: 'n', text: String(open) }));

    // ピン
    ui.pins.textContent = '';
    visible.forEach(function (c) {
      var t = findTarget(c);
      if (!t) return;
      var r = t.getBoundingClientRect();
      if (!r.width && !r.height) return;
      var pin = el('div', {
        class: 'pin' + (c.resolved ? ' resolved' : ''),
        title: c.name + ': ' + c.body,
        on: { click: function (e) { e.stopPropagation(); state.open = true; render(); focusItem(c.id); } }
      }, [el('span', { text: String(numberOf(c)) })]);
      pin.style.left = (r.left + scrollX + r.width * (c.x == null ? 0.5 : c.x)) + 'px';
      pin.style.top = (r.top + scrollY + r.height * (c.y == null ? 0.5 : c.y)) + 'px';
      ui.pins.appendChild(pin);
    });

    // パネル
    ui.panel.hidden = !state.open;
    if (!state.open) return;
    ui.panel.textContent = '';
    ui.panel.appendChild(el('div', { class: 'head' }, [
      el('span', { class: 'grow', text: 'このページのコメント' }),
      state.available ? el('button', { class: 'btn primary small', type: 'button', text: '＋ 場所を選んでコメント', on: { click: startPicking } }) : null,
      el('button', { class: 'x', type: 'button', 'aria-label': '閉じる', text: '×', on: { click: togglePanel } })
    ]));
    if (ui.error) ui.panel.appendChild(el('div', { class: 'err', text: ui.error }));
    var list = el('div', { class: 'list' });
    if (!state.available) {
      list.appendChild(el('div', { class: 'empty', text: 'この環境ではコメントを保存できません。' }));
    } else if (!visible.length) {
      list.appendChild(el('div', { class: 'empty', text: state.comments.length ? '未対応のコメントはありません。' : 'まだコメントはありません。' }));
    }
    visible.forEach(function (c) {
      var t = findTarget(c);
      var item = el('div', { class: 'item' + (c.resolved ? ' resolved' : ''), 'data-id': c.id, on: { click: function () { reveal(c); } } }, [
        el('div', { class: 'meta' }, [
          el('span', { class: 'num', text: String(numberOf(c)) }),
          el('span', { text: c.name + ' ・ ' + fmtDate(c.created) + (c.vw ? ' ・ 幅' + c.vw + 'px' : '') + (c.resolved ? ' ・ 対応済み' : '') })
        ]),
        el('div', { class: 'body', text: c.body }),
        el('div', { class: 'excerpt', text: t ? '対象: ' + (c.excerpt || c.selector) : '対象の要素が見つかりません（' + (c.excerpt || c.selector || '不明') + '）' }),
        repliesEl(c),
        state.replyingId === c.id ? replyForm(c) : null,
        el('div', { class: 'actions' }, [
          state.replyingId === c.id ? null : el('button', { class: 'btn small', type: 'button', text: '返信・対応内容', on: { click: function (e) { e.stopPropagation(); state.replyingId = c.id; render(); focusItem(c.id); } } }),
          el('button', { class: 'btn small', type: 'button', text: c.resolved ? '未対応に戻す' : '対応済みにする', on: { click: function (e) { e.stopPropagation(); setResolved(c, !c.resolved); } } }),
          el('button', { class: 'btn small', type: 'button', text: '削除', on: { click: function (e) { e.stopPropagation(); remove(c); } } })
        ])
      ]);
      list.appendChild(item);
    });
    ui.panel.appendChild(list);
    var resolvedCount = state.comments.length - open;
    var cb = el('input', { type: 'checkbox', id: 'sr', on: { change: function () { state.showResolved = cb.checked; render(); } } });
    cb.checked = state.showResolved;
    ui.panel.appendChild(el('label', { class: 'opts', for: 'sr' }, [cb, el('span', { text: '対応済みも表示（' + resolvedCount + '件）' })]));
  }

  // 返信（どう直したか等）の表示
  function repliesEl(c) {
    if (!c.replies || !c.replies.length) return null;
    return el('div', { class: 'replies' }, c.replies.map(function (r) {
      return el('div', { class: 'reply' }, [
        el('div', { class: 'meta', text: '↳ ' + r.name + ' ・ ' + fmtDate(r.created) }),
        el('div', { class: 'body', text: r.body })
      ]);
    }));
  }
  function replyForm(c) {
    var name = el('input', { type: 'text', maxlength: '40', placeholder: 'お名前' });
    name.value = storage(true);
    var body = el('textarea', { maxlength: '2000', placeholder: 'どう直したか・返事など' });
    var done = el('input', { type: 'checkbox' });
    done.checked = !c.resolved;
    var send = el('button', { class: 'btn primary small', type: 'button', text: '返信する' });
    var cancel = el('button', { class: 'btn small', type: 'button', text: 'キャンセル', on: { click: function () { state.replyingId = null; render(); } } });
    var box = el('div', { class: 'replyform', on: { click: function (e) { e.stopPropagation(); } } }, [
      name, body,
      el('label', { class: 'chk' }, [done, el('span', { text: c.resolved ? '（対応済みのまま）' : 'あわせて対応済みにする' })]),
      el('div', { class: 'row' }, [cancel, send])
    ]);
    if (c.resolved) done.parentNode.hidden = true;
    setTimeout(function () { body.focus(); }, 0);
    send.addEventListener('click', function () {
      if (!body.value.trim()) { body.focus(); return; }
      send.disabled = true;
      storage(false, name.value.trim());
      var payload = { reply: { name: name.value.trim(), body: body.value } };
      if (!c.resolved && done.checked) payload.resolved = true;
      api('PATCH', '?id=' + encodeURIComponent(c.id), payload).then(function (data) {
        Object.assign(c, data.comment, { _local: true });
        state.replyingId = null;
        render();
      }).catch(function (e) { send.disabled = false; showError('返信できませんでした: ' + e.message); });
    });
    return box;
  }

  function numberOf(c) { return state.comments.indexOf(c) + 1; }
  function showError(msg) { ui.error = msg; render(); setTimeout(function () { ui.error = ''; render(); }, 6000); }
  function togglePanel() { state.open = !state.open; if (state.open) load(); render(); }
  function focusItem(id) {
    var item = ui.panel.querySelector('[data-id="' + CSS.escape(id) + '"]');
    if (item) item.scrollIntoView({ block: 'nearest' });
  }
  function reveal(c) {
    var t = findTarget(c);
    if (!t) return;
    t.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setTimeout(function () {
      var r = t.getBoundingClientRect();
      var f = el('div', { class: 'flash' });
      f.style.cssText = 'left:' + (r.left + scrollX - 4) + 'px;top:' + (r.top + scrollY - 4) + 'px;width:' + (r.width + 8) + 'px;height:' + (r.height + 8) + 'px';
      root.appendChild(f);
      setTimeout(function () { f.remove(); }, 1700);
    }, 450);
  }

  // ---------------------------------------------------------------- 場所を選ぶ
  var hoverBox, tip;
  function isOwn(node) { return node === host || (node && node.closest && node.closest('#clh-preview-comments')); }
  function onMove(e) {
    var t = e.target;
    if (isOwn(t)) { hoverBox.hidden = true; return; }
    var r = t.getBoundingClientRect();
    hoverBox.hidden = false;
    hoverBox.style.cssText = 'left:' + (r.left + scrollX) + 'px;top:' + (r.top + scrollY) + 'px;width:' + r.width + 'px;height:' + r.height + 'px';
  }
  function onPick(e) {
    if (isOwn(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    var t = e.target;
    var r = t.getBoundingClientRect();
    stopPicking();
    openForm(t, (e.clientX - r.left) / (r.width || 1), (e.clientY - r.top) / (r.height || 1), e.pageX, e.pageY);
  }
  function onKey(e) { if (e.key === 'Escape') stopPicking(); }
  function startPicking() {
    if (state.picking) return;
    state.picking = true;
    state.open = false;
    render();
    hoverBox = el('div', { class: 'hover', hidden: '' });
    tip = el('div', { class: 'tip', text: 'コメントしたい場所をクリック（Esc で中止）' });
    root.appendChild(hoverBox);
    root.appendChild(tip);
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onPick, true);
    document.addEventListener('keydown', onKey, true);
    document.documentElement.style.cursor = 'crosshair';
  }
  function stopPicking() {
    state.picking = false;
    if (hoverBox) hoverBox.remove();
    if (tip) tip.remove();
    document.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('click', onPick, true);
    document.removeEventListener('keydown', onKey, true);
    document.documentElement.style.cursor = '';
  }

  // ---------------------------------------------------------------- 入力フォーム
  function openForm(target, fx, fy, pageX, pageY) {
    var excerpt = (target.textContent || target.getAttribute('alt') || target.tagName.toLowerCase()).replace(/\s+/g, ' ').trim().slice(0, 80);
    var name = el('input', { type: 'text', maxlength: '40', placeholder: '例: 定金' });
    name.value = storage(true);
    var body = el('textarea', { maxlength: '2000', placeholder: '直したい内容を書いてください' });
    var send = el('button', { class: 'btn primary', type: 'button', text: '送信' });
    var cancel = el('button', { class: 'btn', type: 'button', text: 'キャンセル' });
    var form = el('div', { class: 'form' }, [
      el('div', { class: 'target', text: '対象: ' + excerpt }),
      el('label', { text: 'お名前' }), name,
      el('label', { text: 'コメント' }), body,
      el('div', { class: 'row' }, [cancel, send])
    ]);
    var w = Math.min(320, innerWidth - 24);
    form.style.left = Math.max(12 + scrollX, Math.min(pageX + 12, scrollX + innerWidth - w - 12)) + 'px';
    form.style.top = (pageY + 12) + 'px';
    root.appendChild(form);
    body.focus();
    cancel.addEventListener('click', function () { form.remove(); });
    send.addEventListener('click', function () {
      if (!body.value.trim()) { body.focus(); return; }
      send.disabled = true;
      send.textContent = '送信中…';
      storage(false, name.value.trim());
      api('POST', '', {
        path: PATH,
        selector: selectorFor(target),
        excerpt: excerpt,
        x: fx, y: fy,
        vw: innerWidth,
        name: name.value.trim(),
        body: body.value
      }).then(function (data) {
        data.comment._local = true;
        state.comments.push(data.comment);
        form.remove();
        state.open = true;
        render();
        focusItem(data.comment.id);
      }).catch(function (e) {
        send.disabled = false;
        send.textContent = '送信';
        alert('送信できませんでした: ' + e.message);
      });
    });
  }

  // ---------------------------------------------------------------- 対応済み・削除
  function setResolved(c, resolved) {
    api('PATCH', '?id=' + encodeURIComponent(c.id), { resolved: resolved }).then(function (data) {
      Object.assign(c, data.comment, { _local: true });
      render();
    }).catch(function (e) { showError('更新できませんでした: ' + e.message); });
  }
  function remove(c) {
    if (!confirm('このコメントを削除しますか？（元に戻せません）\n\n' + c.body.slice(0, 80))) return;
    api('DELETE', '?id=' + encodeURIComponent(c.id)).then(function () {
      state.comments = state.comments.filter(function (x) { return x !== c; });
      render();
    }).catch(function (e) { showError('削除できませんでした: ' + e.message); });
  }

  // ---------------------------------------------------------------- 起動
  function init() {
    build();
    render();
    load();
    // 画像の読み込みや画面幅の変化でレイアウトが動くので、ピンの位置を付け直す
    var timer;
    function relayout() { clearTimeout(timer); timer = setTimeout(render, 150); }
    addEventListener('resize', relayout);
    addEventListener('load', relayout);
    if (window.ResizeObserver) new ResizeObserver(relayout).observe(document.body);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
