// Verification of the discount-code rules (expiry, valid nights, exclusive).
// Run: node scripts/test-discount-rules.js
// No network: Smoobu prices, Supabase and Stripe are replaced by stubs; the
// prices are made up (€150 a night, Christmas nights €200).

const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const { priceNights, addDays, daysBetween } = require("../netlify/shared/pricing");

const fn = (f) => path.join(__dirname, "../netlify/functions", f);

// ── stubs ────────────────────────────────────────────────────────────────────
let TODAY = "2026-11-29";             // "today" for the automatic discounts
let CODE_ROW = null;                  // row returned by Supabase
let STRIPE_SESSION = null;            // last session sent to Stripe
const price = (d) => (d >= "2026-12-24" && d <= "2026-12-26" ? 20000 : 15000);

function fakeAvail(checkIn, checkOut) {
  const nights = daysBetween(checkIn, checkOut);
  const nightly = [];
  for (let i = 0; i < nights; i++) nightly.push({ date: addDays(checkIn, i), cents: price(addDays(checkIn, i)) });
  const nightsCents = nightly.reduce((s, n) => s + n.cents, 0);
  return { available: true, nights, nightly, ...priceNights(nightsCents, nights, checkIn, TODAY) };
}
const realLoad = Module._load;
Module._load = function (req, parent, ...rest) {
  if (req === "stripe") return () => ({ checkout: { sessions: { create: async (s) => (STRIPE_SESSION = s, { id: "cs_test", url: "https://stripe.test" }) } } });
  if (req === "@supabase/supabase-js") return { createClient: () => ({ from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: CODE_ROW, error: CODE_ROW ? null : { message: "not found" } }) }) }) }) }) };
  if (req === "./check-availability" && parent && parent.filename.includes("netlify")) {
    return {
      RULES: { cleaningCents: 3900, cityTaxCents: 150, cityTaxMinAge: 14, cityTaxMaxNights: 5, dogCents: 0, maxDogs: 2 },
      handler: async (e) => { const b = JSON.parse(e.body); return { statusCode: 200, body: JSON.stringify(fakeAvail(b.checkIn, b.checkOut)) }; },
    };
  }
  return realLoad.call(this, req, parent, ...rest);
};
process.env.SUPABASE_URL = "https://stub"; process.env.SUPABASE_SERVICE_KEY = "stub"; process.env.STRIPE_SECRET_KEY = "sk_test_stub";

const { evaluateCode, isExpired } = require(fn("verify-discount.js"));
const verify = require(fn("verify-discount.js")).handler;
const checkout = require(fn("create-checkout.js")).handler;

const XMAS = { code: "XMAS20", discount_type: "percent", value: 20, active: true, valid_for: "all",
  expires_at: null, stay_from: "2026-12-22", stay_to: "2027-01-10", exclusive: false };
const post = (h, body) => h({ httpMethod: "POST", body: JSON.stringify(body) }).then((r) => ({ status: r.statusCode, ...JSON.parse(r.body) }));
const eur = (c) => "€" + (c / 100).toFixed(2);

async function run(name, row, checkIn, checkOut, today, expect) {
  TODAY = today; CODE_ROW = row; STRIPE_SESSION = null;
  const v = await post(verify, { code: row.code, apartment: "cala", checkIn, checkOut });
  const c = await post(checkout, { apartment: "cala", checkIn, checkOut, adults: 2, discountCode: row.code });
  const a = fakeAvail(checkIn, checkOut);
  assert.equal(v.exclusive, !!row.exclusive, "exclusive always in the reply");
  expect(v, c, a);
  console.log(`✓ ${name}`);
  console.log(`    verify: valid=${v.valid}${v.debug ? " debug=" + v.debug : ""} discount=${eur(v.discount_cents || 0)} auto=${eur(v.auto_discount_cents || 0)} nights=[${(v.eligible_nights || []).join(", ")}]`);
  if (v.message) console.log(`    message: "${v.message}"`);
  console.log(`    checkout: ${c.status === 200 ? `total ${eur(c.totalCents)} (nights ${eur(a.nightsCents)}, auto ${eur(a.nightsCents - a.accommodationCents)}, cleaning €39)` : `HTTP ${c.status} ${c.debug}`}`);
}

(async () => {
  // 1. expired code
  await run("1. expired code", { ...XMAS, expires_at: "2026-11-01" }, "2026-12-22", "2026-12-25", "2026-11-29", (v, c) => {
    assert.equal(v.valid, false); assert.equal(v.debug, "expired");
    assert.equal(c.status, 400); assert.equal(c.debug, "expired");
  });
  // expires_at formats, Europe/Rome
  assert.equal(isExpired("2026-11-29", new Date("2026-11-29T22:30:00Z")), false); // 23:30 in Rome, same day
  assert.equal(isExpired("2026-11-29", new Date("2026-11-29T23:30:00Z")), true);  // 00:30 next day in Rome
  assert.equal(isExpired("2026-11-29T12:00:00", new Date("2026-11-29T11:30:00Z")), true); // 12:30 Rome
  assert.equal(isExpired("2026-11-29T12:00:00+00:00", new Date("2026-11-29T11:30:00Z")), false);
  assert.equal(isExpired(null), false);
  console.log("✓ 1b. expires_at as date / local timestamp / timestamptz, Europe/Rome");

  // 2. stay fully inside 22/12–10/01 (7 nights: weekly 5% + code 20% on top)
  await run("2. stay fully inside 22/12–10/01", XMAS, "2026-12-27", "2027-01-03", "2026-11-29", (v, c, a) => {
    assert.equal(v.valid, true); assert.equal(v.eligible_nights.length, 7);
    assert.equal(v.discount_cents, Math.round(a.accommodationCents * 0.2));
    assert.equal(c.totalCents, a.accommodationCents - v.discount_cents + 3900);
  });

  // 3. stay 18–25/12: only nights 22, 23, 24 discounted
  await run("3. stay 18–25/12, only 3 nights discounted", XMAS, "2026-12-18", "2026-12-25", "2026-11-29", (v, c, a) => {
    assert.equal(v.valid, true);
    assert.deepEqual(v.eligible_nights, ["2026-12-22", "2026-12-23", "2026-12-24"]);
    const eligibleFull = 15000 + 15000 + 20000;
    assert.equal(v.discount_cents, Math.round(Math.round(a.accommodationCents * eligibleFull / a.nightsCents) * 0.2));
    assert.equal(c.totalCents, a.accommodationCents - v.discount_cents + 3900);
  });

  // 4. stay fully outside
  await run("4. stay fully outside", XMAS, "2027-02-01", "2027-02-05", "2026-11-29", (v, c) => {
    assert.equal(v.valid, false); assert.equal(v.debug, "outside_dates");
    assert.equal(v.message, "Codice valido solo per soggiorni tra il 22/12 e il 10/01");
    assert.equal(c.status, 400); assert.equal(c.debug, "outside_dates");
  });

  // 5. exclusive code, last minute 10% active → the 20% wins, no automatic discount
  await run("5. exclusive 20% vs last minute 10%", { ...XMAS, exclusive: true }, "2026-12-22", "2026-12-25", "2026-12-15", (v, c, a) => {
    assert.equal(a.discounts[0].key, "lastMinute");
    assert.equal(v.valid, true); assert.equal(v.auto_discount_cents, 0);
    assert.equal(v.discount_cents, Math.round(a.nightsCents * 0.2));
    assert.equal(c.totalCents, a.nightsCents - v.discount_cents + 3900);
    assert.ok(!STRIPE_SESSION.line_items[0].price_data.product_data.description.includes("Sconto 10%"));
  });
  // 5b. exclusive code smaller than the automatic discounts → auto_better
  await run("5b. exclusive 5% vs last minute 10% (auto_better)", { ...XMAS, value: 5, exclusive: true }, "2026-12-22", "2026-12-25", "2026-12-15", (v, c, a) => {
    assert.equal(v.valid, false); assert.equal(v.debug, "auto_better");
    assert.equal(c.status, 200); assert.equal(c.totalCents, a.accommodationCents + 3900);
  });

  // 6. no stay_from/stay_to, exclusive=false: same as before (code on the discounted accommodation)
  await run("6. no stay dates, not exclusive (unchanged)", { ...XMAS, code: "WELCOME10", value: 10, stay_from: null, stay_to: null }, "2027-03-01", "2027-03-08", "2026-11-29", (v, c, a) => {
    assert.equal(v.valid, true);
    assert.equal(v.discount_cents, Math.round(a.accommodationCents * 0.1));   // old formula
    assert.equal(c.totalCents, a.accommodationCents - Math.round(a.accommodationCents * 0.1) + 3900);
  });
  // without dates verify-discount still answers as before
  CODE_ROW = { ...XMAS, stay_from: null, stay_to: null };
  const old = await post(verify, { code: "XMAS20", apartment: "cala" });
  assert.equal(old.valid, true); assert.equal(old.discount_type, "percent"); assert.equal(old.discount_value, 20);
  assert.equal(old.exclusive, false);
  console.log("✓ 6b. verify-discount without dates (old pages): valid, discount_type/discount_value as before, exclusive=false");

  // 7. "exclusive" always present: without dates, null column, not found / inactive
  CODE_ROW = { ...XMAS, exclusive: true };
  assert.equal((await post(verify, { code: "XMAS20", apartment: "cala" })).exclusive, true);
  CODE_ROW = { ...XMAS, exclusive: null };
  assert.equal((await post(verify, { code: "XMAS20", apartment: "cala" })).exclusive, false);
  assert.equal((await post(verify, { code: "XMAS20", apartment: "cala", checkIn: "2026-12-22", checkOut: "2026-12-25" })).exclusive, false);
  CODE_ROW = { ...XMAS, exclusive: true, active: false };
  const inactive = await post(verify, { code: "XMAS20", apartment: "cala" });
  assert.equal(inactive.debug, "inactive"); assert.equal(inactive.exclusive, true);
  CODE_ROW = null;
  const missing = await post(verify, { code: "NOPE", apartment: "cala" });
  assert.equal(missing.debug, "not_found"); assert.equal(missing.exclusive, false);
  console.log("✓ 7. exclusive always a boolean: true/null→false, with and without dates, inactive, not found");

  console.log("\nAll checks passed.");
})().catch((e) => { console.error("✗", e); process.exit(1); });
