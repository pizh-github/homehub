"""Standalone sidecar that reads 网上国网 App data for HomeHub.

The protocol implementation is vendored from stevenjoezhang/hass-state-grid
(MIT). This process owns no credentials: HomeHub calls it over the internal
Docker network, passing the account phone/password for each fetch. Only the
synthetic device identity and login token are cached on disk.
"""

from __future__ import annotations

import asyncio
import hmac
import os
import re
import secrets
import time
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import aiohttp
from aiohttp import web

from protocol.api import (
    StateGridApiError,
    StateGridAppApi,
    StateGridAuthenticationError,
    StateGridDeviceVerificationRequired,
    StateGridInteractiveChallengeRequired,
    StateGridNetworkError,
)
from protocol.models import AccountUsage, DailyReading, LoginSession, MonthlyBill
from protocol.synthetic_device import build_device_profile, create_device_state
from state_store import StateStore

CHINA_TZ = ZoneInfo("Asia/Shanghai")
VERSION = "1.0.0"
PENDING_TTL_SECONDS = 10 * 60
MONTHS_MIN = 1
MONTHS_MAX = 3
SERVICE_KEY = web.AppKey("service", object)
TOKEN_KEY = web.AppKey("token", str)


@dataclass
class PendingLogin:
    phone: str
    api: StateGridAppApi
    code_key: str
    created_at: float


def _round(value: Any, digits: int = 3) -> float | None:
    if value is None:
        return None
    try:
        return round(float(value), digits)
    except (TypeError, ValueError):
        return None


def _daily_payload(reading: DailyReading) -> dict[str, Any]:
    return {
        "day": reading.day.isoformat(),
        "usage": _round(reading.usage),
        "charge": _round(reading.charge),
        "valley": _round(reading.valley),
        "flat": _round(reading.flat),
        "peak": _round(reading.peak),
        "tip": _round(reading.tip),
    }


def _looks_technical(value: str) -> bool:
    text = str(value or "").strip()
    if not text:
        return True
    if ":" in text or len(text) > 24:
        return True
    return bool(re.fullmatch(r"[0-9a-fA-F._:-]{16,}", text))


def _display_name(account: Any) -> str:
    name = str(getattr(account, "name", "") or "").strip()
    if not _looks_technical(name):
        return name
    suffix = str(getattr(account, "cons_no_src", "") or "")[-4:]
    return f"用电户号 ****{suffix}" if suffix else "用电户号"


def _display_address(account: Any) -> str:
    address = str(getattr(account, "address", "") or "").strip()
    return "" if _looks_technical(address) else address


def _bill_payload(bill: MonthlyBill) -> dict[str, Any]:
    return {
        "month": bill.month.strftime("%Y-%m"),
        "usage": _round(bill.usage),
        "charge": _round(bill.charge),
        "startDate": bill.start_date.isoformat() if bill.start_date else None,
        "endDate": bill.end_date.isoformat() if bill.end_date else None,
    }


def _account_payload(usage: AccountUsage) -> dict[str, Any]:
    account = usage.account
    latest = usage.latest
    latest_bill = usage.latest_bill
    balance = usage.billing_account
    meter = usage.latest_month_meter
    current_month = (
        usage.current_month_total
        if usage.current_month_total is not None
        else usage.month_sum("usage")
    )
    return {
        "id": account.account_id,
        "name": _display_name(account),
        "numberSuffix": account.cons_no_src[-4:],
        "numberMasked": account.masked_number,
        "address": _display_address(account),
        "latest": _daily_payload(latest) if latest else None,
        "latestDate": latest.day.isoformat() if latest else None,
        "latestUsage": _round(latest.usage) if latest else None,
        "currentMonthUsage": _round(current_month),
        "currentMonthValley": _round(usage.month_sum("valley")),
        "currentMonthFlat": _round(usage.month_sum("flat")),
        "currentMonthPeak": _round(usage.month_sum("peak")),
        "currentMonthTip": _round(usage.month_sum("tip")),
        "currentYearUsage": _round(usage.current_year_usage),
        "currentYearCharge": _round(usage.current_year_charge),
        "latestMonth": _bill_payload(latest_bill) if latest_bill else None,
        "monthlyBills": [_bill_payload(bill) for bill in usage.monthly_bills],
        "balance": _round(balance.balance) if balance else None,
        "amountDue": _round(balance.amount_due) if balance else None,
        "accountType": (
            None
            if balance is None
            else "prepaid"
            if balance.cons_type == "1"
            else "postpaid"
        ),
        "historyOwe": _round(balance.history_owe) if balance else None,
        "penalty": _round(balance.penalty) if balance else None,
        "balanceDate": balance.date if balance else "",
        "meterReading": (
            None
            if meter is None
            else {
                "day": meter.day.isoformat(),
                "reading": _round(meter.reading),
                "transformerRatio": _round(meter.transformer_ratio),
            }
        ),
        "daily": [_daily_payload(reading) for reading in usage.readings],
    }


def _account_summary(account: Any) -> dict[str, Any]:
    return {
        "id": account.account_id,
        "name": _display_name(account),
        "numberSuffix": account.cons_no_src[-4:],
        "numberMasked": account.masked_number,
        "address": _display_address(account),
    }


def _credentials(payload: Any, *, require_password: bool = True) -> tuple[str, str, int]:
    if not isinstance(payload, dict):
        raise web.HTTPBadRequest(text="invalid JSON body")
    phone = str(payload.get("phone") or "").strip()
    password = str(payload.get("password") or "")
    try:
        months = int(payload.get("months") or 2)
    except (TypeError, ValueError):
        months = 2
    if len(phone) != 11 or not phone.isdigit() or not phone.startswith("1"):
        raise web.HTTPBadRequest(text="phone must be an 11-digit mobile number")
    if require_password and not password:
        raise web.HTTPBadRequest(text="password is required")
    if len(password) > 128:
        raise web.HTTPBadRequest(text="password is too long")
    if months < MONTHS_MIN or months > MONTHS_MAX:
        raise web.HTTPBadRequest(text="months must be between 1 and 3")
    return phone, password, months


def _error_response(
    error: Exception,
    *,
    status: int,
    fallback: str,
    extra: dict[str, Any] | None = None,
) -> web.Response:
    body: dict[str, Any] = {"error": fallback, "code": "", "source": ""}
    if isinstance(error, StateGridApiError):
        body.update(
            {
                "error": error.message or fallback,
                "code": error.code,
                "source": error.source,
            }
        )
    elif isinstance(error, StateGridNetworkError):
        body.update({"error": str(error) or fallback, "code": "network", "source": "transport"})
    else:
        body.update({"error": str(error) or fallback, "code": type(error).__name__})
    if extra:
        body.update(extra)
    return web.json_response(body, status=status)


def serialized(handler):
    """Run one account operation at a time.

    A fresh App login invalidates the previous token, so overlapping fetches
    would otherwise log each other out.
    """

    async def wrapped(self: "FetcherService", request: web.Request) -> web.Response:
        async with self.operation_lock:
            return await handler(self, request)

    return wrapped


class FetcherService:
    def __init__(self, store: StateStore) -> None:
        self.store = store
        self.http: aiohttp.ClientSession | None = None
        self.pending: dict[str, PendingLogin] = {}
        self.operation_lock = asyncio.Lock()

    def _prune_pending(self) -> None:
        now = time.time()
        for login_id, pending in list(self.pending.items()):
            if now - pending.created_at > PENDING_TTL_SECONDS:
                self.pending.pop(login_id, None)

    async def _make_api(
        self, phone: str, password: str, *, use_saved_session: bool = True
    ) -> tuple[StateGridAppApi, dict[str, Any]]:
        if self.http is None:
            raise RuntimeError("HTTP session is not ready")
        state = self.store.load(phone)
        holder: dict[str, Any] = {"state": state}
        if not isinstance(state.get("device"), dict):
            state["device"] = create_device_state()

        async def profile_provider():
            address = holder["state"].get("address")
            address = address if isinstance(address, dict) else {}
            profile, updated = await asyncio.to_thread(
                build_device_profile,
                holder["state"]["device"],
                province=str(address.get("province") or ""),
                city=str(address.get("city") or ""),
                region=str(address.get("region") or ""),
            )
            holder["state"]["device"] = updated
            self.store.save(phone, holder["state"])
            return profile

        profile = await profile_provider()
        login_session = (
            LoginSession.from_dict(state.get("login_session"))
            if use_saved_session
            else None
        )
        api = StateGridAppApi(
            self.http,
            username=phone,
            password=password,
            profile=profile,
            login_session=login_session,
            profile_provider=profile_provider,
        )
        return api, holder

    def _remember(
        self, phone: str, api: StateGridAppApi, holder: dict[str, Any]
    ) -> None:
        state = holder["state"]
        if api.login_session:
            state["login_session"] = api.login_session.as_dict()
            info = api.login_session.user_info or {}
            address = {
                "province": str(info.get("addressProvince") or ""),
                "city": str(info.get("addressCity") or ""),
                "region": str(info.get("addressRegion") or ""),
            }
            if any(address.values()):
                state["address"] = address
        else:
            state.pop("login_session", None)
        self.store.save(phone, state)

    def _sms_required(self, phone: str, api: StateGridAppApi, code_key: str) -> web.Response:
        login_id = secrets.token_urlsafe(18)
        self.pending[login_id] = PendingLogin(
            phone=phone, api=api, code_key=code_key, created_at=time.time()
        )
        return web.json_response(
            {
                "status": "sms_required",
                "loginId": login_id,
                "phoneSuffix": phone[-4:],
                "message": "国家电网要求新设备短信验证",
            },
            status=409,
        )

    async def health(self, _request: web.Request) -> web.Response:
        return web.json_response({"ok": True, "version": VERSION})

    @serialized
    async def login(self, request: web.Request) -> web.Response:
        self._prune_pending()
        try:
            phone, password, _months = _credentials(await request.json())
        except (web.HTTPException, ValueError) as error:
            return web.json_response(
                {"error": getattr(error, "text", str(error))},
                status=getattr(error, "status", 400),
            )
        try:
            api, holder = await self._make_api(phone, password, use_saved_session=False)
            try:
                await api.async_login()
            except StateGridDeviceVerificationRequired:
                try:
                    code_key = await api.async_send_device_verification_sms()
                except StateGridNetworkError as error:
                    self._remember(phone, api, holder)
                    return _error_response(error, status=502, fallback="无法发送验证码短信")
                except StateGridApiError as error:
                    self._remember(phone, api, holder)
                    return _error_response(error, status=422, fallback="无法发送验证码短信")
                self._remember(phone, api, holder)
                return self._sms_required(phone, api, code_key)
            except StateGridInteractiveChallengeRequired as error:
                self._remember(phone, api, holder)
                return _error_response(
                    error,
                    status=409,
                    fallback="国家电网要求安全校验，请先在官方 App 完成登录验证",
                    extra={"status": "challenge"},
                )
            except StateGridAuthenticationError as error:
                self._remember(phone, api, holder)
                return _error_response(error, status=401, fallback="账号或密码错误")
            self._remember(phone, api, holder)
            return web.json_response(
                {
                    "status": "ok",
                    "accounts": [_account_summary(account) for account in api.accounts],
                }
            )
        except StateGridNetworkError as error:
            return _error_response(error, status=502, fallback="无法连接国家电网接口")
        except StateGridApiError as error:
            return _error_response(error, status=422, fallback="登录失败")
        except Exception as error:  # noqa: BLE001 - keep the sidecar alive
            return _error_response(error, status=500, fallback="登录时发生未知错误")

    @serialized
    async def verify(self, request: web.Request) -> web.Response:
        self._prune_pending()
        try:
            payload = await request.json()
        except ValueError:
            return web.json_response({"error": "invalid JSON body"}, status=400)
        if not isinstance(payload, dict):
            return web.json_response({"error": "invalid JSON body"}, status=400)
        login_id = str(payload.get("loginId") or "").strip()
        code = str(payload.get("code") or "").strip()
        pending = self.pending.get(login_id)
        if pending is None:
            return web.json_response(
                {"error": "验证会话已过期，请重新保存配置", "code": "pending_expired"},
                status=410,
            )
        if len(code) != 6 or not code.isdigit():
            return web.json_response(
                {"error": "请输入 6 位短信验证码", "code": "invalid_code"}, status=400
            )
        try:
            await pending.api.async_login(
                verification_code=code, code_key=pending.code_key
            )
        except StateGridInteractiveChallengeRequired as error:
            return _error_response(
                error,
                status=409,
                fallback="国家电网要求安全校验，请先在官方 App 完成登录验证",
                extra={"status": "challenge"},
            )
        except StateGridAuthenticationError as error:
            return _error_response(error, status=400, fallback="验证码错误或已过期")
        except StateGridNetworkError as error:
            return _error_response(error, status=502, fallback="无法连接国家电网接口")
        except StateGridApiError as error:
            return _error_response(error, status=422, fallback="短信验证失败")
        except ValueError as error:
            return web.json_response(
                {"error": str(error), "code": "invalid_code"}, status=400
            )
        self.pending.pop(login_id, None)
        state = self.store.load(pending.phone)
        holder = {"state": state}
        self._remember(pending.phone, pending.api, holder)
        return web.json_response(
            {
                "status": "ok",
                "accounts": [
                    _account_summary(account) for account in pending.api.accounts
                ],
            }
        )

    @serialized
    async def fetch(self, request: web.Request) -> web.Response:
        self._prune_pending()
        try:
            phone, password, months = _credentials(await request.json())
        except (web.HTTPException, ValueError) as error:
            return web.json_response(
                {"error": getattr(error, "text", str(error))},
                status=getattr(error, "status", 400),
            )
        try:
            api, holder = await self._make_api(phone, password)
            try:
                result = await api.async_query_history(months=months)
            except StateGridDeviceVerificationRequired:
                try:
                    code_key = await api.async_send_device_verification_sms()
                except StateGridNetworkError as error:
                    self._remember(phone, api, holder)
                    return _error_response(error, status=502, fallback="无法发送验证码短信")
                except StateGridApiError as error:
                    self._remember(phone, api, holder)
                    return _error_response(error, status=422, fallback="无法发送验证码短信")
                self._remember(phone, api, holder)
                return self._sms_required(phone, api, code_key)
            except StateGridInteractiveChallengeRequired as error:
                self._remember(phone, api, holder)
                return _error_response(
                    error,
                    status=409,
                    fallback="国家电网要求安全校验，请先在官方 App 完成登录验证",
                    extra={"status": "challenge"},
                )
            except StateGridAuthenticationError as error:
                self._remember(phone, api, holder)
                return _error_response(error, status=401, fallback="账号或密码错误")
            except StateGridNetworkError as error:
                self._remember(phone, api, holder)
                return _error_response(error, status=502, fallback="无法连接国家电网接口")
            except StateGridApiError as error:
                self._remember(phone, api, holder)
                return _error_response(error, status=422, fallback="查询用电数据失败")
            self._remember(phone, api, holder)
            return web.json_response(
                {
                    "status": "ok",
                    "fetchedAt": datetime.now(CHINA_TZ).isoformat(timespec="seconds"),
                    "months": months,
                    "accounts": [
                        _account_payload(usage)
                        for _account_id, usage in result.items()
                    ],
                }
            )
        except Exception as error:  # noqa: BLE001 - keep the sidecar alive
            return _error_response(error, status=500, fallback="查询用电数据时发生未知错误")

    @serialized
    async def logout(self, request: web.Request) -> web.Response:
        try:
            payload = await request.json()
        except ValueError:
            payload = {}
        phone = str((payload or {}).get("phone") or "").strip()
        if phone:
            self.store.clear_session(phone)
        return web.json_response({"ok": True})


@web.middleware
async def bearer_auth(request: web.Request, handler):
    if request.path == "/health":
        return await handler(request)
    expected = request.app[TOKEN_KEY]
    if expected:
        header = str(request.headers.get("Authorization") or "")
        if not hmac.compare_digest(header, f"Bearer {expected}"):
            return web.json_response({"error": "unauthorized"}, status=401)
    return await handler(request)


async def _http_session(app: web.Application):
    insecure = os.environ.get("SGCC_TLS_INSECURE", "1") not in {"0", "false", "False"}
    connector = aiohttp.TCPConnector(ssl=False if insecure else None)
    app[SERVICE_KEY].http = aiohttp.ClientSession(
        connector=connector, timeout=aiohttp.ClientTimeout(total=60)
    )
    try:
        yield
    finally:
        await app[SERVICE_KEY].http.close()


def create_app() -> web.Application:
    state_dir = os.environ.get(
        "SGCC_STATE_DIR", str(Path(__file__).resolve().parent / "data")
    )
    service = FetcherService(StateStore(state_dir))
    app = web.Application(middlewares=[bearer_auth], client_max_size=64 * 1024)
    app[TOKEN_KEY] = os.environ.get("SGCC_FETCHER_TOKEN", "")
    app[SERVICE_KEY] = service
    app.router.add_get("/health", service.health)
    app.router.add_post("/login", service.login)
    app.router.add_post("/verify", service.verify)
    app.router.add_post("/fetch", service.fetch)
    app.router.add_post("/logout", service.logout)
    app.cleanup_ctx.append(_http_session)
    return app


def main() -> None:
    host = os.environ.get("SGCC_FETCHER_HOST", "0.0.0.0")
    port = int(os.environ.get("SGCC_FETCHER_PORT", "8789"))
    web.run_app(create_app(), host=host, port=port)


if __name__ == "__main__":
    main()
