"use strict";

const { encryptSecret, decryptSecret } = require("./aiSettings");

const PUSH_URL_PLACEHOLDER = "{token}";
const PUSH_MESSAGE_TYPES = new Set(["text", "markdown", "html"]);
const MAX_PUSH_URL_LENGTH = 300;
const MAX_PUSH_TOKEN_LENGTH = 300;
const MAX_PUSH_TITLE_LENGTH = 120;
const MAX_PUSH_CONTENT_LENGTH = 2000;
const PUSH_REQUEST_TIMEOUT_MS = 10000;
const RESPONSE_PREVIEW_MAX_CHARS = 300;

const TEST_PUSH_TITLE = "小P家事板 · 推送测试";
const TEST_PUSH_CONTENT = "这是一条来自小P家事板的测试消息，收到说明 MagicPush 推送通道已打通 🎉";

class PushChannelError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "PushChannelError";
    this.statusCode = statusCode;
  }
}

function normalizePushUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) throw new PushChannelError("推送地址必填");
  if (raw.length > MAX_PUSH_URL_LENGTH) throw new PushChannelError(`推送地址最长 ${MAX_PUSH_URL_LENGTH} 字符`);
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new PushChannelError("推送地址必须是有效的 URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new PushChannelError("推送地址必须以 http:// 或 https:// 开头");
  }
  if (url.username || url.password) throw new PushChannelError("推送地址不能包含账号密码");
  // WHATWG URL 会把 { } 编码为 %7B %7D，占位符必须检查原始字符串
  if (!raw.includes(PUSH_URL_PLACEHOLDER)) {
    throw new PushChannelError(`推送地址必须包含 ${PUSH_URL_PLACEHOLDER} 占位符，例如 http://192.168.10.11:818/api/push/${PUSH_URL_PLACEHOLDER}`);
  }
  return raw;
}

function normalizePushToken(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  if (raw.length > MAX_PUSH_TOKEN_LENGTH) throw new PushChannelError(`推送令牌最长 ${MAX_PUSH_TOKEN_LENGTH} 字符`);
  return raw;
}

function normalizePushType(value) {
  const type = String(value || "text");
  if (!PUSH_MESSAGE_TYPES.has(type)) throw new PushChannelError("推送类型必须是 text、markdown 或 html");
  return type;
}

function buildPushUrl(template, token) {
  return String(template || "").replace(PUSH_URL_PLACEHOLDER, encodeURIComponent(String(token || "")));
}

function publicSettings(row) {
  if (!row || !row.push_url) return { configured: false, pushUrl: "", tokenHint: "", updatedAt: "" };
  return {
    configured: true,
    pushUrl: row.push_url,
    tokenHint: row.token_hint,
    updatedAt: row.updated_at
  };
}

function createPushChannelService({ db, secret, fetchImpl = fetch, now = () => new Date().toISOString() }) {
  if (!secret) throw new Error("credentialEncryptionKey is required");
  if (typeof fetchImpl !== "function") throw new Error("fetchImpl must be a function");

  function rowFor(userId) {
    return db.prepare("SELECT * FROM user_push_channels WHERE user_id = ?").get(Number(userId));
  }

  function getSettings(userId) {
    return publicSettings(rowFor(userId));
  }

  function saveSettings(userId, input = {}) {
    const pushUrl = normalizePushUrl(input.pushUrl);
    const pushToken = normalizePushToken(input.pushToken);
    const existing = rowFor(userId);
    let tokenValue = pushToken;
    if (!tokenValue && existing?.token_encrypted) {
      try {
        tokenValue = decryptSecret(existing.token_encrypted, secret);
      } catch {
        throw new PushChannelError("无法解密已保存的推送令牌，请重新填写推送令牌", 503);
      }
    }
    if (!tokenValue) throw new PushChannelError("推送令牌必填");
    const encrypted = encryptSecret(tokenValue, secret);
    const hint = `••••${tokenValue.slice(-4)}`;
    const timestamp = now();
    db.prepare(`
      INSERT INTO user_push_channels
        (user_id, push_url, token_encrypted, token_hint, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        push_url = excluded.push_url,
        token_encrypted = excluded.token_encrypted,
        token_hint = excluded.token_hint,
        updated_at = excluded.updated_at
    `).run(Number(userId), pushUrl, encrypted, hint, timestamp, timestamp);
    return getSettings(userId);
  }

  function clearSettings(userId) {
    db.prepare("DELETE FROM user_push_channels WHERE user_id = ?").run(Number(userId));
    return { ok: true };
  }

  function resolveRuntime(userId) {
    const row = rowFor(userId);
    if (!row || !row.push_url || !row.token_encrypted) return null;
    let token;
    try {
      token = decryptSecret(row.token_encrypted, secret);
    } catch {
      throw new PushChannelError("无法解密推送令牌，请在用户页面重新保存配置", 503);
    }
    if (!token) return null;
    return { pushUrl: buildPushUrl(row.push_url, token) };
  }

  async function pushMessage(userId, { title = "", content = "", type = "text" } = {}) {
    const runtime = resolveRuntime(userId);
    if (!runtime) return { sent: false, reason: "not_configured" };
    const payloadType = normalizePushType(type);
    const payload = {
      title: String(title || "").trim().slice(0, MAX_PUSH_TITLE_LENGTH),
      content: String(content || "").trim().slice(0, MAX_PUSH_CONTENT_LENGTH),
      type: payloadType
    };
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), PUSH_REQUEST_TIMEOUT_MS);
      let response;
      try {
        response = await fetchImpl(runtime.pushUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: controller.signal
        });
      } finally {
        clearTimeout(timer);
      }
      const preview = (await response.text()).slice(0, RESPONSE_PREVIEW_MAX_CHARS);
      let body = null;
      try {
        body = JSON.parse(preview);
      } catch {
        // 非 JSON 响应（例如纯文本）不视为错误，仅以 HTTP 状态判断
      }
      const sent = response.ok && body?.success !== false;
      return {
        sent,
        status: response.status,
        reason: sent ? "sent" : "push_failed",
        message: body?.message || "",
        successCount: Number.isInteger(body?.successCount) ? body.successCount : null,
        failedCount: Number.isInteger(body?.failedCount) ? body.failedCount : null,
        preview
      };
    } catch (error) {
      const timedOut = error?.name === "AbortError";
      return {
        sent: false,
        reason: "network_error",
        message: timedOut ? `请求超时（${Math.round(PUSH_REQUEST_TIMEOUT_MS / 1000)} 秒）` : String(error?.message || error)
      };
    }
  }

  async function testPush(userId) {
    if (!getSettings(userId).configured) throw new PushChannelError("请先保存推送配置");
    const result = await pushMessage(userId, { title: TEST_PUSH_TITLE, content: TEST_PUSH_CONTENT, type: "text" });
    if (!result.sent && result.reason === "not_configured") throw new PushChannelError("请先保存推送配置");
    return {
      ok: Boolean(result.sent),
      status: result.status ?? null,
      message: result.sent
        ? "测试消息已发送"
        : result.reason === "network_error"
          ? `无法连接推送服务：${result.message}`
          : result.message || `推送失败（HTTP ${result.status}）`,
      successCount: result.successCount ?? null,
      failedCount: result.failedCount ?? null,
      preview: result.preview || ""
    };
  }

  return { clearSettings, getSettings, pushMessage, resolveRuntime, saveSettings, testPush };
}

module.exports = {
  PUSH_REQUEST_TIMEOUT_MS,
  PushChannelError,
  buildPushUrl,
  createPushChannelService,
  normalizePushToken,
  normalizePushType,
  normalizePushUrl
};
