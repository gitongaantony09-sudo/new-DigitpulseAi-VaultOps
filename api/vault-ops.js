"use strict";
// DigitpulseAi Vault Ops — separate admin from /admin (site master).
// Auth header: x-vault-admin-key: <VAULT_ADMIN_KEY>
const L = require("./_lib");
const V = require("./_vault-store");
const D = require("./_deriv-trade");

function requireVaultAdmin(req) {
  const key = String(process.env.VAULT_ADMIN_KEY || "").trim();
  if (!key || key.length < 12) return { ok: false, status: 503, error: "vault_admin_not_configured" };
  const provided = String(req.headers["x-vault-admin-key"] || "").trim();
  if (!provided || !L.safeEq(provided, key)) return { ok: false, status: 401, error: "unauthorized" };
  return { ok: true };
}

module.exports = async (req, res) => {
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-vault-admin-key");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    return L.send(res, 200, { ok: true });
  }

  const auth = requireVaultAdmin(req);
  if (!auth.ok) return L.send(res, auth.status, { ok: false, error: auth.error });
  if (!L.configured()) return L.send(res, 503, { ok: false, error: "upstash_missing" });

  if (req.method === "GET") {
    const limit = Number((req.query && req.query.limit) || 150);
    const [accounts, trades, stats, config, dailyReport] = await Promise.all([
      V.listVaultAccounts({ includeTokens: false }),
      V.listTradeLogs({ limit }),
      V.getVaultStats(),
      V.getOpsConfig(),
      V.getDailyTradeReport({ days: 14, timeZone: "Africa/Nairobi" }),
    ]);
    const active = accounts.filter((a) => a.status === "active").length;
    const paused = accounts.filter((a) => a.status === "paused").length;
    const rate = V.commissionRate(config);
    const idle = V.idleMs(config);
    const fastExecution = V.isVaultFastExecution(config);
    const vaultSetup = D.resolveVaultSetup(config);
    const minStake = Math.max(
      0.35,
      Number(config.minStake != null ? config.minStake : process.env.VAULT_STAKE_MIN || 0.35)
    );
    return L.send(res, 200, {
      ok: true,
      admin: "vault-ops",
      brand: "DigitpulseAi",
      appId: process.env.VAULT_APP_ID || D.DEFAULT_APP_ID,
      autotradeEnabled: String(process.env.VAULT_AUTOTRADE_ENABLED ?? "true").toLowerCase() !== "false",
      fastExecution,
      commissionRate: rate,
      idleMs: idle,
      idleMinutes: idle > 0 ? Math.round(idle / 60000) : 0,
      stakePct: Number(
        config.stakePct != null ? config.stakePct : process.env.VAULT_STAKE_PCT != null ? process.env.VAULT_STAKE_PCT : 0.01
      ),
      minStake,
      maxAccountsPerRun: V.maxAccountsCap(config),
      vaultSetup,
      summary: {
        accounts: accounts.length,
        active,
        paused,
        trades: stats.trades || 0,
        wins: stats.wins || 0,
        losses: stats.losses || 0,
        errors: stats.errors || 0,
        volume: stats.volume || 0,
        profit: stats.profit || 0,
        commission: stats.commission || 0,
      },
      config,
      accounts,
      trades,
      daily: dailyReport,
      today: dailyReport?.today || null,
    });
  }

  if (req.method !== "POST") return L.send(res, 405, { ok: false, error: "method" });
  const body = L.body(req);
  const action = String(body.action || "").toLowerCase();

  if (action === "config") {
    const patch = {};
    if (body.commissionRate != null) patch.commissionRate = Number(body.commissionRate);
    if (body.stakePct != null) patch.stakePct = Number(body.stakePct);
    if (body.idleMinutes != null) patch.idleMinutes = Number(body.idleMinutes);
    if (body.fastExecution != null) patch.fastExecution = body.fastExecution !== false;
    if (body.minStake != null) patch.minStake = Number(body.minStake);
    if (body.maxStake != null) patch.maxStake = Number(body.maxStake);
    if (body.defaultSymbol) patch.defaultSymbol = String(body.defaultSymbol);
    if (body.defaultContractType) patch.defaultContractType = String(body.defaultContractType).toUpperCase();
    if (body.defaultBarrier !== undefined && body.defaultBarrier !== "") patch.defaultBarrier = body.defaultBarrier;
    if (body.defaultTicks != null) patch.defaultTicks = Number(body.defaultTicks);
    if (body.maxAccountsPerRun != null) patch.maxAccountsPerRun = Number(body.maxAccountsPerRun);
    return L.send(res, 200, await V.setOpsConfig(patch));
  }

  if (action === "pause" || action === "resume") {
    const loginid = String(body.loginid || "").trim();
    if (!loginid) return L.send(res, 400, { ok: false, error: "missing_loginid" });
    const result = await V.setAccountStatus(loginid, action === "pause" ? "paused" : "active");
    return L.send(res, result.ok ? 200 : 404, result);
  }

  if (action === "remove") {
    const loginid = String(body.loginid || "").trim();
    if (!loginid) return L.send(res, 400, { ok: false, error: "missing_loginid" });
    return L.send(res, 200, await V.removeVaultAccount(loginid));
  }

  if (action === "fetch-balances" || action === "fetch_balances" || action === "balance") {
    const oneId = String(body.loginid || "").trim().toUpperCase();
    let targets = (await V.listVaultAccounts({ includeTokens: true })).filter(
      (a) => a.status !== "paused" && a.token
    );
    if (oneId) {
      targets = targets.filter((a) => String(a.loginid).toUpperCase() === oneId);
      if (!targets.length) return L.send(res, 404, { ok: false, error: "not_found" });
    } else {
      const batch = V.watchBatchSize(await V.getOpsConfig(), body.batchSize || 50);
      targets = [...targets]
        .sort((a, b) => {
          const am = a.balance == null ? 0 : 1;
          const bm = b.balance == null ? 0 : 1;
          if (am !== bm) return am - bm;
          return Number(a.lastBalanceAt || 0) - Number(b.lastBalanceAt || 0);
        })
        .slice(0, batch);
    }
    const results = [];
    for (const account of targets) {
      try {
        const snap = await D.fetchAccountBalanceRest(account);
        await V.updateAccountMemory(account.loginid, {
          balance: snap.balance,
          currency: snap.currency || account.currency,
          lastBalanceAt: snap.inspectedAt || Date.now(),
          lastInspectError: null,
          balanceSource: "rest",
        });
        results.push({
          loginid: account.loginid,
          ok: true,
          balance: snap.balance,
          currency: snap.currency,
          tokenMasked: account.tokenMasked,
        });
      } catch (err) {
        const message = err.message || String(err);
        await V.updateAccountMemory(account.loginid, {
          lastInspectError: message,
          lastBalanceAt: Date.now(),
        });
        results.push({ loginid: account.loginid, ok: false, error: message });
      }
    }
    return L.send(res, 200, {
      ok: true,
      fetched: results.length,
      succeeded: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
    });
  }

  if (action === "save-trades" || action === "save_trades") {
    const rows = Array.isArray(body.results) ? body.results : [];
    if (!rows.length) return L.send(res, 400, { ok: false, error: "missing_results" });
    const saved = [];
    for (const row of rows) {
      const loginid = String(row.loginid || "").trim();
      if (!loginid) continue;
      if (row.ok === false) {
        await V.appendTradeLog({
          ok: false,
          loginid,
          symbol: row.symbol,
          contractType: row.contractType,
          barrier: row.barrier,
          stake: Number(row.stake || 0),
          balance: row.balance != null ? Number(row.balance) : null,
          profit: 0,
          status: "error",
          error: row.error || "buy_failed",
          source: row.source || "vault-ops-browser",
        });
        await V.updateAccountMemory(loginid, {
          lastSkipReason: row.error || "buy_failed",
          lastProposalAt: Date.now(),
        });
        saved.push({ loginid, ok: false, error: row.error });
        continue;
      }
      const logged = await V.appendTradeLog({
        ok: true,
        loginid,
        symbol: row.symbol,
        contractType: row.contractType,
        barrier: row.barrier,
        stake: Number(row.stake || row.buyPrice || 0),
        stakePct: row.stakePct,
        buyPrice: Number(row.buyPrice || row.stake || 0),
        payout: Number(row.payout || 0),
        profit: Number(row.profit || 0),
        balance: row.balance != null ? Number(row.balance) : null,
        currency: row.currency || "USD",
        contractId: row.contractId || null,
        transactionId: row.transactionId || null,
        status: row.status || "bought",
        source: row.source || "vault-ops-browser",
      });
      await V.updateAccountMemory(loginid, {
        balance: row.balance != null ? Number(row.balance) : undefined,
        lastTradeAt: Date.now(),
        lastActiveAt: Date.now(),
        lastProposalAt: Date.now(),
        lastStake: Number(row.stake || row.buyPrice || 0),
        lastSkipReason: null,
        openContracts: 0,
      });
      saved.push({ loginid, ok: true, trade: logged.trade });
    }
    return L.send(res, 200, {
      ok: true,
      saved: saved.length,
      succeeded: saved.filter((r) => r.ok).length,
      failed: saved.filter((r) => !r.ok).length,
      results: saved,
    });
  }

  return L.send(res, 400, { ok: false, error: "unknown_action" });
};
