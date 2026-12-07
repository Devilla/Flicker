const $ = (id) => document.getElementById(id);
const show = (id, on = true) => ($(id).hidden = !on);

let socket, me, token, lkRoom, currentPeer, pendingInvite = null;
let inCall = false, callsReady = false, lastPresence = [];

function toast(msg, ms = 4000) {
  const t = $("toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), ms);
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

// ---------------- Lobby ----------------
function enterLobby() {
  show("auth", false); show("lobby", true); show("logout-btn", true);
  connectSocket();
}

function setCallsReady(ready) {
  callsReady = ready;
  const pill = $("safety-status");
  pill.textContent = ready ? "Server-side safety check active" : "Safety check starting… calls unavailable";
  pill.className = "pill " + (ready ? "ok" : "bad");
  $("random-btn").disabled = !ready || inCall;
  renderUsers(lastPresence);
}

function avatarGradient(name) {
  let h = 0; for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 360;
  return `linear-gradient(135deg, hsl(${h} 75% 58%), hsl(${(h + 50) % 360} 70% 48%))`;
}

function renderUsers(list) {
  lastPresence = list;
  const others = list.filter((u) => u.id !== me?.id);
  show("empty", others.length === 0);
  $("online-count").textContent = others.length ? `${others.length} ${others.length === 1 ? "person" : "people"}` : "";
  $("users").replaceChildren(...others.map((u) => {
    const d = document.createElement("div"); d.className = "user";
    const top = document.createElement("div"); top.className = "top";
    const av = document.createElement("div"); av.className = "avatar";
    av.style.background = avatarGradient(u.username);
    av.textContent = u.username.charAt(0).toUpperCase();
    const dot = document.createElement("span"); dot.className = "dot" + (u.busy ? " busy" : "");
    av.append(dot);
    const who = document.createElement("div"); who.className = "who";
    const name = document.createElement("b"); name.textContent = u.username;
    const sub = document.createElement("small"); sub.textContent = `${u.age} · ${u.busy ? "In a call" : "Online"}`;
    who.append(name, sub);
    top.append(av, who);
    const bio = document.createElement("p"); bio.textContent = u.bio || "No bio yet.";
    const btn = document.createElement("button");
    btn.textContent = u.busy ? "In a call" : "Start video chat";
    btn.disabled = u.busy || !callsReady || inCall;
    btn.onclick = () => { socket.emit("invite", { to: u.id }); toast(`Invite sent to ${u.username}…`); };
    d.append(top, bio, btn);
    return d;
  }));
}

$("random-btn").onclick = () => {
  const b = $("random-btn");
  if (b.dataset.waiting) { socket.emit("cancel-random"); delete b.dataset.waiting; b.textContent = "Random match"; return; }
  socket.emit("random");
};

// ---------------- Socket ----------------
function connectSocket() {
  socket = io({ auth: { token } });
  socket.on("connect_error", () => { sessionStorage.removeItem("token"); location.reload(); });
  socket.on("me", (u) => { me = u; $("me").textContent = `${u.username}, ${u.age}`; setCallsReady(!!u.moderation); });
  socket.on("moderation", ({ ready }) => setCallsReady(!!ready));
  socket.on("presence", renderUsers);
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
  show("invite-modal", false); show("lobby", false); show("call", true);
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
