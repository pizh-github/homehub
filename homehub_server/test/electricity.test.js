"use strict";

const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const { createElectricityService } = require("../src/electricity");
const { createTestDatabase } = require("./helpers");

function fakeFetch(handler) {
  return async (url, options) => {
    const body = JSON.parse(options.body);
    const result = handler(url, body) || {};
    const status = result.status || 200;
    return {
      status,
      ok: status >= 200 && status < 300,
      json: async () => result.body || {}
    };
  };
}

const sampleAccount = {
  id: "account-1",
  name: "家庭用电",
  numberSuffix: "8000",
  numberMasked: "*******8000",
  latestDate: "2026-11-10",
  latestUsage: 5.2,
  currentMonthUsage: 123.4,
  currentYearUsage: 1234,
  currentYearCharge: 567.8,
  balance: 100,
  amountDue: null,
  accountType: "prepaid",
  daily: [{ day: "2026-11-10", usage: 5.2 }]
};

test("electricity settings encrypt credentials and store a normalized snapshot", async () => {
  const db = createTestDatabase();
  const service = createElectricityService({
    db,
    secret: "test-encryption-secret",
    baseUrl: "http://fetcher",
    fetchImpl: fakeFetch((url) => {
      if (url.endsWith("/fetch")) {
        return { body: { status: "ok", fetchedAt: "2026-11-12T08:00:00+08:00", accounts: [sampleAccount] } };
      }
      return { status: 404, body: { error: "not found" } };
    })
  });

  await service.saveSettings(1, 1, { phone: "13800138000", password: "account-password", months: 2 });
  const state = await service.refresh(1);

  assert.equal(state.configured, true);
  assert.equal(state.status, "ok");
  assert.equal(state.settings.phoneHint, "****8000");
  assert.equal(state.data.accounts[0].latestUsage, 5.2);
  const row = db.prepare("SELECT * FROM household_electricity_settings WHERE household_id = 1").get();
  assert.equal(row.phone_encrypted.includes("13800138000"), false);
  assert.equal(row.password_encrypted.includes("account-password"), false);
  assert.equal(row.months, 2);
});

test("electricity refresh reports SMS verification and verify completes the login", async () => {
  const db = createTestDatabase();
  let verifyCalled = false;
  const service = createElectricityService({
    db,
    secret: "test-encryption-secret",
    baseUrl: "http://fetcher",
    fetchImpl: fakeFetch((url) => {
      if (url.endsWith("/fetch")) {
        return verifyCalled
          ? { body: { status: "ok", fetchedAt: "2026-11-12T08:00:00+08:00", accounts: [sampleAccount] } }
          : { status: 409, body: { status: "sms_required", loginId: "login-1", phoneSuffix: "8000" } };
      }
      if (url.endsWith("/verify")) {
        verifyCalled = true;
        return { body: { status: "ok", accounts: [] } };
      }
      return { status: 404, body: { error: "not found" } };
    })
  });

  await service.saveSettings(1, 1, { phone: "13800138000", password: "account-password" });
  const pending = await service.refresh(1);
  assert.equal(pending.status, "sms_required");
  assert.equal(pending.loginId, "login-1");
  assert.equal(db.prepare("SELECT needs_sms FROM household_electricity_settings WHERE household_id = 1").get().needs_sms, 1);

  const verified = await service.verify(1, 1, { loginId: "login-1", code: "123456" });
  assert.equal(verified.status, "ok");
  assert.equal(verified.data.accounts[0].id, "account-1");
  assert.equal(db.prepare("SELECT needs_sms FROM household_electricity_settings WHERE household_id = 1").get().needs_sms, 0);
});

test("electricity settings validate input and can be cleared", async () => {
  const db = createTestDatabase();
  const service = createElectricityService({
    db,
    secret: "test-encryption-secret",
    baseUrl: "http://fetcher",
    fetchImpl: fakeFetch(() => ({ body: { status: "ok", accounts: [] } }))
  });

  await assert.rejects(
    () => service.saveSettings(1, 1, { phone: "123", password: "x" }),
    /手机号/
  );
  await assert.rejects(
    () => service.saveSettings(1, 1, { phone: "13800138000", password: "x", months: 4 }),
    /查询月份/
  );

  await service.saveSettings(1, 1, { phone: "13800138000", password: "account-password" });
  assert.equal(service.stateFor(1).configured, true);
  await service.clearSettings(1);
  assert.equal(service.stateFor(1).configured, false);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM household_electricity_snapshots").get().count, 0);
});

test("electricity surfaces are wired into the overview and user settings", () => {
  const publicDir = path.resolve(__dirname, "..", "public");
  const html = fs.readFileSync(path.join(publicDir, "index.html"), "utf8");
  const app = fs.readFileSync(path.join(publicDir, "app.js"), "utf8");
  const css = fs.readFileSync(path.join(publicDir, "styles.css"), "utf8");

  assert.match(html, /id="electricitySummary"/);
  assert.match(html, /id="electricitySettingsCard"/);
  assert.match(html, /id="electricityVerifyForm"/);
  assert.match(app, /\/api\/electricity\/settings/);
  assert.match(app, /\/api\/electricity\/verify/);
  assert.match(app, /\/api\/electricity\/refresh/);
  assert.match(css, /\.electricity-summary/);
  assert.match(css, /\.electricity-settings-form/);
});
