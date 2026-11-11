"use strict";

const { decryptSecret, encryptSecret } = require("./aiSettings");
const { estimateAccountCosts, normalizePricing } = require("./pricing");

const DEFAULT_MONTHS = 2;
const DEFAULT_REFRESH_HOURS = 12;
const FETCH_TIMEOUT_MS = 180 * 1000;
const PHONE_RE = /^1\d{10}$/;

class ElectricityError extends Error {
  constructor(message, statusCode = 400, code = "electricity_error") {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function normalizePhone(value, { required = false } = {}) {
  const phone = String(value || "").replace(/\s+/g, "");
  if (!phone && !required) return "";
  if (!PHONE_RE.test(phone)) {
    throw new ElectricityError("手机号应为 11 位数字", 400, "invalid_phone");
  }
  return phone;
}

function normalizeMonths(value, fallback = DEFAULT_MONTHS) {
  if (value === "" || value === null || value === undefined) return fallback;
  const months = Number(value);
  if (!Number.isInteger(months) || months < 1 || months > 3) {
    throw new ElectricityError("查询月份只能是 1、2 或 3", 400, "invalid_months");
  }
  return months;
}

function phoneHint(phone) {
  return phone ? `****${phone.slice(-4)}` : "";
}

function createElectricityService({
  db,
  secret,
  baseUrl,
  token = "",
  fetchImpl = globalThis.fetch,
  refreshHours = DEFAULT_REFRESH_HOURS,
  logger = console
}) {
  if (!secret) throw new ElectricityError("credentialEncryptionKey is required", 500, "missing_secret");
  if (!baseUrl) throw new ElectricityError("sgccFetcherUrl is required", 500, "missing_fetcher_url");
  if (typeof fetchImpl !== "function") throw new ElectricityError("fetch is unavailable", 500, "missing_fetch");

  const endpoint = String(baseUrl).replace(/\/+$/, "");
  let refreshingAll = false;

  function settingsRow(householdId) {
    return db.prepare("SELECT * FROM household_electricity_settings WHERE household_id = ?").get(householdId);
  }

  function snapshotRow(householdId) {
    return db.prepare("SELECT * FROM household_electricity_snapshots WHERE household_id = ?").get(householdId);
  }

  function pricingFromRow(row) {
    try {
      return normalizePricing(JSON.parse(row.pricing_json || "{}"));
    } catch {
      return normalizePricing({});
    }
  }

  function publicSettings(row) {
    return {
      phoneHint: row.phone_hint,
      months: row.months,
      enabled: Boolean(row.enabled),
      needsSms: Boolean(row.needs_sms),
      pricing: pricingFromRow(row),
      updatedAt: row.updated_at
    };
  }

  function stateFor(householdId) {
    const settings = settingsRow(householdId);
    if (!settings) {
      return {
        configured: false,
        settings: null,
        status: "unconfigured",
        data: null,
        fetchedAt: null,
        error: ""
      };
    }
    const snapshot = snapshotRow(householdId);
    let data = null;
    if (snapshot?.payload_json) {
      try {
        data = JSON.parse(snapshot.payload_json);
      } catch {
        data = null;
      }
    }
    const status = snapshot?.status || (settings.needs_sms ? "sms_required" : "idle");
    return {
      configured: true,
      settings: publicSettings(settings),
      status,
      data,
      fetchedAt: snapshot?.fetched_at || data?.fetchedAt || null,
      error: snapshot?.error || ""
    };
  }

  function saveSnapshot(householdId, payload, status, error) {
    const now = new Date().toISOString();
    const fetchedAt = payload?.fetchedAt || now;
    db.prepare(`
      INSERT INTO household_electricity_snapshots
        (household_id, payload_json, fetched_at, status, error, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(household_id) DO UPDATE SET
        payload_json = excluded.payload_json,
        fetched_at = excluded.fetched_at,
        status = excluded.status,
        error = excluded.error,
        updated_at = excluded.updated_at
    `).run(householdId, JSON.stringify(payload || {}), fetchedAt, status, String(error || ""), now);
  }

  function saveSnapshotStatus(householdId, status, error, needsSms) {
    const now = new Date().toISOString();
    const existing = snapshotRow(householdId);
    if (existing) {
      db.prepare(`
        UPDATE household_electricity_snapshots
        SET status = ?, error = ?, updated_at = ?
        WHERE household_id = ?
      `).run(status, String(error || ""), now, householdId);
    } else {
      db.prepare(`
        INSERT INTO household_electricity_snapshots
          (household_id, payload_json, fetched_at, status, error, updated_at)
        VALUES (?, '{}', '', ?, ?, ?)
      `).run(householdId, status, String(error || ""), now);
    }
    if (typeof needsSms === "boolean") {
      db.prepare("UPDATE household_electricity_settings SET needs_sms = ?, updated_at = ? WHERE household_id = ?")
        .run(needsSms ? 1 : 0, now, householdId);
    }
  }

  async function request(path, body) {
    let response;
    try {
      response = await fetchImpl(`${endpoint}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      });
    } catch (error) {
      throw new ElectricityError(
        "无法连接用电取数服务，请确认 sgcc-fetcher 已启动",
        502,
        "fetcher_unavailable"
      );
    }
    let payload = {};
    try {
      payload = response.status === 204 ? {} : await response.json();
    } catch {
      payload = {};
    }
    return { status: response.status, ok: response.ok, payload: payload && typeof payload === "object" ? payload : {} };
  }

  function decryptCredentials(row) {
    try {
      return {
        phone: decryptSecret(row.phone_encrypted, secret),
        password: decryptSecret(row.password_encrypted, secret)
      };
    } catch {
      throw new ElectricityError(
        "无法解密用电账号，请在用户页面重新保存配置",
        409,
        "electricity_credentials_unreadable"
      );
    }
  }

  async function saveSettings(householdId, userId, input = {}) {
    const existing = settingsRow(householdId);
    const phoneInput = normalizePhone(input.phone);
    const passwordInput = String(input.password || "");
    if (!existing && !phoneInput) {
      throw new ElectricityError("请输入网上国网登录手机号", 400, "invalid_phone");
    }
    if (!existing && !passwordInput) {
      throw new ElectricityError("请输入网上国网登录密码", 400, "invalid_password");
    }
    if (passwordInput.length > 128) {
      throw new ElectricityError("密码过长", 400, "invalid_password");
    }
    const months = normalizeMonths(input.months, existing?.months ?? DEFAULT_MONTHS);
    let pricingInput = input.pricing;
    if (!pricingInput && existing?.pricing_json) {
      try {
        pricingInput = JSON.parse(existing.pricing_json);
      } catch {
        pricingInput = {};
      }
    }
    const pricing = normalizePricing(pricingInput || {});
    let phoneEncrypted = existing?.phone_encrypted;
    let hint = existing?.phone_hint || "";
    let phoneChanged = false;
    if (phoneInput) {
      phoneChanged = true;
      if (existing) {
        try {
          if (decryptSecret(existing.phone_encrypted, secret) === phoneInput) phoneChanged = false;
        } catch {
          phoneChanged = true;
        }
      }
      phoneEncrypted = encryptSecret(phoneInput, secret);
      hint = phoneHint(phoneInput);
    }
    const passwordEncrypted = passwordInput
      ? encryptSecret(passwordInput, secret)
      : existing.password_encrypted;
    const now = new Date().toISOString();
    if (existing) {
      db.prepare(`
        UPDATE household_electricity_settings
        SET updated_by_user_id = ?, phone_encrypted = ?, phone_hint = ?, password_encrypted = ?,
          months = ?, pricing_json = ?, enabled = 1, needs_sms = 0, updated_at = ?
        WHERE household_id = ?
      `).run(userId, phoneEncrypted, hint, passwordEncrypted, months, JSON.stringify(pricing), now, householdId);
    } else {
      db.prepare(`
        INSERT INTO household_electricity_settings
          (household_id, updated_by_user_id, phone_encrypted, phone_hint,
           password_encrypted, months, pricing_json, enabled, needs_sms, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)
      `).run(householdId, userId, phoneEncrypted, hint, passwordEncrypted, months, JSON.stringify(pricing), now, now);
    }
    if (phoneChanged) {
      db.prepare("DELETE FROM household_electricity_snapshots WHERE household_id = ?").run(householdId);
    }
    return stateFor(householdId);
  }

  async function refresh(householdId) {
    const row = settingsRow(householdId);
    if (!row) throw new ElectricityError("尚未配置用电账号", 409, "electricity_not_configured");
    let credentials;
    try {
      credentials = decryptCredentials(row);
    } catch (error) {
      saveSnapshotStatus(householdId, "error", error.message, false);
      return stateFor(householdId);
    }
    const months = normalizeMonths(row.months, DEFAULT_MONTHS);
    let result;
    try {
      result = await request("/fetch", { phone: credentials.phone, password: credentials.password, months });
    } catch (error) {
      saveSnapshotStatus(householdId, "error", error.message, false);
      return stateFor(householdId);
    }
    const payload = result.payload || {};
    if (result.status === 200 && payload.status === "ok") {
      const accounts = Array.isArray(payload.accounts) ? payload.accounts : [];
      const pricing = pricingFromRow(row);
      estimateAccountCosts(accounts, pricing);
      saveSnapshot(householdId, {
        fetchedAt: payload.fetchedAt || new Date().toISOString(),
        months,
        pricing,
        accounts
      }, "ok", "");
      db.prepare("UPDATE household_electricity_settings SET needs_sms = 0, updated_at = ? WHERE household_id = ?")
        .run(new Date().toISOString(), householdId);
      return stateFor(householdId);
    }
    if (payload.status === "sms_required") {
      saveSnapshotStatus(householdId, "sms_required", payload.message || "国家电网要求短信验证", true);
      return { ...stateFor(householdId), loginId: payload.loginId || "" };
    }
    if (payload.status === "challenge") {
      saveSnapshotStatus(householdId, "challenge", payload.error || "国家电网要求安全校验", false);
      return stateFor(householdId);
    }
    const message = payload.error || `用电取数服务返回 ${result.status}`;
    if (result.status === 401 || result.status === 403) {
      saveSnapshotStatus(householdId, "auth_error", message, false);
    } else {
      saveSnapshotStatus(householdId, "error", message, false);
    }
    return stateFor(householdId);
  }

  async function verify(householdId, userId, input = {}) {
    const row = settingsRow(householdId);
    if (!row) throw new ElectricityError("尚未配置用电账号", 409, "electricity_not_configured");
    const loginId = String(input.loginId || "").trim();
    const code = String(input.code || "").trim();
    if (!loginId) throw new ElectricityError("验证会话已过期，请重新保存配置", 410, "pending_expired");
    if (!/^\d{6}$/.test(code)) throw new ElectricityError("请输入 6 位短信验证码", 400, "invalid_code");
    let result;
    try {
      result = await request("/verify", { loginId, code });
    } catch (error) {
      throw error;
    }
    const payload = result.payload || {};
    if (result.status === 200 && payload.status === "ok") {
      db.prepare("UPDATE household_electricity_settings SET needs_sms = 0, updated_at = ? WHERE household_id = ?")
        .run(new Date().toISOString(), householdId);
      return refresh(householdId);
    }
    const statusCode = result.status === 410 ? 410 : result.status >= 500 ? 502 : 400;
    throw new ElectricityError(
      payload.error || "短信验证失败",
      statusCode,
      payload.code || "verify_failed"
    );
  }

  async function clearSettings(householdId) {
    const row = settingsRow(householdId);
    db.prepare("DELETE FROM household_electricity_snapshots WHERE household_id = ?").run(householdId);
    db.prepare("DELETE FROM household_electricity_settings WHERE household_id = ?").run(householdId);
    if (row) {
      try {
        const { phone } = decryptCredentials(row);
        await request("/logout", { phone });
      } catch {
        // Best effort: local data is already gone.
      }
    }
    return { ok: true };
  }

  async function refreshAll() {
    if (refreshingAll) return;
    refreshingAll = true;
    try {
      const rows = db.prepare(`
        SELECT household_id FROM household_electricity_settings
        WHERE enabled = 1 AND needs_sms = 0
        ORDER BY household_id
      `).all();
      for (const row of rows) {
        try {
          await refresh(row.household_id);
        } catch (error) {
          logger.error?.(`electricity refresh failed for household ${row.household_id}: ${error.message}`);
        }
      }
    } finally {
      refreshingAll = false;
    }
  }

  function startScheduler() {
    const hours = Math.max(6, Math.min(24, Number(refreshHours) || DEFAULT_REFRESH_HOURS));
    const timer = setInterval(() => {
      refreshAll().catch((error) => logger.error?.(`electricity scheduler failed: ${error.message}`));
    }, hours * 60 * 60 * 1000);
    timer.unref?.();
    const initial = setTimeout(() => {
      refreshAll().catch((error) => logger.error?.(`electricity initial refresh failed: ${error.message}`));
    }, 60 * 1000);
    initial.unref?.();
    return () => {
      clearInterval(timer);
      clearTimeout(initial);
    };
  }

  return {
    clearSettings,
    publicSettings,
    refresh,
    refreshAll,
    saveSettings,
    startScheduler,
    stateFor,
    verify
  };
}

module.exports = {
  DEFAULT_MONTHS,
  DEFAULT_REFRESH_HOURS,
  ElectricityError,
  createElectricityService,
  normalizeMonths,
  normalizePhone,
  phoneHint
};
