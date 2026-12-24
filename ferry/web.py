"""Browser interface: serves the web app and a session-protected copy of the service API.

Runs inside the background service (``ferry web run`` in the foreground, or the system
service installed with ``sudo ferry web install``). Security:

* one admin account; the password is stored as a scrypt hash in config.json (mode 0600)
* login sets an HttpOnly, SameSite=Strict session cookie (Secure over HTTPS); sessions
  expire after ``web.session_hours`` without activity
* every changing request (POST/DELETE) must also carry the session's CSRF token header
* repeated wrong passwords lock that address out for a growing time (30 s … 15 min)
* strict Content-Security-Policy, no framing, no referrer; static files from a fixed list
* the page cannot change listening/HTTPS/API settings or stop the service
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import ipaddress
import json
import os
import secrets
import socket
import ssl
import string
import threading
import time
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from ferry import __version__
from ferry.api import ApiError, _FastBindServer
from ferry.config import data_dir

STATIC_DIR = Path(__file__).resolve().parent / "webui"
ASSETS = Path(__file__).resolve().parent / "assets"
STATIC = {                                   # url -> (file, content type)
    "/": (STATIC_DIR / "index.html", "text/html; charset=utf-8"),
    "/index.html": (STATIC_DIR / "index.html", "text/html; charset=utf-8"),
    "/app.js": (STATIC_DIR / "app.js", "text/javascript; charset=utf-8"),
    "/app.css": (STATIC_DIR / "app.css", "text/css; charset=utf-8"),
    "/icon.svg": (ASSETS / "ferry.svg", "image/svg+xml"),
    "/icon-192.png": (ASSETS / "icon-256.png", "image/png"),
    "/favicon.ico": (ASSETS / "ferry.ico", "image/x-icon"),
    "/manifest.webmanifest": (STATIC_DIR / "manifest.webmanifest", "application/manifest+json"),
}
COOKIE = "ferry_session"
SECURITY_HEADERS = {
    "Content-Security-Policy": ("default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; "
                                "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"),
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
}
# what the browser page may not change through /api/config
BLOCKED_CONFIG_PREFIXES = ("api.", "web.")


# ------------------------------------------------------------- passwords --
def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    n, r, p = 2 ** 14, 8, 1
    digest = hashlib.scrypt(password.encode(), salt=salt, n=n, r=r, p=p, dklen=32)
    return "scrypt${}${}${}${}${}".format(n, r, p, base64.b64encode(salt).decode(), base64.b64encode(digest).decode())


def check_password(password: str, stored: str) -> bool:
    try:
        algo, n, r, p, salt, digest = stored.split("$")
        if algo != "scrypt":
            return False
        calc = hashlib.scrypt(password.encode(), salt=base64.b64decode(salt), n=int(n), r=int(r), p=int(p),
                              dklen=len(base64.b64decode(digest)))
        return hmac.compare_digest(calc, base64.b64decode(digest))
    except (ValueError, TypeError):
        return False


def random_password(length: int = 16) -> str:
    alphabet = string.ascii_letters + string.digits
    return "".join(secrets.choice(alphabet) for _ in range(length))


def password_problem(pw: str) -> str | None:
    if len(pw) < 8:
        return "The password must have at least 8 characters."
    return None


# --------------------------------------------------------------- network --
def local_addresses() -> list[str]:
    """This machine's main IPv4 address on the network (best effort).

    Found by "connecting" a UDP socket (no packet is sent). Deliberately no lookup of the
    computer's own name: on some machines (macOS especially) that waits for DNS for many seconds.
    """
    found = []
    for probe in ("192.0.2.1", "10.255.255.255"):
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
                s.connect((probe, 9))
                found.append(s.getsockname()[0])
        except OSError:
            pass
    return [a for a in dict.fromkeys(found) if not a.startswith(("127.", "0."))]


def urls(cfg) -> list[str]:
    scheme = "https" if cfg.get("web.tls") else "http"
    host, port = cfg.get("web.host", "0.0.0.0"), int(cfg.get("web.port", 8765))
    hosts = (local_addresses() + ["localhost"]) if host in ("0.0.0.0", "::", "") else [host]
    return [f"{scheme}://{h}:{port}/" for h in hosts]


def ensure_self_signed(directory: Path) -> tuple[Path, Path]:
    """Create (once) a self-signed certificate for this machine's names and addresses."""
    cert, key = directory / "web-cert.pem", directory / "web-key.pem"
    if cert.exists() and key.exists():
        return cert, key
    import datetime

    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID
    pk = ec.generate_private_key(ec.SECP256R1())
    host = socket.gethostname()
    names = [x509.DNSName("localhost")]
    if host and len(host) <= 253:
        names.insert(0, x509.DNSName(host))
    for a in local_addresses() + ["127.0.0.1"]:
        names.append(x509.IPAddress(ipaddress.ip_address(a)))
    # a certificate's common name is limited to 64 characters; long host names are cut
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, f"Ferry on {host}"[:64])])
    now = datetime.datetime.now(datetime.timezone.utc)
    certificate = (x509.CertificateBuilder().subject_name(subject).issuer_name(subject)
                   .public_key(pk.public_key()).serial_number(x509.random_serial_number())
                   .not_valid_before(now - datetime.timedelta(days=1))
                   .not_valid_after(now + datetime.timedelta(days=3650))
                   .add_extension(x509.SubjectAlternativeName(names), critical=False)
                   .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
                   .sign(pk, hashes.SHA256()))
    key.write_bytes(pk.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                     serialization.NoEncryption()))
    os.chmod(key, 0o600)
    cert.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
    return cert, key


# -------------------------------------------------------------- sessions --
class Sessions:
    def __init__(self, hours: float):
        self.ttl = max(0.25, float(hours or 12)) * 3600
        self.items: dict[str, dict] = {}
        self.lock = threading.Lock()

    def create(self, user: str) -> dict:
        s = {"token": secrets.token_urlsafe(32), "csrf": secrets.token_urlsafe(24), "user": user,
             "expires": time.time() + self.ttl}
        with self.lock:
            self.items[s["token"]] = s
        return s

    def get(self, token: str | None) -> dict | None:
        if not token:
            return None
        with self.lock:
            s = self.items.get(token)
            if not s:
                return None
            if s["expires"] < time.time():
                self.items.pop(token, None)
                return None
            s["expires"] = time.time() + self.ttl        # sliding expiry
            return s

    def drop(self, token: str | None):
        with self.lock:
            self.items.pop(token or "", None)

    def drop_all(self):
        with self.lock:
            self.items.clear()


class LoginLimiter:
    """Slow down password guessing: after 5 wrong tries an address waits 30 s, doubling to 15 min."""

    def __init__(self):
        self.state: dict[str, dict] = {}
        self.lock = threading.Lock()

    def wait_time(self, ip: str) -> float:
        with self.lock:
            s = self.state.get(ip)
            return max(0.0, s["until"] - time.time()) if s else 0.0

    def failed(self, ip: str):
        with self.lock:
            s = self.state.setdefault(ip, {"fails": 0, "until": 0.0})
            s["fails"] += 1
            if s["fails"] >= 5:
                s["until"] = time.time() + min(900, 30 * 2 ** (s["fails"] - 5))

    def ok(self, ip: str):
        with self.lock:
            self.state.pop(ip, None)


# ----------------------------------------------------------------- server --
class WebServer:
    def __init__(self, daemon, overrides: dict | None = None):
        from ferry.tgsetup import TelegramSetup
        self.daemon = daemon
        cfg = daemon.config
        o = overrides or {}
        self.host = o.get("host") or cfg.get("web.host", "0.0.0.0")
        self.port = int(o.get("port") or cfg.get("web.port", 8765))
        self.tls = bool(o.get("tls", cfg.get("web.tls")))
        self.sessions = Sessions(cfg.get("web.session_hours", 12))
        self.limiter = LoginLimiter()
        self.tgsetup = TelegramSetup(daemon)
        web = self

        class Handler(BaseHTTPRequestHandler):
            server_version = f"Ferry/{__version__}"
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            # ---------------------------------------------------- helpers --
            def _send(self, status, body, ctype="application/json", headers=None):
                data = body if isinstance(body, bytes) else json.dumps(body, default=str).encode()
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                for k, v in SECURITY_HEADERS.items():
                    self.send_header(k, v)
                if web.tls:
                    self.send_header("Strict-Transport-Security", "max-age=31536000")
                for k, v in (headers or {}).items():
                    self.send_header(k, v)
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(data)

            def _cookie(self):
                for part in (self.headers.get("Cookie") or "").split(";"):
                    k, _, v = part.strip().partition("=")
                    if k == COOKIE:
                        return v
                return None

            def _set_cookie(self, value, max_age):
                flags = "; HttpOnly; SameSite=Strict; Path=/" + ("; Secure" if web.tls else "")
                return {"Set-Cookie": f"{COOKIE}={value}; Max-Age={int(max_age)}{flags}"}

            def _body(self):
                n = int(self.headers.get("Content-Length") or 0)
                if n > 1_000_000:
                    raise ApiError(413, "request too large")
                if not n:
                    return {}
                try:
                    return json.loads(self.rfile.read(n))
                except ValueError:
                    raise ApiError(400, "invalid JSON") from None

            # ---------------------------------------------------- routing --
            def _handle(self, method):
                url = urlparse(self.path)
                path = url.path
                try:
                    if method in ("GET", "HEAD") and path in STATIC:
                        f, ctype = STATIC[path]
                        return self._send(200, f.read_bytes(), ctype)
                    if path.startswith("/auth/"):
                        return self._auth(method, path)
                    if not path.startswith("/api/"):
                        raise ApiError(404, "not found")
                    session = web.sessions.get(self._cookie())
                    if not session:
                        raise ApiError(401, "please log in")
                    if method in ("POST", "DELETE"):
                        if not hmac.compare_digest(self.headers.get("X-Ferry-CSRF", ""), session["csrf"]):
                            raise ApiError(403, "missing or wrong CSRF token (reload the page)")
                    result = web.route(method, path.rstrip("/"), parse_qs(url.query), self._body(), session)
                    if isinstance(result, tuple):
                        return self._send(200, result[0], result[1])
                    return self._send(200, result)
                except ApiError as e:
                    return self._send(e.status, {"error": str(e)})
                except KeyError as e:
                    return self._send(404, {"error": str(e).strip("'\"")})
                except (ValueError, RuntimeError, OSError) as e:
                    return self._send(400, {"error": str(e)})
                except Exception as e:  # pragma: no cover
                    web.daemon.log.exception("web error")
                    return self._send(500, {"error": f"{type(e).__name__}: {e}"})

            def _auth(self, method, path):
                cfg = web.daemon.config
                cfg.refresh()          # pick up "ferry web passwd" run while the service is running
                if path == "/auth/me" and method == "GET":
                    s = web.sessions.get(self._cookie())
                    if not s:
                        return self._send(200, {"logged_in": False, "password_set": bool(cfg.get("web.password_hash"))})
                    return self._send(200, {"logged_in": True, "user": s["user"], "csrf": s["csrf"],
                                            "version": __version__, "machine": cfg.get("machine_name")})
                if path == "/auth/login" and method == "POST":
                    ip = self.client_address[0]
                    wait = web.limiter.wait_time(ip)
                    if wait:
                        raise ApiError(429, f"Too many wrong passwords. Try again in {int(wait) + 1} s.")
                    body = self._body()
                    stored = cfg.get("web.password_hash") or ""
                    user_ok = hmac.compare_digest(str(body.get("username", "")), cfg.get("web.username", "admin"))
                    pw_ok = bool(stored) and check_password(str(body.get("password", "")), stored)
                    if not (user_ok and pw_ok):
                        web.limiter.failed(ip)
                        time.sleep(0.5)
                        raise ApiError(401, "Wrong user name or password.")
                    web.limiter.ok(ip)
                    s = web.sessions.create(cfg.get("web.username", "admin"))
                    return self._send(200, {"ok": True, "csrf": s["csrf"], "user": s["user"]},
                                      headers=self._set_cookie(s["token"], web.sessions.ttl))
                if path == "/auth/logout" and method == "POST":
                    web.sessions.drop(self._cookie())
                    return self._send(200, {"ok": True}, headers=self._set_cookie("", 0))
                raise ApiError(404, "not found")

            def do_GET(self):
                self._handle("GET")

            def do_HEAD(self):
                self._handle("HEAD")

            def do_POST(self):
                self._handle("POST")

            def do_DELETE(self):
                self._handle("DELETE")

        self.httpd = _FastBindServer((self.host, self.port), Handler)
        self.httpd.daemon_threads = True
        if self.tls:
            cert = o.get("cert") or cfg.get("web.cert")
            key = o.get("key") or cfg.get("web.key")
            if not cert:
                cert, key = ensure_self_signed(data_dir())
            ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            ctx.minimum_version = ssl.TLSVersion.TLSv1_2
            ctx.load_cert_chain(str(cert), str(key) if key else None)
            self.httpd.socket = ctx.wrap_socket(self.httpd.socket, server_side=True)

    def serve(self):
        t = threading.Thread(target=self.httpd.serve_forever, daemon=True, name="ferry-web")
        t.start()
        return t

    def stop(self):
        self.tgsetup.cancel() if self.tgsetup.api else None
        self.httpd.shutdown()
        self.httpd.server_close()

    def urls(self) -> list[str]:
        scheme = "https" if self.tls else "http"
        hosts = (local_addresses() + ["localhost"]) if self.host in ("0.0.0.0", "::", "") else [self.host]
        return [f"{scheme}://{h}:{self.port}/" for h in hosts]

    # ----------------------------------------------------------- routes --
    def route(self, method, path, query, body, session):
        d = self.daemon
        parts = [p for p in path.split("/") if p][1:]
        head = parts[0] if parts else ""
        if head == "shutdown":
            raise ApiError(403, "the service can't be stopped from the web page")
        if head == "config" and method == "POST":
            bad = [k for k in body if k.startswith(BLOCKED_CONFIG_PREFIXES)]
            if bad:
                raise ApiError(403, f"{', '.join(bad)} can only be changed on the server (ferry web …)")
        if head == "fs":
            return self.browse(query, body, method)
        if head == "telegram" and len(parts) > 2 and parts[1] == "setup" and method == "POST":
            action = parts[2]
            if action == "start":
                return self.tgsetup.start(body.get("token", ""))
            if action == "status":
                return self.tgsetup.status()
            if action == "finish":
                return self.tgsetup.finish(body.get("allowed") or [], body.get("machine_name"))
            if action == "cancel":
                return self.tgsetup.cancel()
            raise ApiError(404, "unknown setup step")
        if head == "web":
            if len(parts) > 1 and parts[1] == "password" and method == "POST":
                return self.change_password(body, session)
            if len(parts) > 1 and parts[1] == "info":
                from ferry import service
                return {"urls": self.urls(), "tls": self.tls, "data_dir": str(data_dir()),
                        "system_service": service.system_web_status(), "user": session["user"],
                        "version": __version__}
            raise ApiError(404, "not found")
        return d.api.route(method, path, query, body)

    def change_password(self, body, session):
        cfg = self.daemon.config
        if not check_password(str(body.get("current", "")), cfg.get("web.password_hash") or ""):
            raise ApiError(403, "The current password is wrong.")
        new = str(body.get("new", ""))
        problem = password_problem(new)
        if problem:
            raise ValueError(problem)
        cfg.set("web.password_hash", hash_password(new))
        token = None
        for t, s in list(self.sessions.items.items()):     # keep this session, log out the others
            if s is session:
                token = t
        self.sessions.drop_all()
        if token:
            with self.sessions.lock:
                self.sessions.items[token] = session
        return {"ok": True}

    def browse(self, query, body, method):
        """Folders on this server, for picking a source/destination in the browser."""
        if method == "POST":                     # create a folder
            path = Path(str(body.get("path", ""))).expanduser()
            if not path.is_absolute():
                raise ValueError("give a full path")
            path.mkdir(parents=True, exist_ok=True)
            return {"ok": True, "path": str(path)}
        raw = (query.get("path") or [""])[0]
        hidden = (query.get("hidden") or ["0"])[0] == "1"
        path = Path(raw).expanduser() if raw else Path.home()
        if not path.is_absolute():
            path = Path.home() / path
        path = path.resolve()
        if not path.is_dir():
            raise ValueError(f"not a folder: {path}")
        dirs = []
        try:
            with os.scandir(path) as it:
                for e in it:
                    try:
                        if e.is_dir() and (hidden or not e.name.startswith(".")):
                            dirs.append(e.name)
                    except OSError:
                        pass
        except PermissionError:
            raise ApiError(403, f"no permission to open {path}") from None
        roots = ["/", str(Path.home())]
        for extra in ("/mnt", "/media", "/srv", "/data"):
            if os.path.isdir(extra):
                roots.append(extra)
        return {"path": str(path), "parent": str(path.parent) if path.parent != path else None,
                "dirs": sorted(dirs, key=str.lower), "roots": list(dict.fromkeys(roots))}
