# サーキュラー・ラボ・広島 公式サイト

https://clh.or.jp/ （Cloudflare Pages。`main` = 本番、`staging` = https://preview.clh.or.jp/）

## 更新のしかた

1. 文言は `content.js`、記事は `news.md`、会員企業などは各 HTML を直接編集する
2. リポジトリ直下で次を実行する（Node 18 以降、外部ライブラリ不要）

   ```bash
   node tools/build.mjs
   ```

   - 各ページの文言を HTML に埋め込む（JavaScript を実行しない AI・クローラーにも本文が見えるように）
   - 記事ごとのページ `activities/<id>.html` を生成する（公開URLは `/activities/<id>`）
   - `sitemap.xml` と `llms.txt` の記事一覧を作り直す
   - `<script src="...?v=">` を `content.js` の `version` にそろえる

3. `staging` に push して確認 → 問題なければ `main` に push

`activities/` と `sitemap.xml` は自動生成なので直接編集しない。

## ローカル確認

```bash
python3 tools/devserver.py 8910
```

`/activities/<id>` のような拡張子なしURLも本番と同じように開ける。
