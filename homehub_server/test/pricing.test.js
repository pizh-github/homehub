"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  estimateAccountCosts,
  estimateDailyCost,
  normalizePricing
} = require("../src/pricing");

test("pricing normalization clamps values and keeps tiers ascending", () => {
  const pricing = normalizePricing({
    mode: "tiered",
    flatPrice: "0.6",
    tou: { peak: "1.2", flat: "0.5", valley: "0.3" },
    tiers: [
      { limit: "100", price: "0.5" },
      { limit: "50", price: "0.7" },
      { limit: null, price: "0.9" }
    ]
  });
  assert.equal(pricing.mode, "tiered");
  assert.equal(pricing.flatPrice, 0.6);
  assert.equal(pricing.tou.peak, 1.2);
  assert.equal(pricing.tiers[0].limit, 100);
  assert.equal(pricing.tiers[1].limit, 101);
  assert.equal(pricing.tiers[2].single, 0.9);
  assert.equal(normalizePricing({ mode: "unknown" }).mode, "none");
});

test("annual limits are kept and default to monthly limits × 12", () => {
  const withAnnual = normalizePricing({
    mode: "tiered",
    annual: { tier1: 2160, tier2: 4200 },
    tiers: [
      { limit: 180, price: 0.5 },
      { limit: 350, price: 0.6 }
    ]
  });
  assert.equal(withAnnual.annual.tier1, 2160);
  assert.equal(withAnnual.annual.tier2, 4200);

  const derived = normalizePricing({
    mode: "tiered",
    tiers: [
      { limit: 180, price: 0.5 },
      { limit: 350, price: 0.6 }
    ]
  });
  assert.equal(derived.annual.tier1, 2160);
  assert.equal(derived.annual.tier2, 4200);
});

test("flat and tou pricing compute a daily cost", () => {
  const flat = normalizePricing({ mode: "flat", flatPrice: 0.5 });
  assert.equal(estimateDailyCost({ usage: 12 }, flat), 6);

  const tou = normalizePricing({
    mode: "tou",
    tou: { peak: 0.8, flat: 0.5, valley: 0.3 }
  });
  assert.equal(
    estimateDailyCost(
      { usage: 10, peak: 4, flat: 4, valley: 2 },
      tou
    ),
    5.8
  );
  assert.equal(estimateDailyCost({ usage: 5 }, tou), 2.5);
});

test("tiered pricing splits monthly usage across brackets", () => {
  const pricing = normalizePricing({
    mode: "tiered",
    tiers: [
      { limit: 100, price: 0.5 },
      { limit: 200, price: 0.6 },
      { limit: null, price: 0.8 }
    ]
  });
  assert.equal(estimateDailyCost({ usage: 60 }, pricing, 0), 30);
  assert.equal(estimateDailyCost({ usage: 60 }, pricing, 60), 32);
  assert.equal(estimateDailyCost({ usage: 100 }, pricing, 120), 64);
});

test("each tier can use its own peak/flat/valley prices", () => {
  const pricing = normalizePricing({
    mode: "tiered",
    tiers: [
      { limit: 100, single: 0.5, peak: 1, flat: 0.5, valley: 0.3 },
      { limit: 200, single: 0.6, peak: 1.2, flat: 0.6, valley: 0.4 },
      { limit: null, single: 0.8, peak: 1.5, flat: 0.8, valley: 0.5 }
    ]
  });
  const cost = estimateDailyCost(
    { usage: 150, peak: 30, flat: 100, valley: 20 },
    pricing,
    0
  );
  assert.ok(Math.abs(cost - 92) < 0.01, `expected about 92, got ${cost}`);
});

test("estimateAccountCosts sorts readings and attaches 30-day totals", () => {
  const pricing = normalizePricing({ mode: "flat", flatPrice: 0.5 });
  const account = {
    latest: { day: "2026-11-02", usage: 2 },
    daily: [
      { day: "2026-11-02", usage: 2 },
      { day: "2026-11-01", usage: 4 }
    ]
  };
  estimateAccountCosts([account], pricing);
  assert.equal(account.daily[0].day, "2026-11-01");
  assert.equal(account.daily[0].estimatedCost, 2);
  assert.equal(account.daily[1].estimatedCost, 1);
  assert.equal(account.latest.estimatedCost, 1);
  assert.equal(account.estimated30dUsage, 6);
  assert.equal(account.estimated30dCost, 3);
  assert.equal(account.estimatedMonthCost, 3);

  const none = estimateAccountCosts(
    [{ daily: [{ day: "2026-11-01", usage: 4 }] }],
    normalizePricing({ mode: "none" })
  );
  assert.equal(none[0].daily[0].estimatedCost, null);
  assert.equal(none[0].estimated30dCost, null);
  assert.equal(none[0].estimatedMonthCost, null);
});
