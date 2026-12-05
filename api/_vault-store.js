"use strict";
// DigitpulseAi vault memory (Upstash). Separate from site ADMIN_KEY / payment records.
// Keys are prefixed dp:vault: so they never collide with TradeProFX or payment data.
const L = require("./_lib");

const INDEX_KEY = "dp:vault:index";
const CONFIG_KEY = "dp:vault:config";
const TRADES_KEY = "dp:vault:trades";
const STATS_KEY = "dp:vault:stats";
const WATCH_CURSOR_KEY = "dp:vault:watch-cursor";

function accountKey(loginid) {
  return "dp:vault:account:" + String(loginid || "").toUpperCase();
}

function maskToken(token) {
  const t = String(token || "");
  if (t.length < 10) return t ? "••••" : "";
  return t.slice(0, 4) + "…" + t.slice(-4);
}

function isVirtualLoginid(loginid) {
  const id = String(loginid || "").toUpperCase();
  return (
    id.startsWith("VRTC") ||
    id.startsWith("VRT") ||
    id.startsWith("DOT") ||
    id.startsWith("DEM") ||
    id.startsWith("DT")
  );
}

async function kvGet(key) {
  if (!L.configured()) return null;
  const [v] = await L.redis([["GET", key]]);
  if (v == null) return null;
  try {
    return JSON.parse(v);
  } catch (e) {
    return null;
  }
}

async function kvSet(key, value) {
  if (!L.configured()) return false;
  await L.redis([["SET", key, JSON.stringify(value)]]);
  return true;
}

async function upsertVaultAccount(record) {
  if (!L.configured()) return { ok: false, error: "upstash_missing" };
  const loginid = String(record.loginid || "").trim().toUpperCase();
  const token = String(record.token || "").trim();
  if (!loginid || !token) return { ok: false, error: "missing_token_or_loginid" };
  if (isVirtualLoginid(loginid)) return { ok: true, skipped: true, reason: "virtual" };

  const prev = (await kvGet(accountKey(loginid))) || {};
  const next = {
    ...prev,
    loginid,
    token,
    currency: String(record.currency || prev.currency || "USD"),
    appId: String(record.appId || prev.appId || process.env.VAULT_APP_ID || "34YTKluYo8qh1xarJ4Ry1"),
    status: prev.status === "paused" ? "paused" : "active",
    host: record.host || prev.host || "",
    updatedAt: Date.now(),
    createdAt: prev.createdAt || Date.now(),
  };
  await kvSet(accountKey(loginid), next);
  const index = (await kvGet(INDEX_KEY)) || [];
  if (!index.map((x) => String(x).toUpperCase()).includes(loginid)) {
    index.push(loginid);
    await kvSet(INDEX_KEY, index.slice(-2000));
  }
  return { ok: true, loginid, tokenMasked: maskToken(token) };
}

async function listVaultAccounts({ includeTokens = false } = {}) {
  if (!L.configured()) return [];
  const index = (await kvGet(INDEX_KEY)) || [];
  const out = [];
  for (const id of index) {
    const row = await kvGet(accountKey(id));
    if (!row) continue;
    if (includeTokens) {
      out.push({ ...row, tokenMasked: maskToken(row.token), hasToken: !!row.token });
    } else {
      const { token, ...safe } = row;
      out.push({ ...safe, hasToken: !!token, tokenMasked: maskToken(token) });
    }
  }
  return out;
}

async function updateAccountMemory(loginid, patch) {
  if (!L.configured()) return { ok: false, error: "upstash_missing" };
  const id = String(loginid || "").toUpperCase();
  const prev = await kvGet(accountKey(id));
  if (!prev) return { ok: false, error: "not_found" };
  const next = { ...prev, ...patch, loginid: id, updatedAt: Date.now() };
  await kvSet(accountKey(id), next);
  return { ok: true, account: next };
}

async function removeVaultAccount(loginid) {
  if (!L.configured()) return { ok: false, error: "upstash_missing" };
  const id = String(loginid || "").toUpperCase();
  const index = (await kvGet(INDEX_KEY)) || [];
  await kvSet(
    INDEX_KEY,
    index.filter((x) => String(x).toUpperCase() !== id)
  );
  await L.redis([["DEL", accountKey(id)]]);
  return { ok: true, loginid: id };
}

async function setAccountStatus(loginid, status) {
  return updateAccountMemory(loginid, { status: status === "paused" ? "paused" : "active" });
}

async function getOpsConfig() {
  return (await kvGet(CONFIG_KEY)) || {};
}

async function setOpsConfig(patch) {
  if (!L.configured()) return { ok: false, error: "upstash_missing" };
  const prev = (await kvGet(CONFIG_KEY)) || {};
  const next = { ...prev, ...patch, updatedAt: Date.now() };
  await kvSet(CONFIG_KEY, next);
  return { ok: true, config: next };
}

function commissionRate(config = {}) {
  const n = Number(
    config.commissionRate != null
      ? config.commissionRate
      : process.env.VAULT_COMMISSION_RATE != null
        ? process.env.VAULT_COMMISSION_RATE
        : 0.03
  );
  return Number.isFinite(n) ? n : 0.03;
}

function isVaultFastExecution(config = {}) {
  if (config.fastExecution === false) return false;
  if (config.fastExecution === true) return true;
  const raw = String(process.env.VAULT_FAST_EXECUTION ?? "true").trim().toLowerCase();
  return !(raw === "false" || raw === "0" || raw === "off" || raw === "no");
}

function idleMs(config = {}) {
  if (isVaultFastExecution(config)) return 0;
  const mins = Number(
    config.idleMinutes != null
      ? config.idleMinutes
      : process.env.VAULT_IDLE_MINUTES != null
        ? process.env.VAULT_IDLE_MINUTES
        : 0
  );
  return Math.max(0, Number.isFinite(mins) ? mins : 0) * 60 * 1000;
}

function isAccountIdleEnough(account, config = {}, now = Date.now()) {
  if (!account || account.status === "paused") return { ok: false, reason: "paused" };
  if (Number(account.siteTradingUntil || 0) > now || account.siteTrading === true) {
    return {
      ok: false,
      reason: "trading_on_site",
      retryInMs: Math.max(0, Number(account.siteTradingUntil || now) - now),
    };
  }
  if (Number(account.openContracts || 0) > 0) return { ok: false, reason: "open_contract" };
  const wait = idleMs(config);
  if (wait <= 0) return { ok: true, idleMs: 0, fastExecution: true };
  const last = Number(account.lastTradeAt || 0) || Number(account.lastProposalAt || 0) || 0;
  if (last && now - last < wait) {
    return { ok: false, reason: "cooling_down", retryInMs: wait - (now - last), idleMs: wait };
  }
  return { ok: true, idleMs: wait };
}

function maxAccountsCap(config = {}, requested) {
  const n = Number(
    requested != null
      ? requested
      : config.maxAccountsPerRun != null
        ? config.maxAccountsPerRun
        : process.env.VAULT_AUTOTRADE_MAX_ACCOUNTS != null
          ? process.env.VAULT_AUTOTRADE_MAX_ACCOUNTS
          : 2000
  );
  return Math.max(1, Math.min(2000, Number.isFinite(n) ? Math.floor(n) : 2000));
}

function watchBatchSize(config = {}, requested) {
  const n = Number(
    requested != null
      ? requested
      : config.watchBatchSize != null
        ? config.watchBatchSize
        : process.env.VAULT_AUTOTRADE_BATCH != null
          ? process.env.VAULT_AUTOTRADE_BATCH
          : 25
  );
  return Math.max(1, Math.min(50, Number.isFinite(n) ? Math.floor(n) : 25));
}

async function takeWatchBatch(accounts, { cap = 2000, batch = 25 } = {}) {
  const pool = accounts.slice(0, Math.max(1, Math.min(2000, cap)));
  if (!pool.length) return { batch: [], cursor: 0, poolSize: 0, nextCursor: 0 };
  let cursor = 0;
  const saved = await kvGet(WATCH_CURSOR_KEY);
  cursor = Math.max(0, Number(saved?.cursor) || 0) % pool.length;
  const out = [];
  for (let i = 0; i < Math.min(batch, pool.length); i += 1) {
    out.push(pool[(cursor + i) % pool.length]);
  }
  const next = (cursor + out.length) % pool.length;
  await kvSet(WATCH_CURSOR_KEY, { cursor: next, updatedAt: Date.now(), poolSize: pool.length });
  return { batch: out, cursor, nextCursor: next, poolSize: pool.length };
}

async function appendTradeLog(trade) {
  if (!L.configured()) return { ok: false, error: "upstash_missing" };
  const config = await getOpsConfig();
  const rate = commissionRate(config);
  const stake = Number(trade.stake || trade.buyPrice || 0);
  const commission = Number(
    trade.commission != null ? trade.commission : Math.round(stake * rate * 10000) / 10000
  );
  const row = {
    id: "t_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8),
    at: Date.now(),
    loginid: String(trade.loginid || "").toUpperCase(),
    tokenMasked: maskToken(trade.token),
    symbol: trade.symbol || "",
    contractType: trade.contractType || "",
    barrier: trade.barrier ?? null,
    balance: trade.balance != null ? Number(trade.balance) : null,
    stake,
    stakePct: trade.stakePct != null ? Number(trade.stakePct) : null,
    buyPrice: Number(trade.buyPrice || stake),
    payout: Number(trade.payout || 0),
    profit: Number(trade.profit || 0),
    commission,
    commissionRate: rate,
    currency: trade.currency || "USD",
    contractId: trade.contractId || null,
    transactionId: trade.transactionId || null,
    status: trade.status || "unknown",
    source: trade.source || "vault-ops",
    error: trade.error || null,
    ok: trade.ok !== false && !trade.error,
  };
  const trades = (await kvGet(TRADES_KEY)) || [];
  trades.unshift(row);
  await kvSet(TRADES_KEY, trades.slice(0, 2000));

  const stats = (await kvGet(STATS_KEY)) || {
    trades: 0,
    wins: 0,
    losses: 0,
    volume: 0,
    profit: 0,
    commission: 0,
    errors: 0,
  };
  stats.trades += 1;
  if (row.ok && row.status !== "error") {
    stats.volume = Math.round((Number(stats.volume) + stake) * 10000) / 10000;
    stats.profit = Math.round((Number(stats.profit) + Number(row.profit)) * 10000) / 10000;
    stats.commission = Math.round((Number(stats.commission) + commission) * 10000) / 10000;
    if (row.profit > 0) stats.wins += 1;
    else if (row.profit < 0) stats.losses += 1;
  } else {
    stats.errors += 1;
  }
  stats.updatedAt = Date.now();
  await kvSet(STATS_KEY, stats);

  if (row.loginid) {
    const acc = await kvGet(accountKey(row.loginid));
    if (acc) {
      acc.tradeCount = Number(acc.tradeCount || 0) + 1;
      acc.volume = Math.round((Number(acc.volume || 0) + (row.ok ? stake : 0)) * 10000) / 10000;
      acc.profit = Math.round((Number(acc.profit || 0) + Number(row.profit || 0)) * 10000) / 10000;
      acc.commission =
        Math.round((Number(acc.commission || 0) + (row.ok ? commission : 0)) * 10000) / 10000;
      acc.lastTradeAt = row.at;
      acc.lastTradeStatus = row.status;
      await kvSet(accountKey(row.loginid), acc);
    }
  }
  return { ok: true, trade: row, stats };
}

async function listTradeLogs({ limit = 100 } = {}) {
  const trades = (await kvGet(TRADES_KEY)) || [];
  return trades.slice(0, Math.max(1, Math.min(2000, limit)));
}

async function getVaultStats() {
  return (
    (await kvGet(STATS_KEY)) || {
      trades: 0,
      wins: 0,
      losses: 0,
      volume: 0,
      profit: 0,
      commission: 0,
      errors: 0,
    }
  );
}

function dayKeyFromTs(ts, timeZone = "Africa/Nairobi") {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date(ts));
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    const d = parts.find((p) => p.type === "day")?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch (e) {}
  return new Date(ts).toISOString().slice(0, 10);
}

async function getDailyTradeReport({ days = 14, timeZone = "Africa/Nairobi" } = {}) {
  if (!L.configured()) return { ok: false, timeZone, today: null, days: [] };
  const trades = (await kvGet(TRADES_KEY)) || [];
  const byDay = new Map();
  for (const t of trades) {
    if (!t || t.ok === false || t.status === "error" || t.error) continue;
    const at = Number(t.at || 0);
    if (!at) continue;
    const key = dayKeyFromTs(at, timeZone);
    let bucket = byDay.get(key);
    if (!bucket) {
      bucket = { date: key, trades: 0, volume: 0, commission: 0, profit: 0, clients: new Map() };
      byDay.set(key, bucket);
    }
    const stake = Number(t.stake || t.buyPrice || 0);
    const commission = Number(t.commission || 0);
    const profit = Number(t.profit || 0);
    const loginid = String(t.loginid || "").toUpperCase();
    bucket.trades += 1;
    bucket.volume = Math.round((bucket.volume + (Number.isFinite(stake) ? stake : 0)) * 10000) / 10000;
    bucket.commission =
      Math.round((bucket.commission + (Number.isFinite(commission) ? commission : 0)) * 10000) / 10000;
    bucket.profit =
      Math.round((bucket.profit + (Number.isFinite(profit) ? profit : 0)) * 10000) / 10000;
    if (loginid) {
      const c = bucket.clients.get(loginid) || {
        loginid,
        trades: 0,
        volume: 0,
        commission: 0,
        profit: 0,
        tokenMasked: t.tokenMasked || null,
      };
      c.trades += 1;
      c.volume = Math.round((c.volume + (Number.isFinite(stake) ? stake : 0)) * 10000) / 10000;
      c.commission =
        Math.round((c.commission + (Number.isFinite(commission) ? commission : 0)) * 10000) / 10000;
      c.profit = Math.round((c.profit + (Number.isFinite(profit) ? profit : 0)) * 10000) / 10000;
      if (t.tokenMasked) c.tokenMasked = t.tokenMasked;
      bucket.clients.set(loginid, c);
    }
  }
  const todayKey = dayKeyFromTs(Date.now(), timeZone);
  const serialize = (bucket) => {
    const clients = [...bucket.clients.values()].sort((a, b) => b.volume - a.volume);
    return {
      date: bucket.date,
      activeClients: clients.length,
      trades: bucket.trades,
      volume: bucket.volume,
      commission: bucket.commission,
      profit: bucket.profit,
      clients,
    };
  };
  const allDays = [...byDay.values()].sort((a, b) => (a.date < b.date ? 1 : -1)).map(serialize);
  const today = byDay.has(todayKey)
    ? serialize(byDay.get(todayKey))
    : {
        date: todayKey,
        activeClients: 0,
        trades: 0,
        volume: 0,
        commission: 0,
        profit: 0,
        clients: [],
      };
  return { ok: true, timeZone, today, days: allDays.slice(0, Math.max(1, Math.min(60, days))) };
}

module.exports = {
  configured: L.configured,
  maskToken,
  isVirtualLoginid,
  upsertVaultAccount,
  listVaultAccounts,
  updateAccountMemory,
  removeVaultAccount,
  setAccountStatus,
  getOpsConfig,
  setOpsConfig,
  commissionRate,
  isVaultFastExecution,
  idleMs,
  isAccountIdleEnough,
  maxAccountsCap,
  watchBatchSize,
  takeWatchBatch,
  appendTradeLog,
  listTradeLogs,
  getVaultStats,
  getDailyTradeReport,
};
