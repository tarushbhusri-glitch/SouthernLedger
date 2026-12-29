'use strict';
/* ============================================================================
 * THE SOUTHERN LEDGER — Engine Calibration
 * ----------------------------------------------------------------------------
 * EVERY tunable number lives in this file. Edit it, restart the server, re-run
 * a dry game. Nothing here requires touching engine.js or server.js.
 * ========================================================================== */

const CONFIG = {

  /* --- Game shape ------------------------------------------------------- */
  game: {
    title: 'The Southern Ledger',
    realm: 'The Southern Territory — House Martell of Sunspear',
    rounds: 3,
    decisionMinutes: 40,
    /* The admin password is NOT configured here. Set ADMIN_PASSWORD_HASH (an
     * argon2id hash, see scripts/hash-password.js) or ADMIN_PASSWORD in the
     * host's environment. See auth.js. */
  },

  /* --- Starting conditions (Round 1 opening balance sheet) --------------- */
  start: {
    gdp: 100.0,        // index, 100 = baseline regional output
    treasury: 200.0,   // million gold
    debt: 0.0,         // million gold owed to the Iron Bank
    inflation: 3.0,    // % annual
    approval: 70.0,    // 0-100 citizen approval
    food: 80.0,        // 0-100 grain & water stocks
    fleet: 50.0,       // 0-100 coastal fleet / border defence
    readiness: 0.0,    // 0-100 war preparedness (scored in R3)
  },

  /* --- Policy levers ---------------------------------------------------- */
  levers: {
    rate:    { min: 1,  max: 10, step: 0.5, neutral: 5,  label: 'Central Credit Rate',         unit: '%', rounds: [1,2,3] },
    tax:     { min: 5,  max: 50, step: 1,   neutral: 25, label: 'Population Tithe',            unit: '%', rounds: [1,2,3] },
    tariff:  { min: 0,  max: 50, step: 1,   neutral: 15, label: 'Port Customs Tariff',         unit: '%', rounds: [1,2,3] },
    spend:   { min: 10, max: 100,step: 1,   neutral: 45, label: 'Public & Military Spending',  unit: 'M', rounds: [1,2,3] },
    milShare:{ min: 0,  max: 100,step: 5,   neutral: 0,  label: 'Military Share of Spending',  unit: '%', rounds: [2,3] },
    draft:   { min: 0,  max: 40, step: 5,   neutral: 0,  label: 'Conscription of Farm Labour', unit: '%', rounds: [3] },
  },

  /* --- Real output (GDP) ------------------------------------------------ */
  growth: {
    potential:     3.0,     // baseline % growth at neutral settings, no shocks
    rate:         -0.45,    // % growth per point of credit rate above neutral
    tax:          -0.085,   // % growth per point of tithe above neutral
    tariff:       -0.050,   // % growth per point of tariff above neutral
    spend:         0.055,   // % growth per M gold above neutral
    debtDrag:     -0.0045,  // % growth per M of outstanding Iron Bank debt
    approval:      0.020,   // % growth per approval point above 50
    draft:        -0.075,   // % growth per point of farm labour conscripted
    inflationBite:-0.22,    // % growth per point of inflation above 6%
    maxSwing:     14.0,     // clamp on |growth| in a single round
  },

  /* --- Prices (expectations-augmented Phillips relation) ---------------- */
  inflation: {
    persistence: 0.55,
    anchor:      3.0,
    gap:         0.34,      // per point of growth above potential
    rate:       -0.30,      // per point of credit rate above neutral
    tariff:      0.052,     // imported-goods pass-through per point ABOVE neutral
    spend:       0.022,     // demand pressure per M above neutral
    foodShort:   0.075,     // per point of food stock below 60
    floor:      -3.0,
    ceiling:    28.0,
  },

  /* --- Citizen approval ------------------------------------------------- */
  approval: {
    persistence:   0.72,
    baseline:     62.0,
    tax:          -0.42,    // per point of tithe above neutral
    inflationBand: 1.5,     // pain bites only outside 3% +/- this band
    inflationPain:-2.40,    // per point of inflation outside the band
    growth:        1.55,    // per % of real growth
    civilSpend:    0.10,    // per M gold of NON-military spending
    foodShort:    -0.55,    // per point of food stock below 55
    draft:        -0.40,
    unrestFloor:  40.0,
    unrestPenalty: 0.85,    // composite multiplier when unrest triggers
  },

  /* --- Treasury, trade and debt ----------------------------------------- */
  fiscal: {
    taxYield:      2.20,    // gold per GDP point per tithe point
    tradeShare:    0.50,    // share of GDP moving through the port
    tariffYield:   4.00,    // gold per trade unit per tariff point
    tariffFlight:  0.92,    // merchant-fleet flight coefficient
    tariffCurve:   0.80,    // <1 = early hikes hurt volume disproportionately
    ironBankRate:  0.09,
    ironBankPanic: 0.14,    // applied once debt exceeds panicThreshold
    panicThreshold: 150,
  },

  /* --- Grain, water and the fleet --------------------------------------- */
  stocks: {
    foodDecay:    0.85,
    foodBase:     12.0,
    foodPerCivil: 0.25,     // per M gold of civil (irrigation) spending
    foodPerDraft: 0.35,     // stock loss per point of conscription
    fleetDecay:   0.85,
    fleetBase:     2.0,
    fleetPerMil:  0.50,     // per M gold of military spending
  },

  /* --- War preparedness (Round 3) --------------------------------------- */
  readiness: {
    fleet:   0.45,
    food:    0.25,
    draft:   0.90,
    milGold: 0.45,
    treasuryFloor: 20,      // below this treasury, readiness is capped
    brokeCap: 45,
  },

  /* --- Scoring ---------------------------------------------------------- */
  scoring: {
    weights:      { growth: 0.30, approval: 0.20, fiscal: 0.20, inflation: 0.20, readiness: 0.10 },
    weightsPreWar:{ growth: 0.35, approval: 0.22, fiscal: 0.21, inflation: 0.22, readiness: 0.00 },
    gdpFloor: 80, gdpCeil: 140,
    inflTarget: 3.0, inflBand: 1.0, inflSlope: 14.0,
    fiscalBase: 38.0,       // fiscal score with an empty (but debt-free) treasury
    treasuryCredit: 0.155,  // score points per M of reserves
    treasuryCap: 400,       // reserves beyond this earn nothing
    debtPenalty: 0.90,      // score points lost per M of Iron Bank debt
  },

  /* --- Scripted scenario shocks ----------------------------------------- */
  shocks: {
    1: {
      name: 'Peace & High Export Demand',
      headline: 'Sunspear is at peace. Foreign courts clamour for Dornish wine, citrus and textiles — export demand runs hot.',
      growth: +0.8, inflation: 0.0, tradeMult: 1.10, food: 0, warCost: 0,
    },
    2: {
      name: 'Drought & Pirate Blockade',
      headline: 'The interior bakes under a season-long drought, and corsairs out of the Stepstones have throttled the shipping lanes. Granaries fall; cargo does not arrive.',
      growth: -2.6, inflation: +2.2, tradeMult: 0.62, food: -32, warCost: 0,
    },
    3: {
      name: 'War Mobilisation',
      headline: 'War has come to Westeros. Enemy columns march on the marches. The host must be raised, fed and armed — this season, not the next.',
      growth: -3.4, inflation: +1.6, tradeMult: 0.48, food: -14, warCost: 18,
    },
  },
};

if (typeof module !== 'undefined') module.exports = CONFIG;
