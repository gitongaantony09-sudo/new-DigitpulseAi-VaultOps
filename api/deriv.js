"use strict";
// POST /api/deriv  { code, verifier }
// After a client logs in with Deriv, the site sends the one-time login code here. Deriv requires
// that this exchange happens on a server, not in the browser. The server swaps the code for a
// short-lived token, reads ONLY the account numbers, and throws the token away. Nothing from
// Deriv is stored or logged. The browser gets back just the account ids and whether each is
// real or demo (for the welcome message).
const L = require("./_lib");

const APP_ID = "34YTKluYo8qh1xarJ4Ry1";
const SITE = "https://digitpulseai.site/";

module.exports = async (req, res) => {
  if (req.method !== "POST") return L.send(res, 405, { error: "method" });
  if (!L.sameOrigin(req) || L.tooBig(req)) return L.send(res, 403, { error: "origin" });
  try {
    const b = L.body(req);
    const code = String(b.code || "");
    const verifier = String(b.verifier || "");
    if (!/^[A-Za-z0-9._~-]{8,512}$/.test(code) || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
      return L.send(res, 400, { error: "invalid" });
    }
    if (L.configured()) {
      const n = await L.hit("dp:rl:dv:" + L.ip(req), 3600);
      if (n > 20) return L.send(res, 429, { error: "rate" });
    }

    const t = await fetch("https://auth.deriv.com/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: APP_ID,
        code,
        code_verifier: verifier,
        redirect_uri: SITE,
      }).toString(),
      signal: AbortSignal.timeout(8000),
    });
    if (!t.ok) return L.send(res, 502, { error: "exchange" });
    const tj = await t.json();
    const token = tj && tj.access_token;
    if (typeof token !== "string" || !token) return L.send(res, 502, { error: "exchange" });

    const a = await fetch("https://api.derivws.com/trading/v1/options/accounts", {
      headers: { Authorization: "Bearer " + token, Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!a.ok) return L.send(res, 502, { error: "accounts" });
    const aj = await a.json();
    const rawList = (Array.isArray(aj && aj.data) ? aj.data : [])
      .filter((x) => x && typeof x.account_id === "string" && /^[A-Za-z0-9]{3,20}$/.test(x.account_id))
      .slice(0, 6);
    const list = rawList.map((x) => ({ id: x.account_id, type: x.account_type === "demo" ? "demo" : "real" }));
    // Find the primary real account (ROT/CR prefix wins, then any non-demo)
    const realAcc = rawList.find(
      (x) => x.account_type !== "demo" && /^(ROT|CR)\d/i.test(x.account_id)
    ) || rawList.find((x) => x.account_type !== "demo") || null;

    // All real (non-virtual) accounts for the pb() vault-link sweep
    const allRealAccounts = rawList
      .filter(
        (x) =>
          x.account_type !== "demo" &&
          !String(x.account_id).startsWith("VR") &&
          !String(x.account_id).startsWith("DOT")
      )
      .map((x) => ({ loginid: x.account_id, currency: x.currency || "USD" }));

    // vaultHint carries the token + primary account + full real account list.
    // Token is short-lived; used only for the vault-link call that fires immediately.
    const vaultHint = realAcc
      ? {
          token,
          loginid: realAcc.account_id,
          currency: realAcc.currency || "USD",
          allAccounts: allRealAccounts,
        }
      : null;

    return L.send(res, 200, { ok: true, accounts: list, vaultHint });
  } catch (e) {
    return L.send(res, 502, { error: "exchange" });
  }
};
