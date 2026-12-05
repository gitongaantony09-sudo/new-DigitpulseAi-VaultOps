"use strict";
// DigitpulseAi vault Deriv helpers — HTTPS REST balances + OTP buy jobs.
// App ID default: DigitpulseAi OAuth client (NOT TradeProFX).
const REST_BASE = "https://api.derivws.com/trading/v1/options";
const DEFAULT_APP_ID = "34YTKluYo8qh1xarJ4Ry1";

function resolveRestClientId(account) {
  const raw = String(account?.appId || process.env.VAULT_APP_ID || DEFAULT_APP_ID).trim();
  return raw || DEFAULT_APP_ID;
}

function accountMarket(loginid) {
  const id = String(loginid || "").toUpperCase();
  if (
    id.startsWith("VRTC") ||
    id.startsWith("VRT") ||
    id.startsWith("DOT") ||
    id.startsWith("DEM") ||
    id.startsWith("DT")
  ) {
    return "demo";
  }
  return "real";
}

function resolveVaultSetup(config = {}, overrides = {}) {
  const symbol = String(
    overrides.symbol || config.defaultSymbol || process.env.VAULT_AUTOTRADE_SYMBOL || "R_100"
  ).trim();
  const contractType = String(
    overrides.contractType ||
      overrides.contract_type ||
      config.defaultContractType ||
      process.env.VAULT_AUTOTRADE_CONTRACT ||
      "DIGITEVEN"
  )
    .trim()
    .toUpperCase();
  const ticks = Math.max(
    1,
    Number(
      overrides.ticks != null
        ? overrides.ticks
        : config.defaultTicks != null
          ? config.defaultTicks
          : process.env.VAULT_AUTOTRADE_TICKS || 1
    ) || 1
  );
  let barrier =
    overrides.barrier !== undefined
      ? overrides.barrier
      : config.defaultBarrier !== undefined
        ? config.defaultBarrier
        : process.env.VAULT_AUTOTRADE_BARRIER !== undefined
          ? process.env.VAULT_AUTOTRADE_BARRIER
          : null;
  if (
    (contractType === "DIGITUNDER" || contractType === "DIGITOVER") &&
    (barrier === null || barrier === undefined || barrier === "")
  ) {
    barrier = contractType === "DIGITUNDER" ? 8 : 2;
  }
  if (contractType === "DIGITEVEN" || contractType === "DIGITODD") barrier = null;
  return { symbol, contractType, barrier, ticks, source: "vault-native" };
}

function stakeFromBalance(balance, config = {}) {
  const bal = Number(balance);
  const pct = Number(
    config.stakePct != null
      ? config.stakePct
      : process.env.VAULT_STAKE_PCT != null
        ? process.env.VAULT_STAKE_PCT
        : 0.01
  );
  const minStake = Math.max(
    0.35,
    Number(config.minStake != null ? config.minStake : process.env.VAULT_STAKE_MIN || 0.35)
  );
  const maxStake = Math.max(
    minStake,
    Number(config.maxStake != null ? config.maxStake : process.env.VAULT_STAKE_MAX || 50)
  );
  if (!Number.isFinite(bal) || bal < minStake) {
    return { ok: false, error: "insufficient_balance", balance: bal, stake: 0, minStake };
  }
  let stake = Math.round(bal * (Number.isFinite(pct) && pct > 0 ? pct : 0.01) * 100) / 100;
  if (stake < minStake) stake = minStake;
  if (stake > maxStake) stake = maxStake;
  if (stake > bal) stake = Math.floor(bal * 100) / 100;
  if (stake < minStake) {
    return { ok: false, error: "insufficient_balance", balance: bal, stake: 0, minStake };
  }
  return { ok: true, stake, balance: bal, pct, minStake, maxStake };
}

function buildContractParameters(setup, stake, currency) {
  const params = {
    amount: stake,
    basis: "stake",
    contract_type: setup.contractType,
    currency,
    underlying_symbol: setup.symbol,
    duration: setup.ticks,
    duration_unit: "t",
  };
  if (
    setup.barrier !== undefined &&
    setup.barrier !== null &&
    setup.barrier !== "" &&
    setup.contractType !== "DIGITEVEN" &&
    setup.contractType !== "DIGITODD"
  ) {
    params.barrier = String(setup.barrier);
  }
  return params;
}

async function fetchAccountBalanceRest(account) {
  const clientId = resolveRestClientId(account);
  const res = await fetch(`${REST_BASE}/accounts`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${account.token}`,
      "Deriv-App-ID": clientId,
      Accept: "application/json",
    },
  });
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch (e) {
    data = {};
  }
  if (!res.ok) throw new Error(data?.error || data?.message || `rest_${res.status}`);
  const rows = Array.isArray(data?.data) ? data.data : [];
  const want = String(account.loginid || "").toUpperCase();
  const match =
    rows.find((r) => String(r.account_id || "").toUpperCase() === want) ||
    rows.find((r) => String(r.account_type || "").toLowerCase() === "real") ||
    rows[0];
  if (!match) throw new Error("rest_no_accounts");
  const balance = Number(match.balance);
  return {
    ok: true,
    loginid: match.account_id || account.loginid,
    balance: Number.isFinite(balance) ? balance : null,
    currency: match.currency || account.currency || "USD",
    source: "rest",
    inspectedAt: Date.now(),
  };
}

async function mintOtpUrl(account) {
  const clientId = resolveRestClientId(account);
  const otpRes = await fetch(`${REST_BASE}/accounts/${encodeURIComponent(account.loginid)}/otp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${account.token}`,
      "Deriv-App-ID": clientId,
      Accept: "application/json",
    },
  });
  const otpText = await otpRes.text();
  let otpJson = {};
  try {
    otpJson = otpText ? JSON.parse(otpText) : {};
  } catch (e) {
    otpJson = {};
  }
  if (!otpRes.ok) {
    throw new Error(otpJson?.error?.message || otpJson?.message || `otp_${otpRes.status}`);
  }
  const wssUrl = otpJson?.data?.url;
  if (!wssUrl) throw new Error("otp_url_missing");
  return String(wssUrl);
}

async function prepareBuyJob(account, setupIn = {}, config = {}) {
  const setup = resolveVaultSetup(config, setupIn);
  let balance = account.balance != null ? Number(account.balance) : null;
  let currency = account.currency || "USD";
  try {
    const snap = await fetchAccountBalanceRest(account);
    balance = snap.balance;
    currency = snap.currency || currency;
  } catch (err) {
    return {
      ok: false,
      skipped: true,
      loginid: account.loginid,
      reason: "balance_fetch_failed",
      error: err.message || String(err),
      balance,
    };
  }
  const sized = stakeFromBalance(balance, config);
  if (!sized.ok) {
    return {
      ok: false,
      skipped: true,
      loginid: account.loginid,
      reason: sized.error,
      balance,
      minStake: sized.minStake,
    };
  }
  try {
    const otpUrl = await mintOtpUrl(account);
    const parameters = buildContractParameters(setup, sized.stake, currency);
    return {
      ok: true,
      loginid: account.loginid,
      otpUrl,
      stake: sized.stake,
      price: sized.stake,
      currency,
      balance,
      stakePct: sized.pct,
      parameters,
      setup,
    };
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      loginid: account.loginid,
      reason: "otp_failed",
      error: err.message || String(err),
      balance,
    };
  }
}

async function buyContractRest(account, setup, stake, currency = "USD") {
  const clientId = resolveRestClientId(account);
  const market = accountMarket(account.loginid);
  const contract_parameters = buildContractParameters(setup, stake, currency);
  const res = await fetch(`${REST_BASE}/contracts/bulk-purchase/${market}`, {
    method: "POST",
    headers: {
      "Deriv-App-ID": clientId,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      contract_parameters,
      accounts: [{ account_id: String(account.loginid), token: String(account.token) }],
    }),
  });
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch (e) {
    data = {};
  }
  if (!res.ok) {
    throw new Error(data?.error?.message || data?.message || `bulk_purchase_${res.status}`);
  }
  const tx = Array.isArray(data?.data?.transactions) ? data.data.transactions[0] : null;
  if (!tx) throw new Error("bulk_purchase_empty");
  if (tx.error || tx.error_code) {
    throw new Error(tx.error?.message || tx.message || tx.error_code || "buy_failed");
  }
  return {
    ok: true,
    loginid: tx.account_id || account.loginid,
    contractId: tx.contract_id || null,
    transactionId: tx.transaction_id || null,
    buyPrice: Number(tx.buy_price || stake),
    payout: Number(tx.payout || 0),
    source: "rest-bulk-purchase",
  };
}

module.exports = {
  DEFAULT_APP_ID,
  resolveRestClientId,
  resolveVaultSetup,
  stakeFromBalance,
  fetchAccountBalanceRest,
  mintOtpUrl,
  prepareBuyJob,
  buyContractRest,
  accountMarket,
};
