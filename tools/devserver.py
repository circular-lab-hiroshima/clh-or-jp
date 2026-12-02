"""ローカル確認用の簡易サーバー。

Cloudflare Pages と同じく、/activities/forum-2026-01 のような拡張子なしURLで
activities/forum-2026-01.html を返す。使い方（リポジトリ直下で）:

    python3 tools/devserver.py 8910
"""
import http.server
import os
import sys


class Handler(http.server.SimpleHTTPRequestHandler):
    def translate_path(self, path):
        full = super().translate_path(path)
        # /activities のように同名のフォルダと .html が両方あるときも .html を優先する
        if not full.endswith(os.sep) and os.path.isfile(full + ".html") and not os.path.isfile(full):
            return full + ".html"
        return full

    def send_error(self, code, message=None, explain=None):
        # 本番と同じく、見つからないURLには 404.html を返す
        if code == 404 and os.path.exists("404.html"):
            body = open("404.html", "rb").read()
            self.send_response(404)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().send_error(code, message, explain)


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8910
    http.server.ThreadingHTTPServer(("", port), Handler).serve_forever()
