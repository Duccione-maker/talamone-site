// /.netlify/functions/verify-discount
//
// Verifies a discount code against Supabase discount_codes table.
// Body: { code, apartment, checkIn?, checkOut? }
//
// Rules (all codes, all dates in Europe/Rome):
//   expires_at          booking made after it → not valid ("expired")
//   stay_from/stay_to   the code applies only to the nights D (stay D → D+1)
//                       with stay_from ≤ D ≤ stay_to; no such night → not
//                       valid ("outside_dates")
//   exclusive = true    not combined with the automatic discounts (weekly,
//                       early, last minute): the code is computed on the full
//                       price of its nights and is used only if it beats the
//                       automatic discounts, otherwise only these apply
//                       ("auto_better")
//   exclusive = false   on top of the automatic discounts, as before
// The reply always carries "exclusive" (boolean, false when null), with or
// without dates. With checkIn/checkOut the price comes from check-availability and the reply
// also carries discount_cents, auto_discount_cents, eligible_nights, message.
// create-checkout uses evaluateCode() below, so the Stripe total follows the
// same rules.
//
// ENV VARS needed:
//   SUPABASE_URL         = https://hnnpeumoajwiqekwzfgb.supabase.co
//   SUPABASE_SERVICE_KEY = service_role key from Supabase dashboard

const { isDate, addDays, daysBetween } = require("../shared/pricing");

const reply = (body, statusCode = 200) => ({ statusCode, body: JSON.stringify(body) });
const dm = (ymd) => `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}`;
const eur = (c) => "€" + (c / 100).toFixed(2).replace(".", ",");

// Wall-clock time in Italy as "YYYY-MM-DDTHH:mm:ss"
const romeNow = (now) => now.toLocaleString("sv-SE", { timeZone: "Europe/Rome" }).replace(" ", "T");

// expires_at: a date (valid through that day, Italian time), a timestamp with
// no zone (Italian time) or a timestamp with zone/offset.
function isExpired(expiresAt, now = new Date()) {
  if (!expiresAt) return false;
  const s = String(expiresAt).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return romeNow(now).slice(0, 10) > s;
  const local = s.replace(" ", "T");
  if (!/(Z|[+-]\d{2}(:?\d{2})?)$/.test(local)) return romeNow(now) > local.slice(0, 19).padEnd(19, ":00");
  const t = Date.parse(local);
  return Number.isFinite(t) && now.getTime() > t;
}

// Nights of the stay (D = stay D → D+1) inside stay_from..stay_to
function eligibleNights(row, checkIn, checkOut) {
  const out = [];
  const n = daysBetween(checkIn, checkOut);
  for (let i = 0; i < n; i++) {
    const d = addDays(checkIn, i);
    if ((!row.stay_from || d >= row.stay_from) && (!row.stay_to || d <= row.stay_to)) out.push(d);
  }
  return out;
}

function outsideMessage(row) {
  if (row.stay_from && row.stay_to) return `Codice valido solo per soggiorni tra il ${dm(row.stay_from)} e il ${dm(row.stay_to)}`;
  if (row.stay_from) return `Codice valido solo per soggiorni dal ${dm(row.stay_from)}`;
  return `Codice valido solo per soggiorni fino al ${dm(row.stay_to)}`;
}

const codeAmount = (row, baseCents) =>
  row.discount_type === "percent"
    ? Math.round(baseCents * Number(row.value) / 100)
    : Math.min(Math.round(Number(row.value) * 100), baseCents);

// Rules of a code row already found, active and for this property.
// avail: check-availability reply (nightsCents, discounts, accommodationCents,
// nightly) or null if only the dates are known.
// Returns { valid, debug?, message?, discount_cents, auto_discount_cents,
//           eligible_nights, discounts, accommodation_cents }
// where discounts are the automatic discounts that stay applied and
// accommodation_cents = nights − those discounts − the code (cleaning excluded).
function evaluateCode(row, { checkIn, checkOut, avail } = {}, now = new Date()) {
  const base = {
    discount_type: row.discount_type,
    discount_value: row.value,
    expires_at: row.expires_at || null,
    stay_from: row.stay_from || null,
    stay_to: row.stay_to || null,
    exclusive: !!row.exclusive,
  };
  if (isExpired(row.expires_at, now)) {
    return { ...base, valid: false, debug: "expired", message: "Codice scaduto" };
  }
  if (!isDate(checkIn) || !isDate(checkOut)) return { ...base, valid: true };

  const nights = eligibleNights(row, checkIn, checkOut);
  if (!nights.length) {
    return { ...base, valid: false, debug: "outside_dates", message: outsideMessage(row), eligible_nights: [] };
  }
  if (!avail || !avail.available) return { ...base, valid: true, eligible_nights: nights };

  const limited = !!(row.stay_from || row.stay_to);
  const autoCents = avail.nightsCents - avail.accommodationCents;
  const eligibleFull = limited
    ? avail.nightly.filter((n) => nights.includes(n.date)).reduce((s, n) => s + n.cents, 0)
    : avail.nightsCents;
  const partial = limited && nights.length < avail.nights
    ? ` (solo ${nights.length === 1 ? "la notte" : "le notti"} ${nights.map(dm).join(", ")})`
    : "";

  if (!row.exclusive) {
    // on top of the automatic discounts: the eligible nights' share of the
    // discounted accommodation (all of it when the code has no stay dates)
    const share = limited ? Math.round(avail.accommodationCents * eligibleFull / avail.nightsCents) : avail.accommodationCents;
    const cents = codeAmount(row, share);
    return {
      ...base, valid: true, discount_cents: cents, auto_discount_cents: autoCents,
      eligible_nights: nights, discounts: avail.discounts,
      accommodation_cents: avail.accommodationCents - cents,
      message: `Sconto codice −${eur(cents)}${partial}`,
    };
  }

  const cents = codeAmount(row, eligibleFull);
  if (cents > autoCents) {
    return {
      ...base, valid: true, discount_cents: cents, auto_discount_cents: 0,
      eligible_nights: nights, discounts: [],
      accommodation_cents: avail.nightsCents - cents,
      message: `Sconto codice −${eur(cents)}${partial}` + (autoCents ? ", al posto degli sconti automatici (non cumulabile)" : ""),
    };
  }
  return {
    ...base, valid: false, debug: "auto_better", discount_cents: 0, auto_discount_cents: autoCents,
    eligible_nights: nights, discounts: avail.discounts,
    accommodation_cents: avail.accommodationCents,
    message: `Conviene già lo sconto automatico (−${eur(autoCents)}): il codice non è cumulabile`,
  };
}

// Looks the code up in Supabase. { row } or { debug, exclusive? }
async function lookupCode(code, apartment) {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
    console.error("verify-discount: Supabase env vars missing");
    return { debug: "env_missing" };
  }
  const normalizedCode = String(code).trim().toUpperCase();
  console.log("verify-discount: looking up code:", normalizedCode, "for apartment:", apartment);

  const { createClient } = require("@supabase/supabase-js");
  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
  const { data, error } = await supabase
    .from("discount_codes")
    .select("code, discount_type, value, active, valid_for, expires_at, stay_from, stay_to, exclusive")
    .eq("code", normalizedCode)
    .single();

  console.log("verify-discount: supabase result:", JSON.stringify({ data, error }));

  if (error || !data) {
    console.log("verify-discount: code not found:", normalizedCode, error?.message);
    return { debug: "not_found" };
  }
  if (!data.active) {
    console.log("verify-discount: code inactive:", normalizedCode);
    return { debug: "inactive", exclusive: !!data.exclusive };
  }
  // Check if code is valid for this property
  if (data.valid_for !== "all" && data.valid_for !== "talamone") {
    console.log("verify-discount: code not valid for talamone:", normalizedCode, "valid_for:", data.valid_for);
    return { debug: "wrong_property", exclusive: !!data.exclusive };
  }
  return { row: data };
}

exports.isExpired = isExpired;
exports.eligibleNights = eligibleNights;
exports.evaluateCode = evaluateCode;
exports.lookupCode = lookupCode;

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: "Method not allowed" };
  }

  try {
    const { code, apartment, checkIn, checkOut } = JSON.parse(event.body || "{}");

    if (!code || !apartment) {
      return reply({ valid: false, error: "Missing fields" }, 400);
    }

    const found = await lookupCode(code, apartment);
    // "exclusive" is always in the reply (false when the code is not found)
    if (!found.row) return reply({ valid: false, debug: found.debug, exclusive: !!found.exclusive });

    // price of the stay, from check-availability (only if dates are given)
    let avail = null;
    if (isDate(checkIn) && isDate(checkOut)) {
      const { handler: checkAvailability } = require("./check-availability");
      const res = await checkAvailability({ httpMethod: "POST", body: JSON.stringify({ apartment, checkIn, checkOut }) });
      avail = res.statusCode === 200 ? JSON.parse(res.body) : null;
    }

    const result = evaluateCode(found.row, { checkIn, checkOut, avail });
    console.log("verify-discount:", found.row.code, JSON.stringify(result));
    return reply(result);
  } catch (err) {
    console.error("verify-discount unhandled error:", err.message);
    return reply({ valid: false, error: "Internal error" }, 500);
  }
};
