"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");

const { createDoorSignService } = require("../src/doorSign");

const ROOT = path.resolve(__dirname, "..");

function makeService() {
  const db = new DatabaseSync(":memory:");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "homehub-door-"));
  const service = createDoorSignService({ db, dataDir });
  return { db, dataDir, service };
}

test("door sign starts with work at ten minutes and four states", () => {
  const { service, dataDir } = makeService();
  try {
    const view = service.getAdminView();
    assert.equal(view.state, "work");
    assert.equal(view.pollMinutes, 10);
    assert.equal(view.states.length, 4);
    assert.deepEqual(view.states.map((item) => item.id), ["work", "rest", "game", "idle"]);
    assert.equal(view.firmware.version, 0);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("door sign state and poll interval are validated and persisted", () => {
  const { service, dataDir } = makeService();
  try {
    assert.equal(service.setState("game").state, "game");
    assert.equal(service.setPollMinutes(15).pollMinutes, 15);
    assert.throws(() => service.setState("invalid"), /unsupported door sign state/);
    assert.throws(() => service.setPollMinutes("nope"), /pollMinutes/);
    assert.equal(service.getSettings().state, "game");
    assert.equal(service.getSettings().pollMinutes, 15);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("door sign states carry labels only; images live in the firmware", () => {
  const { service, dataDir } = makeService();
  try {
    const view = service.getAdminView();
    for (const item of view.states) {
      assert.equal(typeof item.label, "string");
      assert.ok(item.label.length > 0);
      assert.equal(item.previewUrl, undefined);
      assert.equal(item.frameUrl, undefined);
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("door sign manifest records battery and reports firmware metadata", () => {
  const { service, dataDir } = makeService();
  try {
    const manifest = service.getManifest({
      batteryMv: 3980,
      batteryPercent: 78,
      rssi: -55,
      wake: "timer",
      firmwareVersion: 1
    }, "test-token");
    assert.equal(manifest.ok, true);
    assert.equal(manifest.pollSeconds, 600);
    assert.equal(manifest.state, "work");
    assert.equal(manifest.frameEtag, undefined);
    assert.equal(manifest.firmware.version, 0);

    const status = service.getDeviceStatus();
    assert.equal(status.batteryMv, 3980);
    assert.equal(status.batteryPercent, 78);
    assert.equal(status.rssi, -55);
    assert.equal(status.lastWake, "timer");
    assert.equal(status.lastFwVersion, 1);
    assert.ok(status.lastSeenAt);

    const firmware = Buffer.concat([Buffer.from([0xE9, 0x00, 0x01]), Buffer.alloc(64, 0xAB)]);
    const saved = service.saveFirmware(firmware, 7);
    assert.equal(saved.version, 7);
    assert.equal(saved.size, firmware.length);
    assert.match(saved.sha256, /^[0-9a-f]{64}$/);
    const next = service.getManifest({ batteryMv: 3980, batteryPercent: 78 }, "test-token");
    assert.equal(next.firmware.version, 7);
    assert.match(next.firmware.url, /firmware\.bin\?token=test-token/);
    const loaded = service.getFirmwareBuffer();
    assert.deepEqual(loaded.buffer, firmware);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("door sign firmware upload rejects non-ESP32 payloads", () => {
  const { service, dataDir } = makeService();
  try {
    assert.throws(() => service.saveFirmware(Buffer.from("not firmware"), 1), /magic 0xE9/);
    assert.throws(() => service.saveFirmware(Buffer.from([0xE9]), 0), /version/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
