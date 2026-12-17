"""Sign in to Molecool once, so live_server.py can fetch camera stream tokens with your account.

Molecool's website logs in by QR: the site shows a code, you scan it in the Molecool app (where you are already
signed in), and the web session becomes authenticated. This script does that from the terminal:

    uv run --with qrcode molecool_login.py

It prints a QR in the terminal (and writes cctv_raw/molecool_qr.png). Scan it with the Molecool app. When the app
approves, the authenticated session cookies are saved to cctv_raw/molecool_session.json (gitignored), and
live_server.py picks them up. Re-run this whenever the session expires.

Only Molecool is contacted. Nothing is sent anywhere else.
"""
import http.cookiejar as C
import json
import re
import sys
import time
import urllib.request as U
from html import unescape
from pathlib import Path

UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"
BASE = "https://molecool.id"
OUT = Path("cctv_raw/molecool_session.json")
QR_PNG = Path("cctv_raw/molecool_qr.png")

jar = C.CookieJar()
op = U.build_opener(U.HTTPCookieProcessor(jar))


def req(url, data=None, headers=None):
    r = U.Request(url, data=data, headers=headers or {})
    r.add_header("User-Agent", UA)
    return op.open(r, timeout=25)


def main():
    page = req(f"{BASE}/live-cctv").read().decode("utf-8", "replace")
    csrf = re.search(r'csrf-token" content="([^"]+)"', page).group(1)
    comp = None
    for m in re.finditer(r'wire:initial-data="([^"]+)"', page):
        d = json.loads(unescape(m.group(1)))
        if d.get("fingerprint", {}).get("name") == "modal-login":
            comp = d
            break
    if not comp:
        sys.exit("could not find the login form on Molecool's page (did the site change?)")

    msg = {"fingerprint": comp["fingerprint"], "serverMemo": comp["serverMemo"],
           "updates": [{"type": "callMethod", "payload": {"id": "q", "method": "generateQr", "params": []}}]}
    resp = json.loads(req(f"{BASE}/livewire/message/modal-login", data=json.dumps(msg).encode(),
                          headers={"Content-Type": "application/json", "X-CSRF-TOKEN": csrf,
                                   "X-Livewire": "true", "Referer": f"{BASE}/live-cctv"}).read().decode())
    code = resp.get("serverMemo", {}).get("data", {}).get("code")
    if not code:
        sys.exit("Molecool did not return a login code")

    import qrcode
    qr = qrcode.QRCode(border=2)
    qr.add_data(code)
    qr.make(fit=True)
    OUT.parent.mkdir(exist_ok=True)
    try:
        qr.make_image().save(QR_PNG)
    except Exception:
        pass
    print("\nScan this with the Molecool app (Sign In):\n")
    qr.print_ascii(invert=True)
    print(f"\n(also saved to {QR_PNG})\nWaiting for you to scan... (Ctrl-C to stop)\n")

    deadline = time.time() + 180
    while time.time() < deadline:
        try:
            r = req(f"{BASE}/check-qr", data=json.dumps({"code": code}).encode(),
                    headers={"Content-Type": "application/json", "X-CSRF-TOKEN": csrf,
                             "Referer": f"{BASE}/live-cctv"})
            if json.loads(r.read().decode()).get("success"):
                cookies = {c.name: c.value for c in jar}
                OUT.write_text(json.dumps({"cookies": cookies, "csrf": csrf, "at": int(time.time())}))
                print(f"Signed in. Session saved to {OUT}")
                return
        except Exception:
            pass
        time.sleep(2)
    sys.exit("Timed out waiting for the scan. Run it again.")


if __name__ == "__main__":
    main()
