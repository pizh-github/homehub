"""Tiny JSON state store for the SGCC fetcher sidecar.

Each 网上国网 account gets one state file keyed by a hash of its phone number.
The file holds the synthetic device identity, the cached login session and the
province/city codes used by the App request headers. Credentials are never
written here; HomeHub remains the only place that stores them (encrypted).
"""

from __future__ import annotations

import hashlib
import json
import os
import tempfile
from pathlib import Path
from typing import Any


class StateStore:
    def __init__(self, directory: str) -> None:
        self.directory = Path(directory)
        self.directory.mkdir(parents=True, exist_ok=True)

    @staticmethod
    def key_for(phone: str) -> str:
        return hashlib.sha256(str(phone).encode("utf-8")).hexdigest()

    def _path(self, phone: str) -> Path:
        return self.directory / f"{self.key_for(phone)}.json"

    def load(self, phone: str) -> dict[str, Any]:
        path = self._path(phone)
        if not path.exists():
            return {}
        try:
            value = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return value if isinstance(value, dict) else {}

    def save(self, phone: str, state: dict[str, Any]) -> None:
        path = self._path(phone)
        payload = json.dumps(state, ensure_ascii=False, separators=(",", ":"))
        handle_fd, temporary = tempfile.mkstemp(
            dir=str(self.directory), prefix=".state-", suffix=".tmp"
        )
        try:
            with os.fdopen(handle_fd, "w", encoding="utf-8") as handle:
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            try:
                os.chmod(temporary, 0o600)
            except OSError:
                pass
            os.replace(temporary, path)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)

    def clear_session(self, phone: str) -> None:
        state = self.load(phone)
        state.pop("login_session", None)
        self.save(phone, state)

    def clear_address(self, phone: str) -> None:
        state = self.load(phone)
        state.pop("address", None)
        self.save(phone, state)

    def delete(self, phone: str) -> None:
        try:
            self._path(phone).unlink()
        except FileNotFoundError:
            pass
