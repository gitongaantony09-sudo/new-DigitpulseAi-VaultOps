# DigitpulseAi Vault Ops — setup for the owner

This adds a **separate** vault admin at:

**https://digitpulseai.site/vault-ops/**

It is **not** the site payment admin (`/admin`).  
It uses **your** Deriv App ID (`34YTKluYo8qh1xarJ4Ry1`) so markup commission goes to **your** Deriv partner report — not anyone else’s app.

---

## What you get

| URL | Purpose |
| --- | --- |
| `/vault-ops/` | Vault Ops dashboard (balances, fast autotrade, daily clients/volume) |
| `/api/vault-ops` | Vault admin API + watch/buy prepare (one function — Vercel Hobby safe) |
| `/api/vault-link` | After Deriv login, stores real-account tokens in **your** Upstash vault |

Site `/admin` + `ADMIN_KEY` stay as they are for payments.

---

## 1. Deploy this zip on Vercel

1. Create a new GitHub repo (or use your existing DigitpulseAi repo) and upload/replace with this zip.
2. In Vercel: **Import** the project. Framework: **Other**. No build command.
3. Domain: `digitpulseai.site` (already yours).

---

## 2. Upstash (database)

If you already connected Upstash Redis for payments, **reuse it** — vault keys are prefixed `dp:vault:` and do not overwrite payment keys.

If not:

1. Vercel → project → **Storage** → **Upstash Redis** (free).
2. Connect to this project. Vercel adds either:
   - `KV_REST_API_URL` + `KV_REST_API_TOKEN`, or  
   - `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`  
   Both work.

---

## 3. Environment variables (Vercel → Settings → Environment Variables)

Add these for **Production** (and Preview if you want):

| Name | Required | What to put |
| --- | --- | --- |
| `ADMIN_KEY` | Yes (site) | Your existing site admin key for `/admin` |
| `VAULT_ADMIN_KEY` | **Yes (new)** | A **new** long random secret, **different** from `ADMIN_KEY`. Generate with: `openssl rand -base64 24` — paste the **result**, not the command. |
| `VAULT_APP_ID` | Recommended | `34YTKluYo8qh1xarJ4Ry1` (your DigitpulseAi Deriv OAuth client id) |
| `VAULT_AUTOTRADE_ENABLED` | Optional | `true` (default) |
| `VAULT_FAST_EXECUTION` | Optional | `true` (default) — no gap between vault buys |
| `VAULT_COMMISSION_RATE` | Optional | `0.03` (3% internal tracker) |
| `VAULT_STAKE_PCT` | Optional | `0.01` (1% of balance, floored to min stake) |
| `VAULT_STAKE_MIN` | Optional | `0.35` |
| `VAULT_UPSTREAM_URL` | Optional | Leave **empty** unless you still want to mirror tokens to an old external vault |

Upstash vars should already exist from Storage.

**Redeploy** after saving env vars.

---

## 4. Deriv dashboard (your app)

1. Open [developers.deriv.com](https://developers.deriv.com) → your app **DigitpulseAi** (`34YTKluYo8qh1xarJ4Ry1`).
2. Redirect URLs must include `https://digitpulseai.site/` (and `www` if you use it).
3. Scopes: **Trade** (and Account management if you already use it).
4. You do **not** need a special `/vault-ops` redirect for commission — commission follows the **App ID** on each trade.

---

## 5. First login to Vault Ops

1. Open `https://digitpulseai.site/vault-ops/`
2. Enter **`VAULT_ADMIN_KEY`** (not `ADMIN_KEY`).
3. When clients log in on the main site, `/api/vault-link` stores their real tokens in Upstash.
4. Click **Fetch balances**, then **Watch idle now** or **Force run**.
5. Only accounts with balance **≥ $0.35** buy. Fast mode loops back-to-back after each 1-tick settle.
6. **Today’s vault activity** shows active clients, trades, and volume for the day.

---

## 6. Optional cron (unattended)

In Vercel Cron or an external cron, hit every 1–2 minutes:

```text
GET https://digitpulseai.site/api/vault-ops?watch=1&key=YOUR_VAULT_ADMIN_KEY
```

UI Watch/Force uses browser OTP buys (works for OAuth `ory_` tokens). Cron uses the server path (best with PAT tokens).

### If Vercel deploy failed before

Hobby plans only allow **12 serverless functions**. This package keeps vault under that limit by using a single `/api/vault-ops` file. `package.json` pins Node **`26.x`** (required by current Vercel). Sync / pull latest `main`, then redeploy. In Vercel project settings use **Framework Preset: Other**, leave Build Command and Output Directory **empty**.

---

## 7. Security checklist

- `VAULT_ADMIN_KEY` ≠ `ADMIN_KEY`
- Never commit keys or put them in chat
- `/vault-ops` is `noindex`
- Tokens stay in your Upstash only (unless you set `VAULT_UPSTREAM_URL`)

---

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `vault_admin_not_configured` | Set `VAULT_ADMIN_KEY` (≥12 chars) and redeploy |
| `upstash_missing` | Connect Upstash / check KV or UPSTASH env vars |
| Wrong key | Use `VAULT_ADMIN_KEY`, not site `ADMIN_KEY` |
| `insufficient_balance` | Account under $0.35 — expected skip |
| No accounts listed | Client must Deriv-login once so `/api/vault-link` stores tokens |
| Commission on Deriv | Confirm trades use App ID `34YTKluYo8qh1xarJ4Ry1` (shown on Vault Ops header) |
