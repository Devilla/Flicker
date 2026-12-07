const express = require("express");
const http = require("http");
const path = require("path");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { Server } = require("socket.io");
const store = require("./store");

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || "dev-secret-change-me";
if (process.env.NODE_ENV === "production" && JWT_SECRET === "dev-secret-change-me") {
  console.error("JWT_SECRET must be set in production");
  process.exit(1);
}
const MAX_STRIKES = 3; // NSFW strikes before a permanent ban
let users = {}; // username(lowercase) -> user; loaded from storage in main()
const logErr = (what) => (err) => console.error(`${what} failed:`, err.message);
const saveUser = (u) => store.saveUser(u).catch(logErr("saveUser"));
const addReport = (r) => store.addReport(r).catch(logErr("addReport"));

const publicUser = (u) => ({ id: u.id, username: u.username, age: u.age, bio: u.bio });

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));
// Self-hosted browser bundles (TensorFlow.js + NSFW model) so nothing loads from a CDN.
app.use("/vendor/nsfwjs", express.static(path.join(__dirname, "node_modules/nsfwjs/dist")));
app.use("/vendor/tfjs", express.static(path.join(__dirname, "node_modules/@tensorflow/tfjs/dist")));

// ---------- Auth ----------
app.post("/api/signup", async (req, res) => {
  const { username, password, age, bio } = req.body || {};
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username || ""))
    return res.status(400).json({ error: "Username: 3-20 letters, numbers or _" });
  if (typeof password !== "string" || password.length < 8)
    return res.status(400).json({ error: "Password must be at least 8 characters" });
  const ageNum = parseInt(age, 10);
  if (!ageNum || ageNum < 18) return res.status(400).json({ error: "You must be 18 or older" });
  const key = username.toLowerCase();
  if (users[key]) return res.status(409).json({ error: "Username already taken" });
  users[key] = {
    id: "u" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    username,
    passwordHash: await bcrypt.hash(password, 10),
    age: ageNum,
    bio: String(bio || "").slice(0, 200),
    strikes: 0,
    banned: false,
  };
  try {
    await store.saveUser(users[key]);
  } catch (err) {
    delete users[key];
    console.error("signup save failed:", err.message);
    return res.status(500).json({ error: "Could not create account, please try again" });
  }
  res.json({ token: sign(users[key]), user: publicUser(users[key]) });
});

app.post("/api/login", async (req, res) => {
  const { username, password } = req.body || {};
  const u = users[String(username || "").toLowerCase()];
  if (!u || !(await bcrypt.compare(String(password || ""), u.passwordHash)))
    return res.status(401).json({ error: "Invalid username or password" });
  if (u.banned) return res.status(403).json({ error: "This account is banned for violating content rules" });
  res.json({ token: sign(u), user: publicUser(u) });
});

const sign = (u) => jwt.sign({ id: u.id, username: u.username }, JWT_SECRET, { expiresIn: "12h" });
const userById = (id) => Object.values(users).find((u) => u.id === id);

// ---------- ICE / TURN ----------
// STUN alone fails for many users behind strict NATs. Configure a TURN service with either:
//   METERED_DOMAIN + METERED_API_KEY   (fetches short-lived credentials from Metered), or
//   TURN_URLS (comma separated) + TURN_USERNAME + TURN_CREDENTIAL   (any TURN server, e.g. coturn)
let iceCache = { at: 0, servers: null };
async function getIceServers() {
  if (iceCache.servers && Date.now() - iceCache.at < 10 * 60 * 1000) return iceCache.servers;
  let servers = [{ urls: "stun:stun.l.google.com:19302" }];
  try {
    if (process.env.METERED_DOMAIN && process.env.METERED_API_KEY) {
      const r = await fetch(`https://${process.env.METERED_DOMAIN}/api/v1/turn/credentials?apiKey=${encodeURIComponent(process.env.METERED_API_KEY)}`);
      if (!r.ok) throw new Error(`Metered responded ${r.status}`);
      servers = await r.json();
    } else if (process.env.TURN_URLS) {
      servers.push({
        urls: process.env.TURN_URLS.split(",").map((x) => x.trim()),
        username: process.env.TURN_USERNAME,
        credential: process.env.TURN_CREDENTIAL,
      });
    }
  } catch (err) {
    console.error("TURN setup failed, falling back to STUN only:", err.message);
    return servers.length ? [{ urls: "stun:stun.l.google.com:19302" }] : servers;
  }
  iceCache = { at: Date.now(), servers };
  return servers;
}

app.get("/api/ice", (req, res) => {
  try {
    jwt.verify((req.headers.authorization || "").replace(/^Bearer /, ""), JWT_SECRET);
  } catch {
    return res.status(401).json({ error: "unauthorized" });
  }
  getIceServers().then((iceServers) => res.json({ iceServers }));
});

// ---------- Realtime ----------
const server = http.createServer(app);
const io = new Server(server);

const online = new Map(); // userId -> { socket, peer: userId|null }
let waiting = null; // userId waiting for a random match

io.use((socket, next) => {
  try {
    const payload = jwt.verify(socket.handshake.auth.token, JWT_SECRET);
    const u = userById(payload.id);
    if (!u || u.banned) return next(new Error("unauthorized"));
    socket.user = u;
    next();
  } catch {
    next(new Error("unauthorized"));
  }
});

function broadcastPresence() {
  const list = [...online.entries()].map(([id, s]) => ({
    ...publicUser(s.user),
    busy: !!s.peer,
  }));
  io.emit("presence", list);
}

function endCall(userId, reason) {
  const me = online.get(userId);
  if (!me || !me.peer) return;
  const peerId = me.peer;
  const peer = online.get(peerId);
  me.peer = null;
  me.socket.emit("call-ended", { reason });
  if (peer) {
    peer.peer = null;
    peer.socket.emit("call-ended", { reason });
  }
  broadcastPresence();
}

function startCall(callerId, calleeId) {
  const a = online.get(callerId), b = online.get(calleeId);
  if (!a || !b || a.peer || b.peer) return false;
  a.peer = calleeId;
  b.peer = callerId;
  a.socket.emit("call-start", { peer: publicUser(b.user), initiator: true });
  b.socket.emit("call-start", { peer: publicUser(a.user), initiator: false });
  broadcastPresence();
  return true;
}

function strike(offenderId, source, details) {
  const u = userById(offenderId);
  if (!u) return;
  u.strikes += 1;
  addReport({ at: new Date().toISOString(), offender: u.username, source, details });
  const off = online.get(offenderId);
  if (u.strikes >= MAX_STRIKES) {
    u.banned = true;
    saveUser(u);
    endCall(offenderId, "A user was removed for sharing inappropriate content.");
    if (off) {
      off.socket.emit("banned");
      off.socket.disconnect(true);
    }
  } else {
    saveUser(u);
    endCall(offenderId, `Call ended: inappropriate content detected (strike ${u.strikes}/${MAX_STRIKES}).`);
    if (off) off.socket.emit("strike", { strikes: u.strikes, max: MAX_STRIKES });
  }
}

io.on("connection", (socket) => {
  const me = socket.user;
  // One session per account: drop any older one.
  const existing = online.get(me.id);
  if (existing) { endCall(me.id, "Signed in elsewhere"); existing.socket.disconnect(true); }
  online.set(me.id, { socket, user: me, peer: null });
  socket.emit("me", publicUser(me));
  broadcastPresence();

  const state = () => online.get(me.id);

  socket.on("invite", ({ to }) => {
    const target = online.get(to);
    if (!target || target.peer || state().peer || to === me.id) return socket.emit("invite-failed");
    target.socket.emit("invite", { from: publicUser(me) });
  });
  socket.on("invite-accept", ({ to }) => { if (!startCall(to, me.id)) socket.emit("invite-failed"); });
  socket.on("invite-decline", ({ to }) => online.get(to)?.socket.emit("invite-declined", { by: me.username }));

  socket.on("random", () => {
    if (state().peer) return;
    if (waiting && waiting !== me.id && online.has(waiting) && !online.get(waiting).peer) {
      const other = waiting; waiting = null;
      startCall(other, me.id);
    } else {
      waiting = me.id;
      socket.emit("waiting");
    }
  });
  socket.on("cancel-random", () => { if (waiting === me.id) waiting = null; });

  // WebRTC signalling relay (only to the current call partner)
  socket.on("signal", (data) => {
    const peerId = state()?.peer;
    if (peerId) online.get(peerId)?.socket.emit("signal", data);
  });

  socket.on("hangup", () => endCall(me.id, "Call ended"));

  // NSFW detection reports from clients
  const lastStrikeAt = new Map();
  socket.on("nsfw", ({ target, score }) => {
    const peerId = state()?.peer;
    if (!peerId || typeof score !== "number" || score < 0.7) return;
    const offender = target === "self" ? me.id : peerId;
    const now = Date.now();
    if (now - (lastStrikeAt.get(offender) || 0) < 10000) return; // one strike per burst
    lastStrikeAt.set(offender, now);
    strike(offender, target === "self" ? "self-scan" : `reported-by:${me.username}`, { score });
  });

  socket.on("report", ({ reason }) => {
    const peerId = state()?.peer;
    if (!peerId) return;
    const off = userById(peerId);
    addReport({ at: new Date().toISOString(), offender: off?.username, source: `manual:${me.username}`, details: { reason: String(reason || "").slice(0, 300) } });
    endCall(me.id, "Call ended after your report. Thank you.");
  });

  socket.on("disconnect", () => {
    if (waiting === me.id) waiting = null;
    if (online.get(me.id)?.socket === socket) {
      endCall(me.id, "The other user disconnected");
      online.delete(me.id);
      broadcastPresence();
    }
  });
});

store.init().then(() => {
  users = store.getUsers();
  server.listen(PORT, () => console.log(`Video dating app on http://localhost:${PORT}`));
}).catch((err) => { console.error("Failed to start:", err); process.exit(1); });
