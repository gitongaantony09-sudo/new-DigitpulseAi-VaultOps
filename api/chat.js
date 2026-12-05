"use strict";
// GET  /api/chat?id=<device id>&after=<ms>   -> new messages, whether the owner is online, owner typing
// POST /api/chat { id, action: "send"|"typing", text, name, page, market }
// The visitor's chat id is their private 128-bit device id (the same kind of ticket number as the payment
// status lookup). Messages are plain text, at most 500 characters, and rate limited per address and per chat.
const L = require("./_lib");
const C = require("./_chat");

module.exports = async (req, res) => {
  if (req.method !== "GET" && req.method !== "POST") return L.send(res, 405, { error: "method" });
  if (!L.sameOrigin(req) || L.tooBig(req)) return L.send(res, 403, { error: "origin" });
  if (!L.configured()) return L.send(res, 503, { error: "not_configured" });
  try {
    return req.method === "GET" ? await C.visitorGet(req, res) : await C.visitorPost(req, res);
  } catch (e) {
    return L.send(res, 500, { error: "server" });
  }
};
