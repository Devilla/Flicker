const $ = (id) => document.getElementById(id);
const show = (id, on = true) => ($(id).hidden = !on);

let socket, me, token, localStream, pc, model, currentPeer, scanTimers = [];
let pendingCandidates = [], inCall = false, pendingInvite = null;
const NSFW_THRESHOLD = 0.7;     // Porn + Hentai probability that counts as a hit
const HITS_REQUIRED = 2;        // consecutive hits before reporting (reduces false positives)
const SCAN_MS = 1500;
let iceServers = [{ urls: "stun:stun.l.google.com:19302" }]; // replaced by /api/ice (adds TURN when configured)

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
async function enterLobby() {
  show("auth", false); show("lobby", true); show("logout-btn", true);
  connectSocket();
  fetch("/api/ice", { headers: { Authorization: `Bearer ${token}` } })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => { if (d?.iceServers?.length) iceServers = d.iceServers; })
    .catch(() => {});
  try {
    localStream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 }, audio: true });
    $("local").srcObject = localStream;
  } catch {
    $("safety-status").textContent = "Camera and microphone access required";
    $("safety-status").className = "pill bad";
    return;
  }
  loadModel();
}

async function loadModel() {
  try {
    model = await nsfwjs.load();
    $("safety-status").textContent = "Safety check active";
    $("safety-status").className = "pill ok";
    $("random-btn").disabled = false;
    renderUsers(lastPresence);
  } catch (err) {
    console.error(err);
    $("safety-status").textContent = "Safety check failed to load — calls disabled";
    $("safety-status").className = "pill bad";
  }
}

let lastPresence = [];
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
    btn.disabled = u.busy || !model || inCall;
    btn.onclick = () => { socket.emit("invite", { to: u.id }); toast(`Invite sent to ${u.username}…`); };
    d.append(top, bio, btn);
    return d;
  }));
}

$("random-btn").onclick = () => {
  if ($("random-btn").dataset.waiting) { socket.emit("cancel-random"); delete $("random-btn").dataset.waiting; $("random-btn").textContent = "Random match"; return; }
  socket.emit("random");
};

// ---------------- Socket ----------------
function connectSocket() {
  socket = io({ auth: { token } });
  socket.on("connect_error", () => { sessionStorage.removeItem("token"); location.reload(); });
  socket.on("me", (u) => { me = u; $("me").textContent = `${u.username}, ${u.age}`; renderUsers(lastPresence); });
  socket.on("presence", renderUsers);
  socket.on("waiting", () => { $("random-btn").dataset.waiting = "1"; $("random-btn").textContent = "Searching… tap to cancel"; });
  socket.on("invite", ({ from }) => {
    if (!model || inCall || pendingInvite) return socket.emit("invite-decline", { to: from.id });
    pendingInvite = from;
    $("invite-text").textContent = `${from.username}, ${from.age} wants to video chat.`;
    show("invite-modal", true);
  });
  socket.on("invite-declined", ({ by }) => toast(`${by} declined.`));
  socket.on("invite-failed", () => toast("That user isn't available."));
  socket.on("call-start", ({ peer, initiator }) => startCall(peer, initiator));
  socket.on("signal", handleSignal);
  socket.on("call-ended", ({ reason }) => { cleanupCall(); toast(reason || "Call ended"); });
  socket.on("strike", ({ strikes, max }) => { $("strike-msg").textContent = `Warning: inappropriate content detected (${strikes}/${max}). Reaching ${max} bans your account.`; });
  socket.on("banned", () => { cleanupCall(); sessionStorage.removeItem("token"); alert("Your account has been banned for sharing inappropriate content."); location.reload(); });
}

$("invite-accept").onclick = () => { show("invite-modal", false); socket.emit("invite-accept", { to: pendingInvite.id }); pendingInvite = null; };
$("invite-decline").onclick = () => { show("invite-modal", false); socket.emit("invite-decline", { to: pendingInvite.id }); pendingInvite = null; };

// ---------------- WebRTC ----------------
async function startCall(peer, initiator) {
  inCall = true; currentPeer = peer; pendingCandidates = [];
  delete $("random-btn").dataset.waiting; $("random-btn").textContent = "Random match";
  show("invite-modal", false); show("lobby", false); show("call", true);
  $("remote-label").textContent = `${peer.username}, ${peer.age}`;
  $("remote").classList.add("blurred"); $("blur-note").classList.remove("hidden");

  pc = new RTCPeerConnection({ iceServers });
  localStream.getTracks().forEach((t) => pc.addTrack(t, localStream));
  pc.ontrack = (e) => { $("remote").srcObject = e.streams[0]; startScanning(); };
  pc.onicecandidate = (e) => e.candidate && socket.emit("signal", { candidate: e.candidate });
  pc.onconnectionstatechange = () => { if (["failed", "closed"].includes(pc?.connectionState)) socket.emit("hangup"); };

  if (initiator) {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    socket.emit("signal", { description: pc.localDescription });
  }
}

async function handleSignal({ description, candidate }) {
  if (!pc) return;
  if (description) {
    await pc.setRemoteDescription(description);
    for (const c of pendingCandidates) await pc.addIceCandidate(c);
    pendingCandidates = [];
    if (description.type === "offer") {
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      socket.emit("signal", { description: pc.localDescription });
    }
  } else if (candidate) {
    if (pc.remoteDescription) await pc.addIceCandidate(candidate); else pendingCandidates.push(candidate);
  }
}

function cleanupCall() {
  scanTimers.forEach(clearInterval); scanTimers = [];
  if (pc) { pc.onconnectionstatechange = null; pc.close(); pc = null; }
  $("remote").srcObject = null;
  inCall = false; currentPeer = null;
  show("call", false); show("lobby", true);
  renderUsers(lastPresence);
}

$("hangup-btn").onclick = () => socket.emit("hangup");
$("report-btn").onclick = () => {
  const reason = prompt("What's the problem? (optional)");
  if (reason !== null) socket.emit("report", { reason });
};
$("mute-btn").onclick = (e) => { const t = localStream.getAudioTracks()[0]; t.enabled = !t.enabled; e.target.textContent = t.enabled ? "Mute" : "Unmute"; };
$("cam-btn").onclick = (e) => { const t = localStream.getVideoTracks()[0]; t.enabled = !t.enabled; e.target.textContent = t.enabled ? "Camera off" : "Camera on"; };

// ---------------- NSFW moderation ----------------
// Both sides scan: your own camera before it causes harm, and the incoming video as a second check.
// The remote video stays blurred until its first clean scan.
function nsfwScore(predictions) {
  const p = Object.fromEntries(predictions.map((x) => [x.className, x.probability]));
  return (p.Porn || 0) + (p.Hentai || 0);
}

function watch(videoEl, target) {
  let hits = 0, busy = false, cleanScans = 0;
  const id = setInterval(async () => {
    if (busy || !model || videoEl.readyState < 2 || !videoEl.videoWidth) return;
    busy = true;
    try {
      const score = nsfwScore(await model.classify(videoEl));
      if (score >= NSFW_THRESHOLD) {
        hits += 1; cleanScans = 0;
        if (target === "peer") { $("remote").classList.add("blurred"); $("blur-note").classList.remove("hidden"); }
        if (hits >= HITS_REQUIRED) { socket.emit("nsfw", { target, score }); hits = 0; }
      } else {
        hits = 0; cleanScans += 1;
        if (target === "peer" && cleanScans >= 1) { $("remote").classList.remove("blurred"); $("blur-note").classList.add("hidden"); }
      }
    } catch (err) { console.error("scan failed", err); }
    busy = false;
  }, SCAN_MS);
  scanTimers.push(id);
}

function startScanning() {
  scanTimers.forEach(clearInterval); scanTimers = [];
  watch($("local"), "self");
  watch($("remote"), "peer");
}

// ---------------- Logout ----------------
$("logout-btn").onclick = () => {
  try { socket?.emit("hangup"); } catch {}
  cleanupCall();
  socket?.disconnect();
  localStream?.getTracks().forEach((t) => t.stop());
  sessionStorage.removeItem("token");
  location.reload();
};

// ---------------- Boot ----------------
token = sessionStorage.getItem("token");
if (token) enterLobby();
