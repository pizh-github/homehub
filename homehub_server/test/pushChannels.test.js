"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createTestDatabase } = require("./helpers");
const {
  PushChannelError,
  buildPushUrl,
  createPushChannelService,
  normalizePushUrl
} = require("../src/pushChannels");

const SECRET = "test-encryption-key";
const SAMPLE_URL = "http://192.168.10.11:818/api/push/{token}";
const SAMPLE_TOKEN = "push-token-abcd1234";

function okResponse(body, status = 200) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

function createService(fetchImpl) {
  return createPushChannelService({
    db: createTestDatabase(),
    secret: SECRET,
    fetchImpl: fetchImpl || (async () => okResponse({ success: true, successCount: 1, failedCount: 0 }))
  });
}

function createCapturingService(captured, responseBody) {
  return createPushChannelService({
    db: createTestDatabase(),
    secret: SECRET,
    fetchImpl: async (url, options) => {
      captured.push({ url, options });
      return okResponse(responseBody || { success: true, successCount: 1, failedCount: 0 });
    }
  });
}

test("normalizePushUrl accepts the MagicPush style url and rejects invalid input", () => {
  assert.equal(normalizePushUrl(SAMPLE_URL), SAMPLE_URL);
  assert.equal(
    normalizePushUrl("https://magicpush.example.com/api/push/{token}?from=homehub "),
    "https://magicpush.example.com/api/push/{token}?from=homehub"
  );
  assert.throws(() => normalizePushUrl("http://192.168.10.11:818/api/push"), PushChannelError);
  assert.throws(() => normalizePushUrl("ftp://192.168.10.11:818/api/push/{token}"), PushChannelError);
  assert.throws(() => normalizePushUrl("not-a-url"), PushChannelError);
  assert.throws(() => normalizePushUrl("http://user:pass@192.168.10.11:818/api/push/{token}"), PushChannelError);
  assert.throws(() => normalizePushUrl(""), PushChannelError);
});

test("buildPushUrl substitutes {token} with the encoded token", () => {
  assert.equal(buildPushUrl(SAMPLE_URL, SAMPLE_TOKEN), `http://192.168.10.11:818/api/push/${SAMPLE_TOKEN}`);
  assert.equal(buildPushUrl(SAMPLE_URL, "a/b c"), "http://192.168.10.11:818/api/push/a%2Fb%20c");
  assert.equal(buildPushUrl(SAMPLE_URL, ""), "http://192.168.10.11:818/api/push/");
});

test("saveSettings stores an encrypted token and never returns it", () => {
  const db = createTestDatabase();
  const service = createPushChannelService({ db, secret: SECRET });
  const settings = service.saveSettings(1, { pushUrl: SAMPLE_URL, pushToken: SAMPLE_TOKEN });
  assert.equal(settings.configured, true);
  assert.equal(settings.pushUrl, SAMPLE_URL);
  assert.equal(settings.tokenHint, "••••1234");
  assert.ok(!("token" in settings));
  const row = db.prepare("SELECT * FROM user_push_channels WHERE user_id = 1").get();
  assert.ok(!row.token_encrypted.includes(SAMPLE_TOKEN));
  assert.equal(row.push_url, SAMPLE_URL);
  assert.match(row.token_hint, /1234$/);
});

test("saveSettings requires a token on first save and keeps the previous one when blank", async () => {
  const captured = [];
  const service = createCapturingService(captured);
  assert.throws(
    () => service.saveSettings(1, { pushUrl: SAMPLE_URL, pushToken: "" }),
    (error) => error instanceof PushChannelError && /令牌必填/.test(error.message)
  );
  service.saveSettings(1, { pushUrl: SAMPLE_URL, pushToken: SAMPLE_TOKEN });
  service.saveSettings(1, { pushUrl: "http://10.0.0.2:3000/api/push/{token}", pushToken: "" });
  assert.equal(service.getSettings(1).pushUrl, "http://10.0.0.2:3000/api/push/{token}");
  await service.pushMessage(1, { title: "t", content: "c" });
  assert.equal(captured[0].url, `http://10.0.0.2:3000/api/push/${SAMPLE_TOKEN}`);
});

test("clearSettings removes the stored configuration", () => {
  const service = createService();
  service.saveSettings(1, { pushUrl: SAMPLE_URL, pushToken: SAMPLE_TOKEN });
  assert.equal(service.clearSettings(1).ok, true);
  assert.deepEqual(service.getSettings(1), { configured: false, pushUrl: "", tokenHint: "", updatedAt: "" });
});

test("testPush throws when not configured", async () => {
  const service = createService();
  await assert.rejects(
    () => service.testPush(1),
    (error) => error instanceof PushChannelError && error.statusCode === 400 && /请先保存推送配置/.test(error.message)
  );
});

test("testPush sends the MagicPush JSON payload and reports success", async () => {
  const captured = [];
  const service = createCapturingService(captured, {
    success: true,
    code: 200,
    message: "操作成功",
    successCount: 2,
    failedCount: 0
  });
  service.saveSettings(1, { pushUrl: SAMPLE_URL, pushToken: SAMPLE_TOKEN });
  const result = await service.testPush(1);
  assert.equal(result.ok, true);
  assert.equal(result.message, "测试消息已发送");
  assert.equal(result.successCount, 2);
  assert.equal(result.failedCount, 0);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, `http://192.168.10.11:818/api/push/${SAMPLE_TOKEN}`);
  assert.equal(captured[0].options.method, "POST");
  assert.equal(captured[0].options.headers["Content-Type"], "application/json");
  const payload = JSON.parse(captured[0].options.body);
  assert.equal(payload.type, "text");
  assert.ok(payload.title.length > 0);
  assert.ok(payload.content.includes("测试"));
});

test("testPush reports an HTTP failure", async () => {
  const service = createService(async () => okResponse({ success: false, message: "渠道未绑定" }, 500));
  service.saveSettings(1, { pushUrl: SAMPLE_URL, pushToken: SAMPLE_TOKEN });
  const result = await service.testPush(1);
  assert.equal(result.ok, false);
  assert.equal(result.status, 500);
  assert.ok(/渠道未绑定|推送失败/.test(result.message));
});

test("testPush reports a MagicPush level failure even on HTTP 200", async () => {
  const service = createService(async () => okResponse({ success: false, message: "全部渠道推送失败", failedCount: 1 }));
  service.saveSettings(1, { pushUrl: SAMPLE_URL, pushToken: SAMPLE_TOKEN });
  const result = await service.testPush(1);
  assert.equal(result.ok, false);
  assert.ok(result.message.includes("全部渠道推送失败"));
});

test("testPush reports network errors without throwing", async () => {
  const service = createService(async () => {
    throw new Error("connect ECONNREFUSED");
  });
  service.saveSettings(1, { pushUrl: SAMPLE_URL, pushToken: SAMPLE_TOKEN });
  const result = await service.testPush(1);
  assert.equal(result.ok, false);
  assert.ok(result.message.includes("无法连接推送服务"));
  assert.ok(result.message.includes("ECONNREFUSED"));
});

test("pushMessage skips silently when the user has no push channel", async () => {
  const service = createService();
  const result = await service.pushMessage(1, { title: "标题", content: "正文" });
  assert.deepEqual(result, { sent: false, reason: "not_configured" });
});

test("pushMessage rejects unsupported message types", async () => {
  const service = createService();
  service.saveSettings(1, { pushUrl: SAMPLE_URL, pushToken: SAMPLE_TOKEN });
  await assert.rejects(
    () => service.pushMessage(1, { title: "t", content: "c", type: "rich" }),
    (error) => error instanceof PushChannelError && /text、markdown 或 html/.test(error.message)
  );
});
