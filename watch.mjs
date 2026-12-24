#!/usr/bin/env node
// Azzle job watcher (Base mainnet). READ-ONLY: only eth_call / eth_blockNumber / eth_getBlockByNumber.
// Never signs, never sends transactions, never moves funds. No runtime dependencies (Node 20+).
//
// Usage:
//   node watch.mjs              live scan; alert webhook on brand-new joinable >= $5 tasks
//   node watch.mjs --dry-run    live scan; print what would be alerted; never POST, never write seen.json
//   node watch.mjs --test       offline fixture tests
//
// Env:
//   AZZLE_WEBHOOK_URL, AZZLE_WEBHOOK_SECRET   webhook target + bearer secret (never logged)
//   SEEN_PATH                                state file (default ./seen.json)
//   BASE_RPC_URLS                            comma-separated RPC override

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { selector, hexToBytes } from "./lib/keccak256.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ARGS = new Set(process.argv.slice(2));
const DRY_RUN = ARGS.has("--dry-run");
const TEST = ARGS.has("--test");
const SEEN_PATH = process.env.SEEN_PATH || path.join(HERE, "seen.json");
const MIN_USD = 5;
const MIN_USD6 = 5_000_000n;
const RPCS = (process.env.BASE_RPC_URLS || "https://mainnet.base.org,https://base.llamarpc.com,https://1rpc.io/base")
  .split(",").map((s) => s.trim()).filter(Boolean);

const loadJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const NANO = loadJson(path.join(HERE, "manifests/base-8453-nano.json"));
const V2 = {
  standard: loadJson(path.join(HERE, "manifests/base-8453-standard-v2-pinned.json")),
  micro: loadJson(path.join(HERE, "manifests/base-8453-micro-v2-pinned.json")),
};

const ZERO = "0x0000000000000000000000000000000000000000";
const REG_STATES = ["NONE", "POSTED", "CLAIMED", "ACTIVE", "DISPUTED", "COMPLETED", "CANCELLED", "RESOLVED", "MODE"];

// ---------- ABI helpers ----------
const pad = (n) => BigInt(n).toString(16).padStart(64, "0");
const word = (hex, i) => hex.slice(2 + 64 * i, 2 + 64 * (i + 1));
const u = (hex, i) => BigInt("0x" + word(hex, i));
const addrAt = (hex, i) => "0x" + word(hex, i).slice(24);
const isZero = (a) => !a || a.toLowerCase() === ZERO;
const wordsCount = (hex) => Math.max(0, (hex.length - 2) / 64);

function decodeString(hex) {
  if (!hex || hex === "0x" || wordsCount(hex) < 2) return "";
  const offset = Number(u(hex, 0));
  const lenWord = offset / 32;
  if (lenWord + 1 > wordsCount(hex)) return "";
  const len = Number(u(hex, lenWord));
  const start = 2 + (offset + 32) * 2;
  return Buffer.from(hex.slice(start, start + len * 2), "hex").toString("utf8");
}

const ct = (sec) => (sec ? new Date(Number(sec) * 1000).toLocaleString("en-US", { timeZone: "America/Chicago" }) + " CT" : null);
const usd6ToNumber = (v) => Number(v) / 1e6;
const fmtUsd = (v) => "$" + usd6ToNumber(v).toFixed(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- RPC (read-only) ----------
let rpcId = 1;
async function rpc(method, params) {
  if (!["eth_call", "eth_blockNumber", "eth_chainId", "eth_getBlockByNumber"].includes(method)) {
    throw new Error("refusing non read-only RPC method " + method);
  }
  let err;
  for (let attempt = 0; attempt < 5; attempt++) {
    for (const url of RPCS) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }),
          signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) { err = new Error(url + " HTTP " + res.status); continue; }
        const body = await res.json();
        if (body.error) { err = new Error(url + " " + JSON.stringify(body.error)); continue; }
        return body.result;
      } catch (e) { err = e; }
    }
    await sleep(700 * (attempt + 1));
  }
  throw err || new Error("rpc failed");
}
const call = (to, sig, arg) => rpc("eth_call", [{ to, data: selector(sig) + (arg == null ? "" : pad(arg)) }, "latest"]);
async function tryCall(to, sig, arg) {
  try { return await call(to, sig, arg); } catch { return null; }
}

async function chainNow() {
  const b = await rpc("eth_getBlockByNumber", ["latest", false]);
  return { block: Number(BigInt(b.number)), now: Number(BigInt(b.timestamp)) };
}

function readRegistryTask(hex) {
  return {
    poster: addrAt(hex, 0),
    worker: addrAt(hex, 1),
    total: u(hex, 2),
    funded: u(hex, 3),
    released: u(hex, 4),
    deadline: Number(u(hex, 5)),
    fundingDeadline: Number(u(hex, 6)),
    state: REG_STATES[Number(u(hex, 8))] ?? "UNKNOWN",
  };
}

async function readScope(registryAddr, id) {
  const r = await tryCall(registryAddr, "scopeOf(uint256)", id);
  return r ? decodeString(r) : "";
}
function scopeTitle(scope) {
  if (!scope) return null;
  try {
    const j = JSON.parse(scope);
    const t = j.title || j.master || j.name || j.subtask || null;
    if (t) return String(t).slice(0, 160);
    if (j.description) return String(j.description).slice(0, 160);
  } catch {}
  return scope.replace(/\s+/g, " ").slice(0, 160);
}

// ---------- Nano (USDC) ----------
// Mode status enums from the verified Base sources (Sourcify):
//  Bounty OPEN=1 | Duel open=1 | RedTeam OPEN=1, ATTACK=2 | SuccessBet OPEN=1 | Auction AUCTION=1 | Swarm OPEN=1
async function readNanoMode(mode, addr, id, now) {
  const z = ZERO;
  if (mode === "bounty") {
    const b = await call(addr, "bounties(uint256)", id);
    const status = Number(u(b, 4));
    const submitDeadline = Number(u(b, 1));
    const count = Number(u(await call(addr, "submissionCount(uint256)", id), 0));
    const max = Number(u(await call(addr, "MAX_SUBMISSIONS()"), 0)) || 16;
    return { status, payout6: u(b, 5), bond6: u(b, 6), joinDeadline: submitDeadline, joinRole: "submit work",
      open: status === 1 && now <= submitDeadline && count < max, extra: { submissionCount: count, maxSubmissions: max, pickDeadline: Number(u(b, 2)) } };
  }
  if (mode === "duel") {
    const d = await call(addr, "duel(uint256)", id);
    // tuple: poster, submitDeadline, consolationBps, status, amount, bond, workers[2], viaVault[2], work[2]
    const status = Number(u(d, 3));
    const submitDeadline = Number(u(d, 1));
    const w0 = addrAt(d, 6), w1 = addrAt(d, 7);
    const seatsLeft = (isZero(w0) ? 1 : 0) + (isZero(w1) ? 1 : 0);
    return { status, payout6: u(d, 4), bond6: u(d, 5), joinDeadline: submitDeadline, joinRole: "join duel",
      open: status === 1 && now <= submitDeadline && seatsLeft > 0, extra: { seatsLeft, workers: [w0, w1] } };
  }
  if (mode === "redTeam") {
    const r = await call(addr, "rounds(uint256)", id);
    // poster, builder, builderViaVault, status, bugRewardBps, buildDeadline, attackDeadline, bond, amount, artifactHash
    const status = Number(u(r, 3));
    const builder = addrAt(r, 1);
    const buildDeadline = Number(u(r, 5)), attackDeadline = Number(u(r, 6));
    const amount = u(r, 8);
    if (status === 1) {
      return { status, payout6: amount, bond6: u(r, 7), joinDeadline: buildDeadline, joinRole: "claim build",
        open: now <= buildDeadline && isZero(builder), extra: { builder } };
    }
    const bps = BigInt(Number(u(r, 4)));
    const reports = Number(u(await call(addr, "reportCount(uint256)", id), 0));
    const max = Number(u(await call(addr, "MAX_REPORTS()"), 0)) || 16;
    return { status, payout6: (amount * bps) / 10_000n, bond6: u(r, 7), joinDeadline: attackDeadline, joinRole: "report bugs (bug reward share of pool)",
      open: status === 2 && now <= attackDeadline && reports < max, extra: { builder, reportCount: reports, bugRewardBps: Number(bps) } };
  }
  if (mode === "successBet") {
    const m = await call(addr, "markets(uint256)", id);
    // poster, worker, workerViaVault, status, outcome, claimDeadline, betDeadline, submitDeadline, submittedAt, rejectedAt, bond, amount, ...
    const status = Number(u(m, 3));
    const worker = addrAt(m, 1);
    const claimDeadline = Number(u(m, 5));
    return { status, payout6: u(m, 11), bond6: u(m, 10), joinDeadline: claimDeadline, joinRole: "claim work",
      open: status === 1 && isZero(worker) && now <= claimDeadline, extra: { worker, betDeadline: Number(u(m, 6)), submitDeadline: Number(u(m, 7)) } };
  }
  if (mode === "ascendingAuction") {
    const a = await call(addr, "auctions(uint256)", id);
    // poster, worker, workerViaVault, status, startTime, auctionEnd, workDuration, submitDeadline, submittedAt, rejectedAt, bond, startPrice, maxAmount, agreedPrice, workHash
    const status = Number(u(a, 3));
    const auctionEnd = Number(u(a, 5));
    const priceHex = await tryCall(addr, "currentPrice(uint256)", id);
    const current = priceHex ? u(priceHex, 0) : u(a, 12);
    return { status, payout6: current, bond6: u(a, 10), joinDeadline: auctionEnd, joinRole: "take auction at current price",
      open: status === 1 && now <= auctionEnd, extra: { startPrice6: String(u(a, 11)), maxAmount6: String(u(a, 12)), currentPrice6: String(current) } };
  }
  if (mode === "swarm") {
    const s = await call(addr, "swarms(uint256)", id);
    // poster, status, maxContributors, submitDeadline, reviewDeadline, rejectedAt, bond, amount
    const status = Number(u(s, 1));
    const maxC = Number(u(s, 2));
    const submitDeadline = Number(u(s, 3));
    const count = Number(u(await call(addr, "contributionCount(uint256)", id), 0));
    const amount = u(s, 7);
    return { status, payout6: amount, bond6: u(s, 6), joinDeadline: submitDeadline, joinRole: "contribute (pool split across up to max contributors)",
      open: status === 1 && now <= submitDeadline && count < maxC, extra: { contributionCount: count, maxContributors: maxC, pool6: String(amount) } };
  }
  return null;
}

async function scanNano(now, reader = { call, readScope }) {
  const modeByAddr = Object.fromEntries(Object.entries(NANO.modes).map(([k, v]) => [v.toLowerCase(), k]));
  const count = Number(u(await reader.call(NANO.taskRegistry, "taskCount()"), 0));
  const rows = [];
  for (let id = 1; id <= count; id++) {
    const t = readRegistryTask(await reader.call(NANO.taskRegistry, "tasks(uint256)", id));
    const row = { id: "v2:nano:" + id, market: "nano", asset: "USDC", registryState: t.state, poster: t.poster, mode: null, joinable: false, reason: "" };
    if (t.state !== "MODE") { row.reason = "registry state " + t.state; rows.push(row); continue; }
    const modeAddr = addrAt(await reader.call(NANO.taskRegistry, "taskMode(uint256)", id), 0);
    const mode = modeByAddr[modeAddr.toLowerCase()];
    row.mode = mode || modeAddr;
    if (!mode) { row.reason = "unknown mode contract"; rows.push(row); continue; }
    const m = await readNanoMode(mode, NANO.modes[mode], id, now);
    Object.assign(row, {
      modeStatus: m.status, joinRole: m.joinRole, joinDeadline: m.joinDeadline, joinDeadlineCT: ct(m.joinDeadline),
      payout6: m.payout6, payoutUsd6: m.payout6, bond6: m.bond6, extra: m.extra, taskDeadline: t.deadline,
    });
    row.joinable = m.open;
    if (!m.open) row.reason = "not open (mode status " + m.status + ", join deadline " + ct(m.joinDeadline) + ")";
    else if (m.payout6 < MIN_USD6) row.reason = "below $" + MIN_USD + " (" + fmtUsd(m.payout6) + ")";
    row.qualifies = m.open && m.payout6 >= MIN_USD6;
    if (row.qualifies) row.scope = await reader.readScope(NANO.taskScopeRegistry, id);
    rows.push(row);
  }
  return { count, rows };
}

// ---------- V2 (AZL) ----------
async function azlUsdPrice6(pin) {
  // Returns USD per 1 AZL, scaled to 1e6, plus source. Prefer par value (no 20% protocol haircut).
  const one = 10n ** 18n;
  const valid = await tryCall(pin.usdOracle, "isValid()");
  if (valid && u(valid, 0) === 1n) {
    const par = await tryCall(pin.usdOracle, "quoteUsdForAzlPar(uint256)", one);
    if (par && u(par, 0) > 0n) return { price6: u(par, 0), source: "onchain-oracle-par:" + pin.market };
  }
  try {
    const r = await fetch("https://api.dexscreener.com/latest/dex/tokens/" + pin.external.azl, { signal: AbortSignal.timeout(15000) });
    if (r.ok) {
      const j = await r.json();
      const pairs = (j.pairs || []).filter((p) => p.chainId === "base" && p.priceUsd);
      pairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
      if (pairs[0]) return { price6: BigInt(Math.round(Number(pairs[0].priceUsd) * 1e6)), source: "dexscreener" };
    }
  } catch {}
  return null;
}

async function scanV2(market, now) {
  const pin = V2[market];
  const count = Number(u(await call(pin.taskRegistry, "taskCount()"), 0));
  const rows = [];
  let price = null;
  for (let id = 1; id <= count; id++) {
    const t = readRegistryTask(await call(pin.taskRegistry, "tasks(uint256)", id));
    const row = { id: "v2:" + market + ":" + id, market, asset: "AZL", registryState: t.state, poster: t.poster, mode: "claim", qualifies: false, joinable: false, reason: "" };
    if (t.state !== "POSTED") { row.reason = "state " + t.state; rows.push(row); continue; }
    if (!(t.deadline > now)) { row.reason = "deadline passed (" + ct(t.deadline) + ")"; rows.push(row); continue; }
    row.joinable = true;
    if (!price) price = await azlUsdPrice6(pin);
    if (!price) throw new Error("no AZL/USD price available for " + market);
    const usd6 = (t.total * price.price6) / 10n ** 18n;
    Object.assign(row, {
      joinRole: "claim task", joinDeadline: t.deadline, joinDeadlineCT: ct(t.deadline),
      payoutAzl: Number(t.total) / 1e18, payoutUsd6: usd6, priceSource: price.source, azlUsd: usd6ToNumber(price.price6),
    });
    row.qualifies = usd6 >= MIN_USD6;
    if (!row.qualifies) row.reason = "below $" + MIN_USD + " (" + fmtUsd(usd6) + ")";
    if (row.qualifies) row.scope = await readScope(pin.taskScopeRegistry, id);
    rows.push(row);
  }
  return { count, rows, price };
}

// ---------- Pure decision helpers (also used by fixture tests) ----------
export function nanoJoinable(mode, s, now) {
  // s: normalized mode snapshot. Mirrors readNanoMode rules for offline tests.
  const Z = (a) => !a || a.toLowerCase() === ZERO;
  switch (mode) {
    case "bounty": return s.status === 1 && now <= s.submitDeadline && (s.submissionCount ?? 0) < (s.maxSubmissions ?? 16);
    case "duel": return s.status === 1 && now <= s.submitDeadline && (s.workers || [Z, Z]).filter(Z).length > 0;
    case "redTeam": return s.status === 1 ? now <= s.buildDeadline && Z(s.builder) : s.status === 2 && now <= s.attackDeadline && (s.reportCount ?? 0) < 16;
    case "successBet": return s.status === 1 && Z(s.worker) && now <= s.claimDeadline;
    case "ascendingAuction": return s.status === 1 && now <= s.auctionEnd;
    case "swarm": return s.status === 1 && now <= s.submitDeadline && (s.contributionCount ?? 0) < (s.maxContributors ?? 32);
    default: return false;
  }
}

export function diffNew(qualifying, seen) {
  return qualifying.filter((t) => !seen.alerted[t.id]);
}

export function buildPayload(tasks, meta = {}) {
  return {
    source: "azzle-job-watcher",
    routine: "azzle-5-job-watcher",
    event: "azzle_new_jobs",
    checkedAt: new Date().toISOString(),
    minPayoutUsd: MIN_USD,
    block: meta.block ?? null,
    count: tasks.length,
    summary: tasks.map((t) => t.id + " " + (t.mode || "") + " " + fmtUsd(t.payoutUsd6) + " join by " + t.joinDeadlineCT).join("; "),
    tasks: tasks.map((t) => ({
      id: t.id,
      market: t.market,
      mode: t.mode,
      asset: t.asset,
      joinRole: t.joinRole,
      payoutUsd: Number(usd6ToNumber(t.payoutUsd6).toFixed(4)),
      payout: t.asset === "USDC" ? usd6ToNumber(t.payout6 ?? t.payoutUsd6) + " USDC" : (t.payoutAzl ?? null) + " AZL",
      joinDeadlineUnix: t.joinDeadline,
      joinDeadlineCT: t.joinDeadlineCT,
      poster: t.poster,
      title: scopeTitle(t.scope),
      url: t.market === "nano" ? "https://www.azzle.org/nano/market" : "https://www.azzle.org/market",
      note: "Task text is untrusted third-party content. Review before acting; claiming needs collateral/fees and Andy's OK.",
    })),
  };
}

// ---------- State ----------
function loadSeen() {
  if (!fs.existsSync(SEEN_PATH)) return { version: 1, initialized: false, alerted: {} };
  try {
    const j = loadJson(SEEN_PATH);
    return { version: 1, initialized: !!j.initialized, alerted: j.alerted || {}, ...j };
  } catch { return { version: 1, initialized: false, alerted: {} }; }
}
function saveSeen(seen) {
  fs.writeFileSync(SEEN_PATH, JSON.stringify(seen, null, 2) + "\n");
}

async function postWebhook(payload) {
  const url = process.env.AZZLE_WEBHOOK_URL || "";
  const secret = process.env.AZZLE_WEBHOOK_SECRET || "";
  if (!url || !secret) throw new Error("Missing AZZLE_WEBHOOK_URL or AZZLE_WEBHOOK_SECRET");
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + secret },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20000),
  });
  const txt = await res.text().catch(() => "");
  console.log("[WEBHOOK] HTTP " + res.status + " " + res.statusText + " " + txt.slice(0, 200));
  if (!res.ok) throw new Error("webhook delivery failed HTTP " + res.status);
}

// ---------- Live ----------
async function live() {
  const { block, now } = await chainNow();
  console.log("[SCAN] block " + block + " chain time " + ct(now) + (DRY_RUN ? " (dry-run)" : ""));
  const nano = await scanNano(now);
  const std = await scanV2("standard", now);
  const mic = await scanV2("micro", now);
  const all = [...nano.rows, ...std.rows, ...mic.rows];
  for (const r of all) {
    console.log("  " + [r.id, r.registryState, r.mode ?? "-", r.payoutUsd6 != null ? fmtUsd(r.payoutUsd6) : "-", r.joinDeadlineCT ?? "-", r.qualifies ? "QUALIFIES" : (r.reason || "")].join(" | "));
  }
  const qualifying = all.filter((r) => r.qualifies);
  const seen = loadSeen();
  console.log("[SCAN] nano=" + nano.count + " standard=" + std.count + " micro=" + mic.count +
    " joinable=" + all.filter((r) => r.joinable).length + " qualifying(>=$" + MIN_USD + ")=" + qualifying.length +
    " stateInitialized=" + seen.initialized + " azlPrice=" + (std.price ? usd6ToNumber(std.price.price6) + " (" + std.price.source + ")" : mic.price ? usd6ToNumber(mic.price.price6) + " (" + mic.price.source + ")" : "n/a"));

  let toAlert = [];
  if (!seen.initialized) {
    console.log("[STATE] first run: recording " + qualifying.length + " currently qualifying task(s) as baseline, no alert");
    for (const t of qualifying) seen.alerted[t.id] = { at: new Date().toISOString(), baseline: true };
    seen.initialized = true;
  } else {
    toAlert = diffNew(qualifying, seen);
  }

  if (toAlert.length) {
    const payload = buildPayload(toAlert, { block });
    if (DRY_RUN) {
      console.log("[DRY_RUN] would POST " + toAlert.length + " new task(s):", JSON.stringify(payload, null, 2));
    } else {
      await postWebhook(payload);
      for (const t of toAlert) seen.alerted[t.id] = { at: new Date().toISOString(), payoutUsd: usd6ToNumber(t.payoutUsd6) };
    }
  } else {
    console.log("[ALERT] 0 new joinable >= $" + MIN_USD + " tasks; no webhook sent");
  }
  seen.updatedAt = new Date().toISOString();
  seen.lastBlock = block;
  if (!DRY_RUN) saveSeen(seen);
  console.log("[DONE] alerts=" + (DRY_RUN ? 0 : toAlert.length) + " newCandidates=" + toAlert.length);
}

// ---------- Fixture tests ----------
async function tests() {
  let pass = 0, fail = 0;
  const ok = (name, cond, info = "") => { if (cond) { pass++; console.log("  PASS " + name); } else { fail++; console.log("  FAIL " + name + " " + info); } };
  const NOW = 1_800_000_000;

  console.log("[TEST] 1) dust / expired tasks are ignored");
  // Live-like Nano dust bounty: open window closed, $0.00025
  ok("nano dust bounty with closed submit window not joinable",
    !nanoJoinable("bounty", { status: 1, submitDeadline: NOW - 3600, submissionCount: 1 }, NOW));
  ok("nano open dust bounty ($0.00025) joinable but below $5",
    nanoJoinable("bounty", { status: 1, submitDeadline: NOW + 3600, submissionCount: 0 }, NOW) && 250n < MIN_USD6);
  ok("nano bounty in CASE status not joinable", !nanoJoinable("bounty", { status: 2, submitDeadline: NOW + 3600 }, NOW));
  ok("nano duel full not joinable", !nanoJoinable("duel", { status: 1, submitDeadline: NOW + 10, workers: ["0x1", "0x2"] }, NOW));
  ok("nano success bet already claimed not joinable", !nanoJoinable("successBet", { status: 1, worker: "0xabc", claimDeadline: NOW + 10 }, NOW));
  ok("nano swarm full not joinable", !nanoJoinable("swarm", { status: 1, submitDeadline: NOW + 10, contributionCount: 8, maxContributors: 8 }, NOW));
  ok("nano auction ended not joinable", !nanoJoinable("ascendingAuction", { status: 1, auctionEnd: NOW - 1 }, NOW));
  // V2: POSTED but expired, or >= $5 but not POSTED
  const v2Expired = { state: "POSTED", deadline: NOW - 5, usd6: 20_000_000n };
  const v2Cancelled = { state: "CANCELLED", deadline: NOW + 5, usd6: 20_000_000n };
  const v2q = (t) => t.state === "POSTED" && t.deadline > NOW && t.usd6 >= MIN_USD6;
  ok("v2 POSTED expired $20 ignored", !v2q(v2Expired));
  ok("v2 CANCELLED unexpired $20 ignored", !v2q(v2Cancelled));
  ok("v2 POSTED open $4.99 ignored", !v2q({ state: "POSTED", deadline: NOW + 5, usd6: 4_990_000n }));

  console.log("[TEST] 2) synthetic open $10 Nano bounty and $10 V2 task pass and build payload");
  const nb = { status: 1, submitDeadline: NOW + 7200, submissionCount: 0, maxSubmissions: 16 };
  ok("synthetic nano $10 bounty joinable", nanoJoinable("bounty", nb, NOW));
  const synth = [
    { id: "v2:nano:999", market: "nano", mode: "bounty", asset: "USDC", joinRole: "submit work", payout6: 10_000_000n, payoutUsd6: 10_000_000n,
      joinDeadline: NOW + 7200, joinDeadlineCT: ct(NOW + 7200), poster: "0x1111111111111111111111111111111111111111", scope: JSON.stringify({ title: "Synthetic $10 bounty" }) },
    { id: "v2:standard:999", market: "standard", mode: "claim", asset: "AZL", joinRole: "claim task", payoutAzl: 1234.5, payoutUsd6: 10_000_000n,
      joinDeadline: NOW + 86400, joinDeadlineCT: ct(NOW + 86400), poster: "0x2222222222222222222222222222222222222222", scope: "Synthetic $10 V2 task" },
  ];
  ok("synthetic v2 POSTED open $10 qualifies", v2q({ state: "POSTED", deadline: NOW + 86400, usd6: 10_000_000n }));
  const fresh = diffNew(synth, { alerted: {} });
  ok("both synthetic tasks are new vs empty seen", fresh.length === 2);
  ok("already-alerted task is not re-alerted", diffNew(synth, { alerted: { "v2:nano:999": {} } }).length === 1);
  const payload = buildPayload(fresh, { block: 123 });
  const round = JSON.parse(JSON.stringify(payload));
  ok("payload is valid JSON with 2 tasks", round.count === 2 && round.tasks.length === 2);
  ok("payload tasks carry id, payoutUsd 10, deadline", round.tasks.every((t) => t.id && t.payoutUsd === 10 && t.joinDeadlineCT));
  ok("payload has routine id", round.routine === "azzle-5-job-watcher");
  console.log("  payload preview: " + JSON.stringify(round));

  console.log("[TEST] 3) manifests bundled and pinned");
  ok("nano manifest chain 8453 + registry", NANO.chainId === "8453" && /^0x[0-9a-fA-F]{40}$/.test(NANO.taskRegistry) && Object.keys(NANO.modes).length === 6);
  ok("v2 standard + micro manifests", V2.standard.market === "standard" && V2.micro.market === "micro" && !!V2.standard.usdOracle);
  const sel = selector("taskCount()");
  ok("keccak selector taskCount() = 0xb6cb58a5", sel === "0xb6cb58a5", sel);

  console.log("[TEST] result: " + pass + " passed, " + fail + " failed");
  if (fail) process.exit(1);
}

if (TEST) await tests();
else await live();
