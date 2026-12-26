#!/usr/bin/env python3
"""Build the explorer site from site/ into a directory ready for IPFS.

Every URL of the site gets its own HTML page, rendered from the template
site/page.html:

  /              index.html            the node list
  /utxo/         utxo/index.html       unspent coins
  /utxo/spent/   utxo/spent/index.html spent coins
  /node/<id>     node/index.html       one node      (via _redirects)
  /address/<a>   address/index.html    one address   (via _redirects)
  anything else  404.html                            (via _redirects)

The pages of fixed URLs refer to the scripts and styles by relative paths, so
they work from an IPFS gateway path (/ipfs/<cid>/...) as well as from the
site's own domain. The pages behind _redirects serve many URLs of different
depth, so they use absolute paths; _redirects works only where the site is the
root of its origin (a DNSLink domain or a subdomain gateway), which is also
the only place those pages are served from.

Usage:
  python3 build.py [--out DIR]           build (default: out/)
  python3 build.py --serve [--port N]    build, then serve DIR locally with
                                         the same _redirects rules
Standard library only.
"""

import argparse
import html
import http.server
import os
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
SRC = HERE / "site"
TEMPLATE = "page.html"
# Crawlers need absolute URLs in canonical links and link-preview tags.
SITE_URL = "https://explorer.tier.org/"

DEFAULT_DESCRIPTION = (
    "Live state of the Tier network: validators and their reachability, "
    "as seen by the network's witnesses."
)

# (output file, root of the site relative to the page, title, description,
#  canonical path or None for a page that serves many URLs)
PAGES = [
    ("index.html", "./", "Tier network explorer", DEFAULT_DESCRIPTION, ""),
    ("utxo/index.html", "../", "Unspent coins - Tier explorer",
     "Unspent coins held by the Tier network's keepers: multisig coins, "
     "payments sent with --keep and genesis coins.", "utxo/"),
    ("utxo/spent/index.html", "../../", "Spent coins - Tier explorer",
     "Coins spent on the Tier network, with the transaction that spent each.",
     "utxo/spent/"),
    ("node/index.html", "/", "Node - Tier explorer",
     "A Tier backbone node and its reachability, as seen by the network's witnesses.",
     None),
    ("address/index.html", "/", "Address - Tier explorer",
     "Unspent coins of a Tier address held by the network's keepers.", None),
    ("404.html", "/", "Not found - Tier explorer", DEFAULT_DESCRIPTION, None),
]

# Kubo's _redirects: evaluated only for paths that do not exist; first match
# wins; status 200 serves the target in place of the requested path.
REDIRECTS = [
    ("/node/*", "/node/index.html", 200),
    ("/address/*", "/address/index.html", 200),
    ("/*", "/404.html", 404),
]


def log(msg):
    print(msg, flush=True)


def render(template, root, title, description, canonical):
    def attr(s):
        return html.escape(s, quote=True)

    if canonical is None:
        canonical_tag = og_url = ""
    else:
        url = attr(SITE_URL + canonical)
        canonical_tag = f'  <link rel="canonical" href="{url}">\n'
        og_url = f'  <meta property="og:url" content="{url}">\n'
    out = template
    for key, value in (
        ("{{root}}", attr(root)),
        ("{{title}}", attr(title)),
        ("{{description}}", attr(description)),
        ("{{site}}", attr(SITE_URL)),
        ("{{canonical}}", canonical_tag),
        ("{{og_url}}", og_url),
    ):
        out = out.replace(key, value)
    if "{{" in out:
        raise SystemExit("unknown placeholder left in the page: " + out[out.index("{{"):][:40])
    return out


def build(out):
    template = (SRC / TEMPLATE).read_text(encoding="utf-8")
    if out.exists():
        shutil.rmtree(out)
    files = [p for p in sorted(SRC.rglob("*")) if p.is_file() and p.name != TEMPLATE]
    for i, p in enumerate(files, 1):
        rel = p.relative_to(SRC)
        (out / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(p, out / rel)
        log(f"[{i}/{len(files)}] copy   {rel}")
    for i, (name, root, title, description, canonical) in enumerate(PAGES, 1):
        dest = out / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(render(template, root, title, description, canonical), encoding="utf-8")
        log(f"[{i}/{len(PAGES)}] page   {name}")
    lines = [f"{src}  {dst}  {code}" for src, dst, code in REDIRECTS]
    (out / "_redirects").write_text("\n".join(lines) + "\n", encoding="utf-8")
    log(f"[1/1] rules  _redirects ({len(REDIRECTS)} rules)")
    log(f"built {out}")


def match(pattern, path):
    if pattern.endswith("*"):
        return path.startswith(pattern[:-1])
    return path == pattern


def serve(out, port):
    """Serve `out` like the IPFS gateway does for a DNSLink site: files and
    directories as they are, _redirects for paths that do not exist."""

    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a, **kw):
            super().__init__(*a, directory=str(out), **kw)

        def send_head(self):
            path = self.path.split("?", 1)[0].split("#", 1)[0]
            local = Path(self.translate_path(path))
            if not local.exists():
                for src, dst, code in REDIRECTS:
                    if match(src, path):
                        return self.serve_file(out / dst.lstrip("/"), code)
            return super().send_head()

        def serve_file(self, file, code):
            data = file.read_bytes()
            self.send_response(code)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(data)
            return None

    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    log(f"serving {out} at http://127.0.0.1:{port}/")
    httpd.serve_forever()


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--out", default=str(HERE / "out"), help="output directory (default: out/)")
    ap.add_argument("--serve", action="store_true", help="serve the built site locally")
    ap.add_argument("--port", type=int, default=8000)
    args = ap.parse_args()
    out = Path(args.out).resolve()
    if out == SRC or SRC in out.parents:
        raise SystemExit("--out must be outside site/")
    build(out)
    if args.serve:
        try:
            serve(out, args.port)
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    sys.stdout.reconfigure(line_buffering=True)
    os.umask(0o022)
    main()
