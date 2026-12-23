"""Guided Telegram bot setup run inside the background service (used by the web interface).

Flow: start(token) checks the token and pauses the service's own bot, then listens for
/start messages; status() lists who wrote; finish(allowed) saves the token and the chosen
people/groups, turns the bot on and sends a test message; cancel() puts everything back.
"""
from __future__ import annotations

import threading

from ferry.telegram import TelegramApi


class TelegramSetup:
    def __init__(self, daemon):
        self.daemon = daemon
        self.lock = threading.Lock()
        self.api = None
        self.bot = None
        self.found: dict[int, dict] = {}
        self.offset = None
        self.error = None
        self.stop = threading.Event()
        self.thread = None
        self.was_enabled = None
        self.token = None

    # ---------------------------------------------------------------- API --
    def start(self, token: str) -> dict:
        token = (token or "").strip()
        if ":" not in token:
            raise ValueError("That doesn't look like a bot token (it has the form 123456789:AA…).")
        self._stop_polling()
        api = TelegramApi(token)
        try:
            me = api.call("getMe")
        except Exception as e:
            if getattr(e, "code", None) == 401:
                raise ValueError("Telegram rejected this token. Copy it again from @BotFather.") from None
            raise ValueError(f"Could not reach Telegram: {e}") from None
        cfg = self.daemon.config
        with self.lock:
            if self.was_enabled is None:
                self.was_enabled = bool(cfg.get("telegram.enabled"))
            self.api, self.token, self.bot = api, token, me.get("username")
            self.found, self.offset, self.error = {}, None, None
        if self.was_enabled:                      # the running bot would steal the /start messages
            cfg.set("telegram.enabled", False)
            self.daemon.reload_telegram()
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self._poll, args=(api, self.stop), daemon=True, name="tg-setup")
        self.thread.start()
        return self.status()

    def status(self) -> dict:
        with self.lock:
            return {"active": self.api is not None, "bot": self.bot, "error": self.error,
                    "found": [dict(v, id=k) for k, v in self.found.items()]}

    def finish(self, allowed: list, machine_name: str | None = None) -> dict:
        if self.api is None:
            raise ValueError("Start the setup with a bot token first.")
        self._stop_polling()
        try:
            if self.offset is not None:           # mark the /start messages as handled
                self.api.call("getUpdates", offset=self.offset, timeout=0)
        except Exception:
            pass
        cfg = self.daemon.config
        allowed = [int(x) for x in allowed or []]
        cfg.set("telegram.token", self.token)
        cfg.set("telegram.allowed_ids", sorted(set(cfg.get("telegram.allowed_ids") or []) | set(allowed)))
        groups = [c for c in allowed if c < 0]
        if groups:
            cfg.set("telegram.notify_chat_ids", sorted(set(cfg.get("telegram.notify_chat_ids") or []) | set(groups)))
        if machine_name:
            cfg.set("machine_name", machine_name)
        cfg.set("telegram.enabled", True)
        with self.lock:
            self.api, self.was_enabled = None, None
        self.daemon.reload_telegram()
        return self.daemon.telegram_test()

    def cancel(self) -> dict:
        self._stop_polling()
        with self.lock:
            restore, self.api, self.was_enabled = self.was_enabled, None, None
        if restore:
            self.daemon.config.set("telegram.enabled", True)
            self.daemon.reload_telegram()
        return {"ok": True}

    # ----------------------------------------------------------- internal --
    def _stop_polling(self):
        self.stop.set()
        if self.thread:
            self.thread.join(6)
            self.thread = None

    def _poll(self, api, stop):
        try:
            api.call("deleteWebhook")
        except Exception:
            pass
        while not stop.is_set():
            try:
                updates = api.call("getUpdates", _timeout=15, timeout=3, offset=self.offset)
                with self.lock:
                    self.error = None
            except Exception as e:
                with self.lock:
                    self.error = ("Another program is using this bot (each machine needs its own bot)"
                                  if getattr(e, "code", None) == 409 else f"Telegram not reachable: {e}")
                stop.wait(3)
                continue
            for u in updates:
                self.offset = u["update_id"] + 1
                m = u.get("message") or u.get("my_chat_member")
                if not m:
                    continue
                chat = m.get("chat") or {}
                cid = chat.get("id")
                if cid is None:
                    continue
                if chat.get("type") == "private":
                    who = m.get("from") or {}
                    name = " ".join(filter(None, [who.get("first_name"), who.get("last_name")]))
                    entry = {"type": "person", "name": name, "username": who.get("username")}
                else:
                    entry = {"type": "group", "name": chat.get("title", ""), "username": None}
                with self.lock:
                    self.found.setdefault(cid, entry)
