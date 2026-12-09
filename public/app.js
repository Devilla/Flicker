const $ = (id) => document.getElementById(id);
const show = (id, on = true) => ($(id).hidden = !on);

let socket, me, token, lkRoom, currentPeer, pendingInvite = null, matchUser = null;
let inCall = false, callsReady = false, lastPresence = [], matches = [], deck = [], tab = "online";

function toast(msg, ms = 4000) {
  const t = $("toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), ms);
}

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { sessionStorage.removeItem("token"); location.reload(); }
  return { ok: res.ok, status: res.status, data };
}

// ---------------- Auth ----------------
let mode = "login";
function setMode(m) {
  mode = m;
  $("tab-login").classList.toggle("active", m === "login");
  $("tab-signup").classList.toggle("active", m === "signup");
  show("signup-only", m === "signup");
  $("auth-submit").textContent = m === "login" ? "Log in" : "Create account";
  $("auth-error").textContent = "";
}
$("tab-login").onclick = () => setMode("login");
$("tab-signup").onclick = () => setMode("signup");

$("auth-form").onsubmit = async (e) => {
  e.preventDefault();
  const body = { username: $("username").value.trim(), password: $("password").value };
  if (mode === "signup") { body.age = $("age").value; body.bio = $("bio").value; }
  const res = await fetch(`/api/${mode}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) { $("auth-error").textContent = data.error || "Something went wrong"; return; }
  token = data.token;
  sessionStorage.setItem("token", token);
  enterLobby();
};

// ---- Sign in with Google ----
let googleCredential = null;
async function googleAuth(extra = {}) {
  const res = await fetch("/api/google", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ credential: googleCredential, ...extra }) });
  const data = await res.json();
  if (!res.ok) { $(extra.username ? "g-error" : "auth-error").textContent = data.error || "Google sign-in failed"; return; }
  if (data.needsProfile) {
    $("auth-form").hidden = true; $("google-wrap").hidden = true; document.querySelector(".tabs").hidden = true;
    $("g-username").value = data.suggestedUsername; show("google-profile", true);
    return;
  }
  token = data.token;
  sessionStorage.setItem("token", token);
  enterLobby();
}
$("google-profile").onsubmit = (e) => {
  e.preventDefault();
  googleAuth({ username: $("g-username").value.trim(), age: $("g-age").value, bio: $("g-bio").value });
};
(async function initGoogle() {
  try {
    const { googleClientId } = await (await fetch("/api/config")).json();
    if (!googleClientId) return;
    await new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://accounts.google.com/gsi/client"; s.async = true; s.onload = resolve; s.onerror = reject;
      document.head.append(s);
    });
    google.accounts.id.initialize({ client_id: googleClientId, callback: (r) => { googleCredential = r.credential; googleAuth(); } });
    google.accounts.id.renderButton($("google-btn"), { theme: "outline", size: "large", text: "continue_with", width: 300 });
    $("google-wrap").hidden = false;
  } catch { /* Google unavailable: password login still works */ }
})();

// ---------------- Avatars ----------------
function avatarGradient(name) {
  let h = 0; for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `linear-gradient(135deg, hsl(${h} 75% 58%), hsl(${(h + 50) % 360} 70% 48%))`;
}
function makeAvatar(u, status) {
  const av = document.createElement("div");
  av.className = "avatar" + (u.photo ? " has-photo" : "");
  if (u.photo) {
    const img = document.createElement("img"); img.src = u.photo; img.alt = ""; img.loading = "lazy";
    av.append(img);
  } else {
    av.style.background = avatarGradient(u.username);
    av.textContent = u.username.charAt(0).toUpperCase();
  }
  if (status) { const dot = document.createElement("span"); dot.className = "dot" + (status === "busy" ? " busy" : ""); av.append(dot); }
  return av;
}

// ---------------- Lobby ----------------
function enterLobby() {
  show("auth", false); show("lobby", true); show("logout-btn", true);
  connectSocket();
  refreshMatches();
}

function setCallsReady(ready) {
  callsReady = ready;
  const pill = $("safety-status");
  pill.textContent = ready ? "Server-side safety check active" : "Safety check starting… calls unavailable";
  pill.className = "pill " + (ready ? "ok" : "bad");
  $("random-btn").disabled = !ready || inCall || !me?.photo;
  renderUsers(lastPresence);
  renderMatches();
}

function updateMe() {
  const box = $("me"); box.replaceChildren();
  if (me) {
    const av = makeAvatar(me); av.style.width = av.style.height = "30px"; av.style.fontSize = ".8rem";
    box.style.cssText = "display:inline-flex;align-items:center;gap:8px";
    box.append(av, document.createTextNode(`${me.username}, ${me.age}`));
  }
  show("photo-banner", !!me && !me.photo);
  $("random-btn").disabled = !callsReady || inCall || !me?.photo;
  renderProfile();
}

function setTab(name) {
  tab = name;
  document.querySelectorAll(".subtabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  for (const p of ["online", "discover", "matches", "profile"]) show(`pane-${p}`, p === name);
  if (name === "discover") loadDeck();
  if (name === "matches") { refreshMatches(); $("match-badge").hidden = true; }
}
document.querySelectorAll(".subtabs button").forEach((b) => (b.onclick = () => setTab(b.dataset.tab)));
$("banner-btn").onclick = () => setTab("profile");

function inviteBtn(u, label = "Start video chat") {
  const btn = document.createElement("button");
  const online = u.online !== false;
  btn.textContent = u.busy ? "In a call" : online ? label : "Offline";
  btn.disabled = u.busy || !online || !callsReady || inCall || !me?.photo;
  btn.onclick = () => { socket.emit("invite", { to: u.id }); toast(`Invite sent to ${u.username}…`); };
  return btn;
}

function renderUsers(list) {
  lastPresence = list;
  const others = list.filter((u) => u.id !== me?.id);
  show("empty", others.length === 0);
  $("online-count").textContent = others.length ? `${others.length} ${others.length === 1 ? "person" : "people"}` : "";
  $("users").replaceChildren(...others.map((u) => {
    const d = document.createElement("div"); d.className = "user";
    const top = document.createElement("div"); top.className = "top";
    const who = document.createElement("div"); who.className = "who";
    const name = document.createElement("b"); name.textContent = u.username;
    const sub = document.createElement("small"); sub.textContent = `${u.age} · ${u.busy ? "In a call" : "Online"}`;
    who.append(name, sub);
    top.append(makeAvatar(u, u.busy ? "busy" : "online"), who);
    const bio = document.createElement("p"); bio.textContent = u.bio || "No bio yet.";
    d.append(top, bio, inviteBtn({ ...u, online: true }));
    return d;
  }));
}

$("random-btn").onclick = () => {
  const b = $("random-btn");
  if (b.dataset.waiting) { socket.emit("cancel-random"); delete b.dataset.waiting; b.textContent = "Random match"; return; }
  socket.emit("random");
};

// ---------------- Discover (like / pass) ----------------
async function loadDeck() {
  const r = await api("/api/discover");
  if (r.status === 403) { deck = []; renderDeck("photo"); return; }
  deck = r.data.users || [];
  renderDeck();
}

function renderDeck(reason) {
  const box = $("deck"); box.replaceChildren();
  const u = deck[0];
  if (!u) {
    const e = document.createElement("div"); e.className = "empty";
    e.innerHTML = reason === "photo"
      ? "<b>Add a profile photo to start discovering people</b>"
      : "<b>You're all caught up</b><br><span class='note'>Check back soon for new people, or see who's online now.</span>";
    box.append(e);
    return;
  }
  const card = document.createElement("div"); card.className = "deck-card";
  const photo = document.createElement("div"); photo.className = "deck-photo";
  const img = document.createElement("img"); img.src = u.photo; img.alt = `${u.username}'s photo`;
  photo.append(img);
  if (u.online) { const t = document.createElement("span"); t.className = "tag"; t.textContent = "Online now"; photo.append(t); }
  const info = document.createElement("div"); info.className = "deck-info";
  const h = document.createElement("h3"); h.textContent = `${u.username}, ${u.age}`;
  const p = document.createElement("p"); p.textContent = u.bio || "No bio yet.";
  info.append(h, p);
  const actions = document.createElement("div"); actions.className = "deck-actions";
  const pass = document.createElement("button"); pass.className = "pass-btn"; pass.textContent = "Pass"; pass.onclick = () => swipe(false);
  const like = document.createElement("button"); like.textContent = "Like"; like.onclick = () => swipe(true);
  actions.append(pass, like);
  card.append(photo, info, actions);
  box.append(card);
}

async function swipe(like) {
  const u = deck[0]; if (!u) return;
  const r = await api("/api/swipe", { to: u.id, like });
  if (!r.ok) { toast(r.data.error || "Could not save that. Try again."); return; }
  deck.shift();
  if (r.data.match) showMatch(r.data.user);
  if (deck.length) renderDeck(); else loadDeck();
}

// ---------------- Matches ----------------
async function refreshMatches() {
  const r = await api("/api/matches");
  if (r.ok) { matches = r.data.users; renderMatches(); }
}

function renderMatches() {
  show("matches-empty", matches.length === 0);
  $("matches-count").textContent = matches.length ? String(matches.length) : "";
  $("matches").replaceChildren(...matches.map((m) => {
    const live = lastPresence.find((p) => p.id === m.id); // presence is the live source of truth
    const u = { ...m, online: !!live, busy: !!live?.busy };
    const d = document.createElement("div"); d.className = "user";
    const img = document.createElement("img"); img.className = "photo"; img.src = u.photo; img.alt = `${u.username}'s photo`; img.loading = "lazy";
    const top = document.createElement("div"); top.className = "who";
    const name = document.createElement("b"); name.textContent = `${u.username}, ${u.age}`;
    const sub = document.createElement("small"); sub.textContent = u.busy ? "In a call" : u.online ? "Online now" : "Offline";
    top.append(name, sub);
    d.append(img, top, inviteBtn(u));
    return d;
  }));
}

function showMatch(u) {
  matchUser = u;
  $("match-me").replaceChildren(makeAvatar(me));
  $("match-them").replaceChildren(makeAvatar(u));
  $("match-text").textContent = `You and ${u.username} liked each other.`;
  const live = lastPresence.find((p) => p.id === u.id);
  const b = $("match-call");
  b.disabled = !live || live.busy || !callsReady || inCall;
  b.textContent = live ? (live.busy ? "In a call" : "Video chat now") : "Offline right now";
  show("match-modal", true);
  refreshMatches();
}
$("match-close").onclick = () => show("match-modal", false);
$("match-call").onclick = () => { show("match-modal", false); socket.emit("invite", { to: matchUser.id }); toast(`Invite sent to ${matchUser.username}…`); };

// ---------------- Profile ----------------
function renderProfile() {
  const box = $("profile-photo"); box.replaceChildren();
  if (me?.photo) { const img = document.createElement("img"); img.src = me.photo; img.alt = "Your photo"; box.append(img); }
  else box.textContent = "No photo yet";
  $("photo-btn").textContent = me?.photo ? "Change photo" : "Upload photo";
  if (document.activeElement !== $("bio-edit")) $("bio-edit").value = me?.bio || "";
}

// Resize in the browser (max 640px) and re-encode as JPEG; the server validates and scans it again.
function resizeToJpeg(file, max = 640) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL("image/jpeg", 0.85));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Couldn't read that image.")); };
    img.src = url;
  });
}

$("photo-btn").onclick = () => $("photo-input").click();
$("photo-input").onchange = async (e) => {
  const file = e.target.files[0]; e.target.value = "";
  if (!file) return;
  const msg = $("photo-msg"); msg.style.color = "var(--muted)"; msg.textContent = "Uploading and checking your photo…";
  $("photo-btn").disabled = true;
  try {
    const image = await resizeToJpeg(file);
    const r = await api("/api/photo", { image });
    if (r.ok) { msg.textContent = ""; toast("Photo updated"); }
    else { msg.style.color = ""; msg.textContent = r.data.error || "Upload failed."; }
  } catch (err) {
    msg.style.color = ""; msg.textContent = err.message;
  }
  $("photo-btn").disabled = false;
};
$("bio-save").onclick = async () => {
  const r = await api("/api/profile", { bio: $("bio-edit").value });
  $("bio-msg").textContent = r.ok ? "Saved." : "Couldn't save.";
};

// ---------------- Socket ----------------
function connectSocket() {
  socket = io({ auth: { token } });
  socket.on("connect_error", () => { sessionStorage.removeItem("token"); location.reload(); });
  socket.on("me", (u) => {
    const first = !me;
    me = u; updateMe(); setCallsReady(!!u.moderation);
    if (first && !u.photo) setTab("profile"); // new accounts start by adding a photo
  });
  socket.on("moderation", ({ ready }) => setCallsReady(!!ready));
  socket.on("presence", (list) => { renderUsers(list); renderMatches(); });
  socket.on("need-photo", () => { toast("Add a profile photo first."); setTab("profile"); });
  socket.on("match", ({ user }) => {
    showMatch(user);
    if (tab !== "matches") { const b = $("match-badge"); b.textContent = "new"; b.hidden = false; }
  });
  socket.on("waiting", () => { $("random-btn").dataset.waiting = "1"; $("random-btn").textContent = "Searching… tap to cancel"; });
  socket.on("invite", ({ from }) => {
    if (!callsReady || inCall || pendingInvite) return socket.emit("invite-decline", { to: from.id });
    pendingInvite = from;
    $("invite-text").textContent = `${from.username}, ${from.age} wants to video chat.`;
    show("invite-modal", true);
  });
  socket.on("invite-declined", ({ by }) => toast(`${by} declined.`));
  socket.on("invite-failed", () => toast("That user isn't available."));
  socket.on("call-failed", ({ reason }) => toast(reason || "Could not start the call."));
  socket.on("call-start", startCall);
  socket.on("peer-verified", () => setRemoteBlur(false));
  socket.on("peer-flagged", () => setRemoteBlur(true));
  socket.on("call-ended", ({ reason }) => { cleanupCall(); toast(reason || "Call ended"); });
  socket.on("strike", ({ strikes, max }) => { $("strike-msg").textContent = `Warning: inappropriate content detected (${strikes}/${max}). Reaching ${max} bans your account.`; });
  socket.on("banned", () => { cleanupCall(); sessionStorage.removeItem("token"); alert("Your account has been banned for sharing inappropriate content."); location.reload(); });
}

$("invite-accept").onclick = () => { show("invite-modal", false); socket.emit("invite-accept", { to: pendingInvite.id }); pendingInvite = null; };
$("invite-decline").onclick = () => { show("invite-modal", false); socket.emit("invite-decline", { to: pendingInvite.id }); pendingInvite = null; };

// ---------------- Call (LiveKit) ----------------
function setRemoteBlur(blurred) {
  $("remote").classList.toggle("blurred", blurred);
  $("blur-note").classList.toggle("hidden", !blurred);
  $("blur-note").textContent = "Running safety check…";
}

async function startCall({ peer, url, token: lkToken }) {
  inCall = true; currentPeer = peer;
  const b = $("random-btn"); delete b.dataset.waiting; b.textContent = "Random match"; b.disabled = true;
  show("invite-modal", false); show("match-modal", false); show("lobby", false); show("call", true);
  $("remote-label").textContent = `${peer.username}, ${peer.age}`;
  setRemoteBlur(true); // stays blurred until the server confirms the stream is clean
  $("mute-btn").textContent = "Mute"; $("cam-btn").textContent = "Camera off";

  const { Room, RoomEvent, Track } = LivekitClient;
  const room = new Room({ adaptiveStream: true });
  lkRoom = room;
  room.on(RoomEvent.TrackSubscribed, (track) => {
    if (track.kind === Track.Kind.Video) track.attach($("remote"));
    else document.body.appendChild(track.attach()); // remote audio
  });
  room.on(RoomEvent.TrackUnsubscribed, (track) => track.detach().forEach((el) => { if (el.tagName === "AUDIO") el.remove(); }));
  room.on(RoomEvent.Disconnected, () => { if (lkRoom === room) socket.emit("hangup"); });

  try {
    await room.connect(url, lkToken);
    await room.localParticipant.setMicrophoneEnabled(true);
    await room.localParticipant.setCameraEnabled(true);
    const camPub = room.localParticipant.getTrackPublication(Track.Source.Camera);
    camPub?.track?.attach($("local"));
  } catch (err) {
    console.error(err);
    toast("Couldn't start your camera or microphone. Check browser permissions.");
    socket.emit("hangup");
  }
}

function cleanupCall() {
  const room = lkRoom; lkRoom = null;
  if (room) { room.removeAllListeners(); room.disconnect(); }
  document.querySelectorAll("body > audio").forEach((el) => el.remove());
  $("remote").srcObject = null; $("local").srcObject = null;
  inCall = false; currentPeer = null;
  show("call", false); show("lobby", true);
  setCallsReady(callsReady);
}

$("hangup-btn").onclick = () => socket.emit("hangup");
$("next-btn").onclick = () => socket.emit("next");
$("report-btn").onclick = () => {
  const reason = prompt("What's the problem? (optional)");
  if (reason !== null) socket.emit("report", { reason });
};
$("mute-btn").onclick = async (e) => {
  const lp = lkRoom?.localParticipant; if (!lp) return;
  const on = !lp.isMicrophoneEnabled;
  await lp.setMicrophoneEnabled(on);
  e.target.textContent = on ? "Mute" : "Unmute";
};
$("cam-btn").onclick = async (e) => {
  const lp = lkRoom?.localParticipant; if (!lp) return;
  const on = !lp.isCameraEnabled;
  await lp.setCameraEnabled(on);
  if (on) lp.getTrackPublication(LivekitClient.Track.Source.Camera)?.track?.attach($("local"));
  e.target.textContent = on ? "Camera off" : "Camera on";
};

// ---------------- Logout ----------------
$("logout-btn").onclick = () => {
  try { socket?.emit("hangup"); } catch {}
  cleanupCall();
  socket?.disconnect();
  sessionStorage.removeItem("token");
  location.reload();
};

// ---------------- Boot ----------------
token = sessionStorage.getItem("token");
if (token) enterLobby();
