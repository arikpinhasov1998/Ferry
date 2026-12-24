import http.cookiejar
import json
import os
import ssl
import threading
import time
import urllib.error
import urllib.request

import pytest

from conftest import free_port, make_tree
from ferry.config import Config
from ferry.daemon import Daemon
from ferry.web import check_password, hash_password

PASSWORD = "correct horse"


class Browser:
    """A tiny cookie-keeping HTTP client, like a browser tab."""

    def __init__(self, base, ctx=None):
        self.base = base
        self.jar = http.cookiejar.CookieJar()
        handlers = [urllib.request.HTTPCookieProcessor(self.jar)]
        if ctx:
            handlers.append(urllib.request.HTTPSHandler(context=ctx))
        self.opener = urllib.request.build_opener(*handlers)
        self.csrf = None

    def req(self, method, path, body=None, csrf=True, raw=False):
        data = json.dumps(body).encode() if body is not None else None
        r = urllib.request.Request(self.base + path, data=data, method=method)
        if data is not None:
            r.add_header("Content-Type", "application/json")
        if csrf and self.csrf and method != "GET":
            r.add_header("X-Ferry-CSRF", self.csrf)
        try:
            with self.opener.open(r, timeout=15) as resp:
                payload = resp.read()
                return resp.status, (payload if raw else json.loads(payload)), resp.headers
        except urllib.error.HTTPError as e:
            payload = e.read()
            return e.code, (payload if raw else json.loads(payload or b"{}")), e.headers

    def login(self, password=PASSWORD, user="admin"):
        status, body, _ = self.req("POST", "/auth/login", {"username": user, "password": password}, csrf=False)
        if status == 200:
            self.csrf = body["csrf"]
        return status, body


def wait_for(cond, timeout=15):
    end = time.time() + timeout
    while time.time() < end:
        v = cond()
        if v:
            return v
        time.sleep(0.05)
    raise AssertionError("condition not met in time")


def start(tls=False):
    cfg = Config()
    cfg.set("api.port", free_port())
    cfg.set("web.password_hash", hash_password(PASSWORD))
    port = free_port()
    d = Daemon(cfg, web={"host": "127.0.0.1", "port": port, "tls": tls})
    t = threading.Thread(target=d.run_forever, daemon=True)
    t.start()
    wait_for(lambda: d.web is not None)
    scheme = "https" if tls else "http"
    return d, t, f"{scheme}://127.0.0.1:{port}"


@pytest.fixture
def web():
    d, t, base = start()
    yield d, base
    d.stop()
    t.join(20)


def test_pages_and_security_headers(web):
    d, base = web
    b = Browser(base)
    status, html, headers = b.req("GET", "/", raw=True)
    assert status == 200 and b"<title>Ferry</title>" in html
    assert "default-src 'self'" in headers["Content-Security-Policy"] and headers["X-Frame-Options"] == "DENY"
    for path in ("/app.js", "/app.css", "/icon.svg", "/favicon.ico", "/manifest.webmanifest"):
        assert b.req("GET", path, raw=True)[0] == 200
    assert b.req("GET", "/../ferry/web.py", raw=True)[0] == 404
    status, body, _ = b.req("GET", "/api/status")
    assert status == 401
    assert b.req("GET", "/auth/me")[1] == {"logged_in": False, "password_set": True}


def test_login_csrf_and_copy(web, tmp_path):
    d, base = web
    b = Browser(base)
    assert b.login("wrong")[0] == 401
    assert b.login()[0] == 200
    cookie = next(iter(b.jar))
    assert cookie.has_nonstandard_attr("HttpOnly") or "httponly" in {k.lower() for k in cookie._rest}
    me = b.req("GET", "/auth/me")[1]
    assert me["logged_in"] and me["user"] == "admin" and me["csrf"] == b.csrf
    assert b.req("GET", "/api/status")[0] == 200

    src = tmp_path / "src"
    make_tree(src, {"a.txt": "a", "b/c.txt": "c"})
    spec = {"spec": {"source": str(src), "dest": str(tmp_path / "dst")}}
    assert b.req("POST", "/api/run", spec, csrf=False)[0] == 403          # no CSRF token: refused
    status, run, _ = b.req("POST", "/api/run", spec)
    assert status == 200
    wait_for(lambda: b.req("GET", f"/api/runs/{run['id']}")[1]["phase"] == "done")
    assert (tmp_path / "dst" / "b" / "c.txt").read_text() == "c"
    log = b.req("GET", f"/api/runs/{run['id']}/log", raw=True)[1]
    assert b"copied a.txt" in log

    assert b.req("POST", "/auth/logout")[0] == 200
    assert b.req("GET", "/api/status")[0] == 401


def test_page_cannot_change_server_settings_or_stop_it(web):
    d, base = web
    b = Browser(base)
    b.login()
    cfg = b.req("GET", "/api/config")[1]
    assert "password_hash" not in json.dumps(cfg) and cfg["web"]["password_set"] is True
    assert "token" not in cfg["api"]
    for key in ("web.port", "web.password_hash", "api.host"):
        assert b.req("POST", "/api/config", {key: "x"})[0] == 403
    assert b.req("POST", "/api/shutdown")[0] == 403
    status, cfg, _ = b.req("POST", "/api/config", {"machine_name": "nas"})
    assert status == 200 and cfg["machine_name"] == "nas"


def test_login_lockout():
    from ferry.web import LoginLimiter
    lim = LoginLimiter()
    for _ in range(4):
        lim.failed("1.2.3.4")
    assert lim.wait_time("1.2.3.4") == 0
    lim.failed("1.2.3.4")
    assert 25 < lim.wait_time("1.2.3.4") <= 30
    assert lim.wait_time("5.6.7.8") == 0
    lim.ok("1.2.3.4")
    assert lim.wait_time("1.2.3.4") == 0


def test_lockout_over_http(web):
    d, base = web
    b = Browser(base)
    for _ in range(5):
        assert b.login("nope")[0] == 401
    status, body = b.login()                       # even the right password waits now
    assert status == 429 and "Try again" in body["error"]


def test_folder_browser(web, tmp_path):
    d, base = web
    b = Browser(base)
    b.login()
    tmp_path = tmp_path / "browse"
    tmp_path.mkdir()
    (tmp_path / "alpha").mkdir()
    (tmp_path / ".hidden").mkdir()
    (tmp_path / "file.txt").write_text("x")
    status, r, _ = b.req("GET", f"/api/fs?path={tmp_path}")
    assert status == 200 and r["dirs"] == ["alpha"] and r["parent"] == str(tmp_path.parent)
    assert ".hidden" in b.req("GET", f"/api/fs?path={tmp_path}&hidden=1")[1]["dirs"]
    assert b.req("GET", f"/api/fs?path={tmp_path / 'file.txt'}")[0] == 400
    assert b.req("POST", "/api/fs", {"path": str(tmp_path / "new" / "deep")})[0] == 200
    assert (tmp_path / "new" / "deep").is_dir()
    assert b.req("POST", "/api/fs", {"path": "relative"})[0] == 400


def test_change_password(web):
    d, base = web
    b = Browser(base)
    b.login()
    other = Browser(base)
    other.login()
    assert b.req("POST", "/api/web/password", {"current": "bad", "new": "another one"})[0] == 403
    assert b.req("POST", "/api/web/password", {"current": PASSWORD, "new": "short"})[0] == 400
    assert b.req("POST", "/api/web/password", {"current": PASSWORD, "new": "another one"})[0] == 200
    assert b.req("GET", "/api/status")[0] == 200            # this browser stays signed in
    assert other.req("GET", "/api/status")[0] == 401        # others are signed out
    assert check_password("another one", d.config.get("web.password_hash"))
    assert Browser(base).login()[0] == 401


def test_info_and_telegram_setup_validation(web):
    d, base = web
    b = Browser(base)
    b.login()
    info = b.req("GET", "/api/web/info")[1]
    assert info["urls"] and info["tls"] is False and "installed" in info["system_service"]
    status, body, _ = b.req("POST", "/api/telegram/setup/start", {"token": "not a token"})
    assert status == 400 and "token" in body["error"]


def test_https_self_signed(tmp_path):
    pytest.importorskip("cryptography")
    d, t, base = start(tls=True)
    try:
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        b = Browser(base, ctx)
        status, html, headers = b.req("GET", "/", raw=True)
        assert status == 200 and "max-age" in headers["Strict-Transport-Security"]
        assert b.login()[0] == 200
        cookie = next(iter(b.jar))
        assert cookie.secure
        from ferry.config import data_dir
        assert (data_dir() / "web-cert.pem").exists()
        if os.name != "nt":                      # Windows has no mode bits; the profile folder is private there
            assert (data_dir() / "web-key.pem").stat().st_mode & 0o077 == 0
    finally:
        d.stop()
        t.join(20)


def test_password_hashing():
    h = hash_password("secret-pass")
    assert h.startswith("scrypt$") and check_password("secret-pass", h) and not check_password("secret-pas", h)
    assert hash_password("secret-pass") != h                # salted
    assert not check_password("x", "garbage")


def test_system_unit_text():
    from ferry.service import system_unit_text
    text = system_unit_text(["/opt/ferry/ferry", "web", "run"], "backup", "/var/lib/ferry")
    assert "User=backup" in text and 'Environment="FERRY_HOME=/var/lib/ferry"' in text
    assert "ExecStart=/opt/ferry/ferry web run" in text and "WantedBy=multi-user.target" in text
    assert "Restart=on-failure" in text


def test_password_changed_from_cli_works_without_restart(web):
    d, base = web
    from ferry.config import Config
    other = Config()                                   # what "ferry web passwd" does in another process
    time.sleep(0.01)
    other.set("web.password_hash", hash_password("from the terminal"))
    assert Browser(base).login("from the terminal")[0] == 200
    assert Browser(base).login()[0] == 401


def test_self_signed_certificate_with_very_long_host_name(tmp_path, monkeypatch):
    pytest.importorskip("cryptography")
    from cryptography import x509

    from ferry import web
    monkeypatch.setattr(web.socket, "gethostname", lambda: "runner-" + "x" * 90 + ".local")
    cert, key = web.ensure_self_signed(tmp_path)
    c = x509.load_pem_x509_certificate(cert.read_bytes())
    cn = c.subject.get_attributes_for_oid(x509.oid.NameOID.COMMON_NAME)[0].value
    assert len(cn) <= 64 and cn.startswith("Ferry on runner-")


def test_password_from_environment_and_stdin(monkeypatch):
    import argparse
    import io

    from ferry import cli
    cfg = Config()
    monkeypatch.setenv("FERRY_WEB_PASSWORD", "from env 123")
    assert cli._ensure_web_password(cfg) is None
    assert check_password("from env 123", cfg.get("web.password_hash"))
    monkeypatch.setenv("FERRY_WEB_PASSWORD", "other one 456")       # never overwrites an existing password
    cli._ensure_web_password(cfg)
    assert check_password("from env 123", cfg.get("web.password_hash"))
    monkeypatch.setattr(cli.sys, "stdin", io.StringIO("piped password\n"))
    assert cli.cmd_web(argparse.Namespace(web_cmd="passwd", username=None, stdin=True)) == 0
    assert check_password("piped password", Config().get("web.password_hash"))
    monkeypatch.setattr(cli.sys, "stdin", io.StringIO("short\n"))
    assert cli.cmd_web(argparse.Namespace(web_cmd="passwd", username=None, stdin=True)) == 2
