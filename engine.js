'use strict';
/* ============================================================================
 * THE SOUTHERN LEDGER — Macroeconomic Engine
 * ----------------------------------------------------------------------------
 * Pure functions. Given a team's opening state + their policy decisions + the
 * round's shock, produce the closing state, a full audit trail of every
 * contribution, and the scoring breakdown.
 *
 * Structure of a round:
 *   1. Trade volume   <- tariff flight x shock blockade
 *   2. Real growth    <- monetary + fiscal + confidence + shock
 *   3. Inflation      <- expectations + output gap - rates + tariff + scarcity
 *   4. Approval       <- tithe + prices + growth + bread + conscription
 *   5. Treasury       <- tithe revenue + customs - spending - Iron Bank interest
 *   6. Stocks         <- grain and fleet accumulate/decay
 *   7. Readiness      <- war preparedness (Round 3)
 *   8. Score          <- five weighted pillars
 * ========================================================================== */

const CONFIG = require('./config.js');

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const r1 = (v) => Math.round(v * 10) / 10;
const r2 = (v) => Math.round(v * 100) / 100;

/** Default lever positions (used for teams that never submitted). */
function defaultDecisions(round) {
  const d = {};
  for (const [k, L] of Object.entries(CONFIG.levers)) {
    d[k] = L.rounds.includes(round) ? L.neutral : L.neutral;
  }
  return d;
}

/** Clamp + snap submitted decisions to legal lever values for the round. */
function sanitizeDecisions(raw, round) {
  const out = defaultDecisions(round);
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, L] of Object.entries(CONFIG.levers)) {
    if (!L.rounds.includes(round)) { out[k] = L.neutral; continue; }
    const v = Number(raw[k]);
    if (!Number.isFinite(v)) continue;
    out[k] = clamp(Math.round(v / L.step) * L.step, L.min, L.max);
  }
  return out;
}

function freshState() {
  return { ...CONFIG.start };
}

/* -------------------------------------------------------------------------
 * The round simulation.
 * state: opening state, d: sanitized decisions, shock: CONFIG.shocks[round]
 * ---------------------------------------------------------------------- */
function simulateRound(state, d, shock, round) {
  const G = CONFIG.growth, I = CONFIG.inflation, A = CONFIG.approval;
  const F = CONFIG.fiscal, S = CONFIG.stocks, R = CONFIG.readiness, L = CONFIG.levers;

  const dRate   = d.rate   - L.rate.neutral;
  const dTax    = d.tax    - L.tax.neutral;
  const dTariff = d.tariff - L.tariff.neutral;
  const dSpend  = d.spend  - L.spend.neutral;

  const milGold   = d.spend * (d.milShare / 100);
  const civilGold = d.spend - milGold;

  const trail = { growth: [], inflation: [], approval: [], treasury: [] };
  const add = (arr, label, value) => { if (Math.abs(value) > 0.001) arr.push({ label, value: r2(value) }); };

  /* --- 1. Trade volume through the port ------------------------------- */
  const flight = 1 - F.tariffFlight * Math.pow(d.tariff / 100, F.tariffCurve);
  const tradeVolume = Math.max(0, state.gdp * F.tradeShare * flight * shock.tradeMult);

  /* --- 2. Real growth --------------------------------------------------- */
  const cRate   = G.rate * dRate;
  const cTax    = G.tax * dTax;
  const cTariff = G.tariff * dTariff;
  const cSpend  = G.spend * dSpend;
  const cDebt   = G.debtDrag * state.debt;
  const cConf   = G.approval * (state.approval - 50);
  const cDraft  = G.draft * d.draft;
  const cInfl   = G.inflationBite * Math.max(0, state.inflation - 6);
  const cShockG = shock.growth;

  let growth = G.potential + cRate + cTax + cTariff + cSpend + cDebt + cConf + cDraft + cInfl + cShockG;
  growth = clamp(growth, -G.maxSwing, G.maxSwing);

  add(trail.growth, 'Potential growth', G.potential);
  add(trail.growth, 'Credit rate', cRate);
  add(trail.growth, 'Population tithe', cTax);
  add(trail.growth, 'Customs tariff', cTariff);
  add(trail.growth, 'Public spending', cSpend);
  add(trail.growth, 'Iron Bank debt drag', cDebt);
  add(trail.growth, 'Citizen confidence', cConf);
  add(trail.growth, 'Conscription of labour', cDraft);
  add(trail.growth, 'High-inflation drag', cInfl);
  add(trail.growth, 'Scenario: ' + shock.name, cShockG);

  const gdp = Math.max(20, state.gdp * (1 + growth / 100));

  /* --- 3. Inflation ----------------------------------------------------- */
  const foodGapI = Math.max(0, 60 - state.food);
  const iPers   = I.persistence * state.inflation;
  const iAnchor = (1 - I.persistence) * I.anchor;
  const iGap    = I.gap * (growth - G.potential);
  const iRate   = I.rate * dRate;
  const iTariff = I.tariff * dTariff;
  const iSpend  = I.spend * dSpend;
  const iFood   = I.foodShort * foodGapI;
  const iShock  = shock.inflation;

  let inflation = clamp(iPers + iAnchor + iGap + iRate + iTariff + iSpend + iFood + iShock, I.floor, I.ceiling);

  add(trail.inflation, 'Carried expectations', iPers);
  add(trail.inflation, 'Anchor pull', iAnchor);
  add(trail.inflation, 'Output gap', iGap);
  add(trail.inflation, 'Credit rate stance', iRate);
  add(trail.inflation, 'Tariff pass-through', iTariff);
  add(trail.inflation, 'Demand from spending', iSpend);
  add(trail.inflation, 'Grain scarcity', iFood);
  add(trail.inflation, 'Scenario: ' + shock.name, iShock);

  /* --- 4. Stocks: grain and fleet --------------------------------------- */
  const food = clamp(
    state.food * S.foodDecay + S.foodBase + S.foodPerCivil * civilGold
      - S.foodPerDraft * d.draft + shock.food, 0, 100);

  const fleet = clamp(
    state.fleet * S.fleetDecay + S.fleetBase + S.fleetPerMil * milGold, 0, 100);

  /* --- 5. Citizen approval ---------------------------------------------- */
  const inflExcess = Math.max(0, Math.abs(inflation - I.anchor) - A.inflationBand);
  const foodGapA   = Math.max(0, 55 - food);
  const aPers  = A.persistence * state.approval;
  const aBase  = (1 - A.persistence) * A.baseline;
  const aTax   = A.tax * dTax;
  const aInfl  = A.inflationPain * inflExcess;
  const aGrow  = A.growth * growth;
  const aCivil = A.civilSpend * civilGold;
  const aFood  = A.foodShort * foodGapA;
  const aDraft = A.draft * d.draft;

  const approval = clamp(aPers + aBase + aTax + aInfl + aGrow + aCivil + aFood + aDraft, 0, 100);

  add(trail.approval, 'Carried mood', aPers);
  add(trail.approval, 'Baseline pull', aBase);
  add(trail.approval, 'Tithe burden', aTax);
  add(trail.approval, 'Cost of living', aInfl);
  add(trail.approval, 'Prosperity', aGrow);
  add(trail.approval, 'Public works', aCivil);
  add(trail.approval, 'Bread shortage', aFood);
  add(trail.approval, 'Sons taken to war', aDraft);

  /* --- 6. Treasury and the Iron Bank ------------------------------------ */
  const titheRevenue  = state.gdp * (d.tax / 100) * F.taxYield;
  const customsRevenue= tradeVolume * (d.tariff / 100) * F.tariffYield;
  const interestRate  = state.debt > F.panicThreshold ? F.ironBankPanic : F.ironBankRate;
  const interest      = state.debt * interestRate;
  const warCost       = shock.warCost;
  const revenue       = titheRevenue + customsRevenue;
  const outlay        = d.spend + interest + warCost;

  let treasury = state.treasury + revenue - outlay;
  let debt = state.debt;
  let newBorrowing = 0;
  if (treasury < 0) { newBorrowing = -treasury; debt += newBorrowing; treasury = 0; }
  else if (debt > 0) {                       // surplus auto-repays the Iron Bank
    const repay = Math.min(debt, treasury * 0.5);
    debt -= repay; treasury -= repay;
    add(trail.treasury, 'Debt repayment', -repay);
  }

  add(trail.treasury, 'Tithe revenue', titheRevenue);
  add(trail.treasury, 'Customs revenue', customsRevenue);
  add(trail.treasury, 'Public spending', -d.spend);
  add(trail.treasury, 'Iron Bank interest', -interest);
  add(trail.treasury, 'War levy', -warCost);
  add(trail.treasury, 'New borrowing', newBorrowing);

  /* --- 7. War preparedness ---------------------------------------------- */
  let readiness = clamp(
    R.fleet * fleet + R.food * food + R.draft * d.draft + R.milGold * milGold, 0, 100);
  if (treasury < R.treasuryFloor) readiness = Math.min(readiness, R.brokeCap);

  const next = {
    gdp: r2(gdp), treasury: r2(treasury), debt: r2(debt), inflation: r2(inflation),
    approval: r2(approval), food: r2(food), fleet: r2(fleet), readiness: r2(readiness),
  };

  const detail = {
    growth: r2(growth), tradeVolume: r2(tradeVolume), titheRevenue: r2(titheRevenue),
    customsRevenue: r2(customsRevenue), interest: r2(interest), warCost: r2(warCost),
    newBorrowing: r2(newBorrowing), milGold: r2(milGold), civilGold: r2(civilGold),
    merchantFlight: r2((1 - flight) * 100), trail,
  };

  return { next, detail };
}

/* -------------------------------------------------------------------------
 * Composite scoring across the five pillars.
 * ---------------------------------------------------------------------- */
function scoreState(state, round) {
  const S = CONFIG.scoring;
  const W = round >= CONFIG.game.rounds ? S.weights : S.weightsPreWar;

  const growth = clamp((state.gdp - S.gdpFloor) / (S.gdpCeil - S.gdpFloor) * 100, 0, 100);
  const approval = clamp(state.approval, 0, 100);
  const fiscal = clamp(
    S.fiscalBase + S.treasuryCredit * Math.min(state.treasury, S.treasuryCap)
      - S.debtPenalty * state.debt, 0, 100);
  const inflation = clamp(
    100 - S.inflSlope * Math.max(0, Math.abs(state.inflation - S.inflTarget) - S.inflBand), 0, 100);
  const readiness = clamp(state.readiness, 0, 100);

  const pillars = { growth, approval, fiscal, inflation, readiness };
  let composite = 0;
  for (const k of Object.keys(W)) composite += W[k] * pillars[k];

  const unrest = state.approval < CONFIG.approval.unrestFloor;
  if (unrest) composite *= CONFIG.approval.unrestPenalty;

  return {
    pillars: Object.fromEntries(Object.entries(pillars).map(([k, v]) => [k, r1(v)])),
    weights: W, unrest, composite: r2(clamp(composite, 0, 100)),
  };
}

module.exports = { CONFIG, freshState, defaultDecisions, sanitizeDecisions, simulateRound, scoreState, clamp };
