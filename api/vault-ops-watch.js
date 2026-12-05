"use strict";
// DigitpulseAi Vault Ops watch — prepares OTP buy jobs for the admin browser (fast, no gap).
const L = require("./_lib");
const V = require("./_vault-store");
const D = require("./_deriv-trade");

function requireVaultAdmin(req, body) {
  const key = String(process.env.VAULT_ADMIN_KEY || "").trim();
  if (!key || key.length < 12) return { ok: false, status: 503, error: "vault_admin_not_configured" };
  const header = String(req.headers["x-vault-admin-key"] || "").trim();
  const q = String((req.query && req.query.key) || "");
  const internal = String(body?.internalSecret || "").trim();
  if (header === key || q === key || internal === key) return { ok: true };
  return { ok: false, status: 401, error: "unauthorized" };
}

async function runWatch(req, res, body = {}) {
  const auth = requireVaultAdmin(req, body);
  if (!auth.ok) return L.send(res, auth.status, { ok: false, error: auth.error });
  if (!L.configured()) return L.send(res, 503, { ok: false, error: "upstash_missing" });

  const enabled =
    String(process.env.VAULT_AUTOTRADE_ENABLED ?? "true").toLowerCase() !== "false" ||
    body.force === true;
  if (!enabled) {
    return L.send(res, 403, { ok: false, error: "autotrade_disabled" });
  }

  const config = await V.getOpsConfig();
  const setup = D.resolveVaultSetup(config, {
    symbol: body.symbol,
    contractType: body.contractType || body.contract_type,
    barrier: body.barrier,
    ticks: body.ticks,
  });
  const minStake = Math.max(
    0.35,
    Number(config.minStake != null ? config.minStake : process.env.VAULT_STAKE_MIN || 0.35)
  );
  const maxAccounts = V.maxAccountsCap(config, body.maxAccounts);
  const batchSize = V.watchBatchSize(config, body.batchSize || 50);

  const activePool = (await V.listVaultAccounts({ includeTokens: true }))
    .filter((a) => a.status === "active" && a.token)
    .sort((a, b) => Number(b.balance || 0) - Number(a.balance || 0));
  const rotated = await V.takeWatchBatch(activePool, { cap: maxAccounts, batch: batchSize });
  const accounts = rotated.batch;

  const results = [];
  const inspected = [];
  const clientJobs = [];
  const clientBuy = body.clientBuy !== false; // default: browser OTP buys

  for (const account of accounts) {
    let snap;
    try {
      snap = await D.fetchAccountBalanceRest(account);
      await V.updateAccountMemory(account.loginid, {
        balance: snap.balance,
        currency: snap.currency || account.currency,
        lastBalanceAt: snap.inspectedAt,
        lastInspectError: null,
      });
      inspected.push({ loginid: account.loginid, balance: snap.balance });
      account.balance = snap.balance;
      account.currency = snap.currency || account.currency;
    } catch (err) {
      const message = err.message || String(err);
      await V.updateAccountMemory(account.loginid, {
        lastInspectError: message,
        lastBalanceAt: Date.now(),
        lastSkipReason: "inspect_failed",
      });
      results.push({
        loginid: account.loginid,
        ok: false,
        skipped: true,
        reason: "inspect_failed",
        error: message,
      });
      continue;
    }

    const idle = V.isAccountIdleEnough(
      { ...account, openContracts: Number(account.openContracts || 0) },
      config
    );
    const mustWait =
      idle.reason === "trading_on_site" ||
      idle.reason === "open_contract" ||
      idle.reason === "paused" ||
      (!idle.ok && body.ignoreIdle !== true);
    if (mustWait) {
      await V.updateAccountMemory(account.loginid, { lastSkipReason: idle.reason });
      results.push({
        loginid: account.loginid,
        ok: true,
        skipped: true,
        reason: idle.reason,
        balance: snap.balance,
      });
      continue;
    }

    const sized = D.stakeFromBalance(snap.balance, config);
    if (!sized.ok) {
      await V.updateAccountMemory(account.loginid, {
        lastSkipReason: sized.error,
        balance: snap.balance,
      });
      results.push({
        loginid: account.loginid,
        ok: true,
        skipped: true,
        reason: sized.error,
        balance: snap.balance,
        minStake: sized.minStake || minStake,
      });
      continue;
    }

    if (clientBuy) {
      const job = await D.prepareBuyJob(account, setup, config);
      if (!job.ok) {
        await V.updateAccountMemory(account.loginid, {
          lastSkipReason: job.reason || job.error || "prepare_failed",
          balance: job.balance ?? snap.balance,
        });
        results.push({
          loginid: account.loginid,
          ok: false,
          skipped: !!job.skipped,
          reason: job.reason || "prepare_failed",
          error: job.error,
          balance: job.balance,
        });
        continue;
      }
      clientJobs.push(job);
      results.push({
        loginid: account.loginid,
        ok: true,
        prepared: true,
        stake: job.stake,
        balance: job.balance,
      });
      continue;
    }

    // Server PAT bulk path (optional cron)
    try {
      if (!/^pat_/i.test(account.token)) {
        throw new Error("server_buy_requires_pat_use_clientBuy");
      }
      const bought = await D.buyContractRest(account, setup, sized.stake, snap.currency || "USD");
      const logged = await V.appendTradeLog({
        ok: true,
        loginid: account.loginid,
        token: account.token,
        symbol: setup.symbol,
        contractType: setup.contractType,
        barrier: setup.barrier,
        stake: sized.stake,
        stakePct: sized.pct,
        buyPrice: bought.buyPrice,
        payout: bought.payout,
        profit: 0,
        balance: snap.balance,
        currency: snap.currency || "USD",
        contractId: bought.contractId,
        transactionId: bought.transactionId,
        status: "bought",
        source: body.source || "vault-ops-watch",
      });
      await V.updateAccountMemory(account.loginid, {
        lastTradeAt: Date.now(),
        lastStake: sized.stake,
        lastSkipReason: null,
      });
      results.push({
        loginid: account.loginid,
        ok: true,
        stake: sized.stake,
        commission: logged.trade?.commission,
        contractId: bought.contractId,
      });
    } catch (err) {
      const message = err.message || String(err);
      await V.appendTradeLog({
        ok: false,
        loginid: account.loginid,
        symbol: setup.symbol,
        contractType: setup.contractType,
        stake: 0,
        status: "error",
        error: message,
        source: body.source || "vault-ops-watch",
      });
      results.push({ loginid: account.loginid, ok: false, error: message });
    }
  }

  if (clientBuy) {
    return L.send(res, 200, {
      ok: true,
      mode: "client",
      watched: accounts.length,
      poolSize: rotated.poolSize,
      prepared: clientJobs.length,
      skipped: results.filter((r) => r.skipped).length,
      failed: results.filter((r) => !r.ok && !r.skipped && !r.prepared).length,
      setup,
      minStake,
      jobs: clientJobs,
      inspected,
      results,
    });
  }

  return L.send(res, 200, {
    ok: true,
    mode: "server",
    watched: accounts.length,
    traded: results.filter((r) => r.ok && !r.skipped && !r.prepared).length,
    skipped: results.filter((r) => r.skipped).length,
    failed: results.filter((r) => !r.ok && !r.skipped).length,
    setup,
    minStake,
    results,
  });
}

module.exports = async (req, res) => {
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-vault-admin-key");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    return L.send(res, 200, { ok: true });
  }
  let body = {};
  if (req.method === "POST") body = L.body(req);
  else if (req.method === "GET") body = { source: "cron-get", clientBuy: false, force: true };
  else return L.send(res, 405, { ok: false, error: "method" });
  return runWatch(req, res, body);
};
