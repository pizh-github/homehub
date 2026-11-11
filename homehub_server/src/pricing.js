"use strict";

const PRICING_MODES = new Set(["none", "flat", "tou", "tiered"]);
const DEFAULT_PRICE = 0.55;
const DEFAULT_TIER_1 = 180;
const DEFAULT_TIER_2 = 350;
const MAX_PRICE = 20;

function toNumber(value, fallback = 0) {
  if (value === "" || value === null || value === undefined) return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function boundedNonNegative(value, fallback, max = MAX_PRICE) {
  return Math.max(0, Math.min(max, toNumber(value, fallback)));
}

function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function normalizeTier(raw, limit, defaultSingle) {
  const single = boundedNonNegative(raw?.single ?? raw?.price, defaultSingle);
  return {
    limit,
    single,
    peak: boundedNonNegative(raw?.peak, single),
    flat: boundedNonNegative(raw?.flat, single),
    valley: boundedNonNegative(raw?.valley, single)
  };
}

function normalizePricing(input = {}) {
  const source = input && typeof input === "object" ? input : {};
  const mode = PRICING_MODES.has(source.mode) ? source.mode : "none";
  const flatPrice = boundedNonNegative(source.flatPrice, DEFAULT_PRICE);
  const tou = source.tou && typeof source.tou === "object" ? source.tou : {};
  const rawTiers = Array.isArray(source.tiers) ? source.tiers : [];
  const tier1Limit = Math.max(
    1,
    Math.round(
      boundedNonNegative(rawTiers[0]?.limit ?? source.tier1Limit, DEFAULT_TIER_1, 100000)
    )
  );
  const tier2Limit = Math.max(
    tier1Limit + 1,
    Math.round(
      boundedNonNegative(rawTiers[1]?.limit ?? source.tier2Limit, DEFAULT_TIER_2, 100000)
    )
  );
  const annual = source.annual && typeof source.annual === "object" ? source.annual : {};
  const annual1 = Math.max(
    1,
    Math.round(
      boundedNonNegative(annual.tier1 ?? source.annualLimit1, tier1Limit * 12, 1000000)
    )
  );
  const annual2 = Math.max(
    annual1 + 1,
    Math.round(
      boundedNonNegative(annual.tier2 ?? source.annualLimit2, tier2Limit * 12, 1000000)
    )
  );
  return {
    mode,
    flatPrice,
    tou: {
      peak: boundedNonNegative(tou.peak, flatPrice),
      flat: boundedNonNegative(tou.flat, flatPrice),
      valley: boundedNonNegative(tou.valley, flatPrice)
    },
    tiers: [
      normalizeTier(rawTiers[0], tier1Limit, flatPrice),
      normalizeTier(rawTiers[1], tier2Limit, flatPrice),
      normalizeTier(rawTiers[2], null, flatPrice)
    ],
    annual: { tier1: annual1, tier2: annual2 }
  };
}

function periodUsage(reading) {
  return {
    peak: toNumber(reading.peak, 0) + toNumber(reading.tip, 0),
    flat: toNumber(reading.flat, 0),
    valley: toNumber(reading.valley, 0)
  };
}

function tierPortions(monthUsageBefore, usage, tiers) {
  const result = [];
  let cursor = Math.max(0, monthUsageBefore);
  let remaining = Math.max(0, usage);
  for (const tier of tiers) {
    if (remaining <= 0) break;
    const limit = tier.limit === null || tier.limit === undefined ? Infinity : tier.limit;
    const capacity = Math.max(0, limit - cursor);
    const amount = Math.min(remaining, capacity);
    if (amount > 0) result.push({ tier, amount });
    cursor += amount;
    remaining -= amount;
  }
  if (remaining > 0) {
    result.push({ tier: tiers[tiers.length - 1], amount: remaining });
  }
  return result;
}

function estimateDailyCost(reading, pricing, monthUsageBefore = 0) {
  if (!pricing || pricing.mode === "none") return null;
  const usage = toNumber(reading.usage, 0);
  if (pricing.mode === "flat") {
    return round2(usage * pricing.flatPrice);
  }
  if (pricing.mode === "tou") {
    const periods = periodUsage(reading);
    const total = periods.peak + periods.flat + periods.valley;
    if (total <= 0) return round2(usage * pricing.tou.flat);
    const cost =
      periods.peak * pricing.tou.peak +
      periods.flat * pricing.tou.flat +
      periods.valley * pricing.tou.valley;
    const remainder = Math.max(0, usage - total);
    return round2(cost + remainder * pricing.tou.flat);
  }
  if (pricing.mode === "tiered") {
    const periods = periodUsage(reading);
    const total = periods.peak + periods.flat + periods.valley;
    let cost = 0;
    for (const { tier, amount } of tierPortions(monthUsageBefore, usage, pricing.tiers)) {
      if (total > 0) {
        cost +=
          amount *
          ((periods.peak / total) * tier.peak +
            (periods.flat / total) * tier.flat +
            (periods.valley / total) * tier.valley);
      } else {
        cost += amount * tier.single;
      }
    }
    return round2(cost);
  }
  return null;
}

function estimateAccountCosts(accounts, pricing) {
  const list = Array.isArray(accounts) ? accounts : [];
  for (const account of list) {
    const daily = Array.isArray(account.daily) ? [...account.daily] : [];
    daily.sort((left, right) => String(left.day || "").localeCompare(String(right.day || "")));
    const monthlyUsage = new Map();
    for (const reading of daily) {
      const month = String(reading.day || "").slice(0, 7);
      const before = monthlyUsage.get(month) || 0;
      reading.estimatedCost = estimateDailyCost(reading, pricing, before);
      monthlyUsage.set(month, before + toNumber(reading.usage, 0));
    }
    account.daily = daily;
    const recent = daily.slice(-30);
    const totalUsage = recent.reduce(
      (sum, reading) => sum + toNumber(reading.usage, 0),
      0
    );
    const totalCost = recent.reduce(
      (sum, reading) => sum + (reading.estimatedCost || 0),
      0
    );
    const latest = daily[daily.length - 1];
    const latestReading = account.latest?.day
      ? daily.find((reading) => reading.day === account.latest.day)
      : null;
    if (account.latest) {
      account.latest.estimatedCost = latestReading?.estimatedCost ?? null;
    }
    const latestMonth = latest ? String(latest.day || "").slice(0, 7) : "";
    const monthCost = daily
      .filter((reading) => String(reading.day || "").slice(0, 7) === latestMonth)
      .reduce((sum, reading) => sum + (reading.estimatedCost || 0), 0);
    account.estimated30dUsage = round2(totalUsage);
    account.estimated30dCost =
      pricing && pricing.mode !== "none" ? round2(totalCost) : null;
    account.estimatedMonthCost =
      pricing && pricing.mode !== "none" ? round2(monthCost) : null;
    if (account.latest && !latest) account.latest.estimatedCost = null;
  }
  return list;
}

module.exports = {
  DEFAULT_PRICE,
  PRICING_MODES,
  estimateAccountCosts,
  estimateDailyCost,
  normalizePricing,
  tierPortions
};
