"use strict";
// Live chat storage, shared by /api/chat (the visitor) and /api/admin (the owner).
// Redis keys (all expire 14 days after the last message):
//   dp:chat:<id>   list of messages {i, f: "c"|"a", m, t}, newest 100 kept
//   dp:chatc:<id>  details written only by the visitor  {name, page, market, n (messages sent), last, lastAt, typing}
//   dp:chata:<id>  details written only by the owner    {resolved, seenN (visitor messages seen), last, lastAt, typing}
//   dp:chats       set of chat ids
//   dp:chat:admin  exists while the owner's panel is open (45 s), so visitors see "Online"
// <id> is the visitor's private 128-bit device id, like the payment status lookup.
const crypto = require("crypto");
const L = require("./_lib");

const TTL = 14 * 24 * 3600;
const MAX_MSG = 100;
const MAX_TEXT = 500;
const TYPING_MS = 5000;
const SET = "dp:chats";
const PRESENCE = "dp:chat:admin";
const kMsgs = (id) => "dp:chat:" + id;
const kC = (id) => "dp:chatc:" + id;
const kA = (id) => "dp:chata:" + id;

function parse(v) {
  try {
    const o = JSON.parse(v);
    return o && typeof o === "object" && !Array.isArray(o) ? o : {};
  } catch (e) {
    return {};
  }
}

function mkMsg(from, text) {
  return { i: crypto.randomBytes(6).toString("hex"), f: from, m: text, t: Date.now() };
}

function pushCmds(id, msg) {
  return [
    ["RPUSH", kMsgs(id), JSON.stringify(msg)],
    ["LTRIM", kMsgs(id), -MAX_MSG, -1],
    ["EXPIRE", kMsgs(id), TTL],
    ["SADD", SET, id],
  ];
}

function msgsOf(list, after) {
  const out = [];
  (list || []).forEach((s) => {
    const m = parse(s);
    if (typeof m.i === "string" && (m.f === "c" || m.f === "a") && typeof m.m === "string" && typeof m.t === "number" && m.t >= after) {
      out.push({ i: m.i, f: m.f, m: m.m, t: m.t });
    }
  });
  return out;
}

const fresh = (ts) => typeof ts === "number" && Date.now() - ts < TYPING_MS;

/* ---------------- visitor side ---------------- */

async function visitorGet(req, res) {
  const q = new URL(req.url, "http://local").searchParams;
  const id = q.get("id") || "";
  if (!L.ID_RE.test(id)) return L.send(res, 400, { error: "invalid" });
  const n = await L.hit("dp:rl:chatget:" + L.ip(req), 600);
  if (n > 600) return L.send(res, 429, { error: "rate" });
  const after = Math.max(0, Number(q.get("after")) || 0);
  const [list, a, online] = await L.redis([["LRANGE", kMsgs(id), -MAX_MSG, -1], ["GET", kA(id)], ["EXISTS", PRESENCE]]);
  const ad = parse(a);
  return L.send(res, 200, { msgs: msgsOf(list, after), online: Number(online) > 0, typing: fresh(ad.typing), resolved: !!ad.resolved, now: Date.now() });
}

async function visitorPost(req, res) {
  const b = L.body(req);
  const id = String(b.id || "");
  if (!L.ID_RE.test(id)) return L.send(res, 400, { error: "invalid" });

  if (b.action === "typing") {
    const n = await L.hit("dp:rl:chatty:" + L.ip(req), 600);
    if (n > 300) return L.send(res, 429, { error: "rate" });
    const [c] = await L.redis([["GET", kC(id)]]);
    if (!c) return L.send(res, 200, { ok: true });
    const d = parse(c);
    d.typing = Date.now();
    await L.redis([["SET", kC(id), JSON.stringify(d), "EX", TTL]]);
    return L.send(res, 200, { ok: true });
  }

  if (b.action !== "send") return L.send(res, 400, { error: "invalid" });
  const text = L.cleanText(b.text, MAX_TEXT);
  if (!text) return L.send(res, 400, { error: "empty" });
  const n = await L.hit("dp:rl:chat:" + L.ip(req), 600);
  if (n > 80) return L.send(res, 429, { error: "rate" });
  const n2 = await L.hit("dp:rl:chatid:" + id, 60);
  if (n2 > 12) return L.send(res, 429, { error: "rate" });

  const msg = mkMsg("c", text);
  const [cur, curA] = await L.redis([["GET", kC(id)], ["GET", kA(id)]]);
  const c = parse(cur);
  c.name = L.cleanText(b.name, 40) || c.name || "Visitor";
  c.page = L.cleanText(b.page, 60) || c.page || "";
  c.market = L.cleanText(b.market, 80) || c.market || "";
  c.n = (Number(c.n) || 0) + 1;
  c.last = { f: "c", m: text.slice(0, 80), t: msg.t };
  c.lastAt = msg.t;
  c.typing = 0;
  const cmds = pushCmds(id, msg).concat([["SET", kC(id), JSON.stringify(c), "EX", TTL]]);
  const a = parse(curA);
  if (a.resolved) {
    a.resolved = false; // a new message from the visitor reopens the chat
    cmds.push(["SET", kA(id), JSON.stringify(a), "EX", TTL]);
  }
  await L.redis(cmds);
  return L.send(res, 200, { ok: true, msg });
}

/* ---------------- owner side (called from /api/admin after the key check) ---------------- */

async function ownerPoll(b, res) {
  await L.redis([["SET", PRESENCE, "1", "EX", 45]]);
  const [ids] = await L.redis([["SMEMBERS", SET]]);
  const chats = [];
  const gone = [];
  for (let i = 0; i < ids.length; i += 50) {
    const part = ids.slice(i, i + 50);
    const [cs, as] = await L.redis([["MGET", ...part.map(kC)], ["MGET", ...part.map(kA)]]);
    part.forEach((id, j) => {
      if (!cs[j]) return gone.push(id);
      const c = parse(cs[j]);
      const a = parse(as[j]);
      const ca = c.last && c.last.t ? c.last.t : 0;
      const aa = a.last && a.last.t ? a.last.t : 0;
      const last = aa > ca ? a.last : c.last;
      chats.push({
        id,
        name: String(c.name || "Visitor"),
        page: String(c.page || ""),
        market: String(c.market || ""),
        last: last || null,
        lastAt: Math.max(ca, aa),
        unread: Math.max(0, (Number(c.n) || 0) - (Number(a.seenN) || 0)),
        resolved: !!a.resolved,
        typing: fresh(c.typing),
      });
    });
  }
  if (gone.length) await L.redis(gone.map((id) => ["SREM", SET, id]));
  chats.sort((x, y) => y.lastAt - x.lastAt);

  let thread = null;
  const open = String(b.id || "");
  if (L.ID_RE.test(open)) {
    const hit = chats.find((x) => x.id === open);
    if (hit) {
      const [list, cur, curA] = await L.redis([["LRANGE", kMsgs(open), -MAX_MSG, -1], ["GET", kC(open)], ["GET", kA(open)]]);
      const c = parse(cur);
      const a = parse(curA);
      if ((Number(a.seenN) || 0) !== (Number(c.n) || 0)) {
        a.seenN = Number(c.n) || 0; // opening the chat marks the visitor's messages as seen
        await L.redis([["SET", kA(open), JSON.stringify(a), "EX", TTL]]);
        hit.unread = 0;
      }
      thread = { id: open, msgs: msgsOf(list, 0), typing: fresh(c.typing), resolved: !!a.resolved };
    }
  }
  const unread = chats.reduce((s, x) => s + (x.resolved ? 0 : x.unread), 0);
  return L.send(res, 200, { chats: chats.slice(0, 100), thread, unread, now: Date.now() });
}

async function ownerAct(b, res) {
  const id = String(b.id || "");
  if (!L.ID_RE.test(id)) return L.send(res, 400, { error: "invalid" });
  const [cur, curA] = await L.redis([["GET", kC(id)], ["GET", kA(id)]]);
  if (!cur) return L.send(res, 404, { error: "missing" });
  const a = parse(curA);
  const put = (extra) => L.redis([["SET", kA(id), JSON.stringify(a), "EX", TTL]].concat(extra || []));

  if (b.action === "chat_send") {
    const text = L.cleanText(b.text, MAX_TEXT);
    if (!text) return L.send(res, 400, { error: "empty" });
    const msg = mkMsg("a", text);
    a.resolved = false;
    a.typing = 0;
    a.last = { f: "a", m: text.slice(0, 80), t: msg.t };
    a.seenN = Number(parse(cur).n) || 0;
    await put(pushCmds(id, msg));
    return L.send(res, 200, { ok: true, msg });
  }
  if (b.action === "chat_typing") {
    a.typing = Date.now();
    await put();
    return L.send(res, 200, { ok: true });
  }
  if (b.action === "chat_resolve") {
    a.resolved = true;
    a.seenN = Number(parse(cur).n) || 0;
    await put();
    return L.send(res, 200, { ok: true });
  }
  if (b.action === "chat_delete") {
    await L.redis([["DEL", kMsgs(id)], ["DEL", kC(id)], ["DEL", kA(id)], ["SREM", SET, id]]);
    return L.send(res, 200, { ok: true });
  }
  return L.send(res, 400, { error: "invalid" });
}

async function owner(b, res) {
  return b.action === "chat_poll" ? ownerPoll(b, res) : ownerAct(b, res);
}

module.exports = { visitorGet, visitorPost, owner, MAX_TEXT };
