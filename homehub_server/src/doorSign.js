"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const DOOR_SIGN_STATES = Object.freeze([
  Object.freeze({ id: "work", label: "工作中" }),
  Object.freeze({ id: "rest", label: "休息中" }),
  Object.freeze({ id: "game", label: "游戏中" }),
  Object.freeze({ id: "idle", label: "空" })
]);

const STATE_IDS = new Set(DOOR_SIGN_STATES.map((state) => state.id));
const MAX_FIRMWARE_BYTES = 2 * 1024 * 1024;
const DEFAULT_POLL_MINUTES = 10;
const MIN_POLL_MINUTES = 1;
const MAX_POLL_MINUTES = 24 * 60;

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function normalizeState(value, fallback = "work") {
  const state = String(value || "").trim().toLowerCase();
  return STATE_IDS.has(state) ? state : fallback;
}

function stateView(state) {
  const item = DOOR_SIGN_STATES.find((candidate) => candidate.id === state) || DOOR_SIGN_STATES[0];
  return {
    id: item.id,
    label: item.label
  };
}

function createDoorSignService({ db, dataDir }) {
  const firmwarePath = path.join(dataDir, "door-sign-firmware.bin");
  const now = () => new Date().toISOString();

  db.exec(`
    CREATE TABLE IF NOT EXISTS door_sign (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      state TEXT NOT NULL DEFAULT 'work',
      poll_minutes INTEGER NOT NULL DEFAULT ${DEFAULT_POLL_MINUTES},
      battery_mv INTEGER NOT NULL DEFAULT 0,
      battery_percent INTEGER NOT NULL DEFAULT -1,
      rssi INTEGER NOT NULL DEFAULT 0,
      last_seen_at TEXT,
      last_wake TEXT,
      last_fw_version INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      updated_by INTEGER
    );
    CREATE TABLE IF NOT EXISTS door_sign_firmware (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL DEFAULT 0,
      filename TEXT NOT NULL DEFAULT '',
      size INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT NOT NULL DEFAULT '',
      uploaded_at TEXT
    );
  `);

  const existing = db.prepare("SELECT id FROM door_sign WHERE id = 1").get();
  if (!existing) {
    db.prepare(`
      INSERT INTO door_sign (id, state, poll_minutes, updated_at)
      VALUES (1, 'work', ?, ?)
    `).run(DEFAULT_POLL_MINUTES, now());
  }

  function row() {
    return db.prepare("SELECT * FROM door_sign WHERE id = 1").get();
  }

  function firmwareRow() {
    return db.prepare("SELECT * FROM door_sign_firmware WHERE id = 1").get() || null;
  }

  function settingsFromRow(value) {
    return {
      state: normalizeState(value?.state),
      pollMinutes: clampInt(value?.poll_minutes, MIN_POLL_MINUTES, MAX_POLL_MINUTES, DEFAULT_POLL_MINUTES),
      batteryMv: Number(value?.battery_mv || 0),
      batteryPercent: Number.isFinite(Number(value?.battery_percent)) ? Number(value.battery_percent) : -1,
      rssi: Number(value?.rssi || 0),
      lastSeenAt: value?.last_seen_at || null,
      lastWake: value?.last_wake || null,
      lastFwVersion: Number(value?.last_fw_version || 0),
      updatedAt: value?.updated_at || null,
      updatedBy: value?.updated_by ?? null
    };
  }

  function getSettings() {
    return settingsFromRow(row());
  }

  function firmwareInfo() {
    const value = firmwareRow();
    if (!value || !value.version || !fs.existsSync(firmwarePath)) {
      return { version: 0, size: 0, sha256: "", uploadedAt: null, filename: "" };
    }
    return {
      version: Number(value.version),
      size: Number(value.size),
      sha256: String(value.sha256 || ""),
      uploadedAt: value.uploaded_at || null,
      filename: String(value.filename || "")
    };
  }

  function getAdminView() {
    const settings = getSettings();
    return {
      ...settings,
      states: DOOR_SIGN_STATES.map((item) => stateView(item.id)),
      firmware: firmwareInfo()
    };
  }

  function setState(state, userId = null) {
    const normalized = String(state || "").trim().toLowerCase();
    if (!STATE_IDS.has(normalized)) {
      const error = new Error("unsupported door sign state");
      error.statusCode = 400;
      error.code = "invalid_state";
      throw error;
    }
    db.prepare("UPDATE door_sign SET state = ?, updated_at = ?, updated_by = ? WHERE id = 1")
      .run(normalized, now(), userId);
    return getAdminView();
  }

  function setPollMinutes(value) {
    const minutes = clampInt(value, MIN_POLL_MINUTES, MAX_POLL_MINUTES, NaN);
    if (!Number.isFinite(minutes)) {
      const error = new Error("pollMinutes must be a number");
      error.statusCode = 400;
      error.code = "invalid_poll_minutes";
      throw error;
    }
    db.prepare("UPDATE door_sign SET poll_minutes = ?, updated_at = ? WHERE id = 1")
      .run(minutes, now());
    return getAdminView();
  }

  function recordDevice(input = {}) {
    const current = getSettings();
    const batteryMv = clampInt(input.batteryMv, 0, 5000, current.batteryMv);
    const batteryPercent = clampInt(input.batteryPercent, -1, 100, current.batteryPercent);
    const rssi = clampInt(input.rssi, -127, 0, current.rssi);
    const firmwareVersion = clampInt(input.firmwareVersion, 0, 1000000, current.lastFwVersion);
    const wake = String(input.wake || "").trim().slice(0, 24) || current.lastWake || "";
    db.prepare(`
      UPDATE door_sign
      SET battery_mv = ?, battery_percent = ?, rssi = ?, last_seen_at = ?,
          last_wake = ?, last_fw_version = ?
      WHERE id = 1
    `).run(batteryMv, batteryPercent, rssi, now(), wake, firmwareVersion);
    return getSettings();
  }

  function getManifest(input = {}, token = "") {
    const settings = recordDevice(input);
    const firmware = firmwareInfo();
    return {
      ok: true,
      state: settings.state,
      pollSeconds: settings.pollMinutes * 60,
      firmware: firmware.version
        ? {
            version: firmware.version,
            size: firmware.size,
            sha256: firmware.sha256,
            url: `/api/door-sign/firmware.bin?token=${encodeURIComponent(token)}`
          }
        : { version: 0, size: 0, sha256: "", url: "" }
    };
  }

  function getDeviceStatus() {
    const settings = getSettings();
    const firmware = firmwareInfo();
    return { ok: true, ...settings, firmware };
  }

  function saveFirmware(buffer, version) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      const error = new Error("firmware body is empty");
      error.statusCode = 400;
      error.code = "empty_firmware";
      throw error;
    }
    if (buffer.length > MAX_FIRMWARE_BYTES) {
      const error = new Error("firmware is too large");
      error.statusCode = 413;
      error.code = "firmware_too_large";
      throw error;
    }
    if (buffer[0] !== 0xE9) {
      const error = new Error("firmware does not look like an ESP32 .bin (magic 0xE9)");
      error.statusCode = 400;
      error.code = "invalid_firmware";
      throw error;
    }
    const numericVersion = Number(version);
    if (!Number.isInteger(numericVersion) || numericVersion < 1 || numericVersion > 1000000) {
      const error = new Error("firmware version must be a positive integer");
      error.statusCode = 400;
      error.code = "invalid_firmware_version";
      throw error;
    }
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = path.join(dataDir, `door-sign-firmware.${Date.now()}.tmp`);
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, firmwarePath);
    const uploadedAt = now();
    const digest = sha256(buffer);
    db.prepare(`
      INSERT INTO door_sign_firmware (id, version, filename, size, sha256, uploaded_at)
      VALUES (1, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        version = excluded.version,
        filename = excluded.filename,
        size = excluded.size,
        sha256 = excluded.sha256,
        uploaded_at = excluded.uploaded_at
    `).run(numericVersion, "firmware.bin", buffer.length, digest, uploadedAt);
    return { version: numericVersion, size: buffer.length, sha256: digest, uploadedAt, filename: "firmware.bin" };
  }

  function getFirmwareBuffer() {
    const info = firmwareInfo();
    if (!info.version || !fs.existsSync(firmwarePath)) {
      const error = new Error("no firmware uploaded");
      error.statusCode = 404;
      error.code = "firmware_not_found";
      throw error;
    }
    return { info, buffer: fs.readFileSync(firmwarePath) };
  }

  return {
    getAdminView,
    getDeviceStatus,
    getFirmwareBuffer,
    getManifest,
    getSettings,
    saveFirmware,
    setPollMinutes,
    setState
  };
}

module.exports = {
  DOOR_SIGN_STATES,
  MAX_FIRMWARE_BYTES,
  createDoorSignService,
  normalizeState
};
