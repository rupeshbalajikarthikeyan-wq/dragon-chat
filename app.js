(function () {
  const $ = (id) => document.getElementById(id);
  const SESSION_KEY = "dc_session_v2";
  const ROOM_KEY = "dc_room";
  const SHARED_PASSWORD = "232722";
  const BROKER = "wss://broker.hivemq.com:8884/mqtt";
  const CLIENT_PREFIX = "dragonchat-v2-";

  let me = "";
  let room = "";
  let selected = "";
  let client = null;
  let cryptoKey = null;
  let clientId = "";
  let peers = new Map();      // nameLower -> { name, at }
  let contacts = new Set();   // manually added or messaged names
  let messageStore = [];
  let connected = false;

  function makeId() {
    return "m_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 10);
  }
  function lower(s) { return String(s || "").toLowerCase(); }
  function normalizeName(s) { return String(s || "").trim(); }
  function isValidName(s) { return /^[\p{L}\p{N} _.-]{2,24}$/u.test(s); }
  function isValidRoom(s) { return /^[\p{L}\p{N} _.-]{2,32}$/u.test(s); }
  function initial(s) { return (s || "?").trim().slice(0, 1).toUpperCase(); }
  function nowIso() { return new Date().toISOString(); }

  function hash32(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36);
  }
  function roomSlug(s) {
    const raw = String(s || "");
    const clean = raw.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
      .replace(/[^a-z0-9]+/g, "-").replace(/-+/g, "-").slice(0, 28).replace(/^-|-$/g, "");
    return (clean || "x") + "-" + hash32(raw).slice(0, 6);
  }
  function topic() { return "dragonchat/v2/" + roomSlug(room) + "/messages"; }

  function storageKey() { return "dc_v2_msgs_" + roomSlug(room); }
  function contactsKey() { return "dc_v2_contacts_" + roomSlug(room); }

  function loadMessages() {
    try { return JSON.parse(localStorage.getItem(storageKey()) || "[]"); } catch { return []; }
  }
  function saveMessages() {
    try { localStorage.setItem(storageKey(), JSON.stringify(messageStore)); } catch {}
  }
  function loadContacts() {
    try { return new Set(JSON.parse(localStorage.getItem(contactsKey()) || "[]")); } catch { return new Set(); }
  }
  function saveContacts() {
    try { localStorage.setItem(contactsKey(), JSON.stringify([...contacts])); } catch {}
  }
  function getSession() { try { return JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null"); } catch { return null; } }
  function setSession(v) { try { v ? sessionStorage.setItem(SESSION_KEY, JSON.stringify(v)) : sessionStorage.removeItem(SESSION_KEY); } catch {} }

  function setStatus(text, kind) {
    const el = $("statusText");
    el.textContent = text;
    el.className = "status-text " + (kind || "");
    const dot = $("statusDot");
    if (dot) dot.className = "status-dot " + (kind || "");
  }
  function showLoginError(msg) { $("loginError").textContent = msg || ""; }
  function loginView() { $("login").classList.remove("hidden"); $("app").classList.add("hidden"); }
  function appView() {
    $("login").classList.add("hidden");
    $("app").classList.remove("hidden");
    $("myName").textContent = "Signed in as " + me;
    $("roomLabel").textContent = "Room: " + room;
    $("myCode").textContent = me;
    $("shareHint").textContent = "Share room code '" + room + "' and your name '" + me + "' with your friend.";
  }

  // AES-GCM encryption with key derived from room + shared password
  function toBase64(bytes) {
    let s = "";
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }
  function fromBase64(b64) {
    const s = atob(b64);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  async function deriveKey() {
    const material = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(room + "|" + SHARED_PASSWORD), "PBKDF2", false, ["deriveKey"]
    );
    return crypto.subtle.deriveKey(
      { name: "PBKDF2", salt: new TextEncoder().encode("dragon-chat-v2"), iterations: 100000, hash: "SHA-256" },
      material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]
    );
  }
  async function encryptText(text) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const enc = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, cryptoKey, new TextEncoder().encode(text));
    return { iv: toBase64(iv), data: toBase64(new Uint8Array(enc)) };
  }
  async function decryptText(payload) {
    if (!payload || !payload.iv || !payload.data) return null;
    try {
      const dec = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: fromBase64(payload.iv) }, cryptoKey, fromBase64(payload.data)
      );
      return new TextDecoder().decode(dec);
    } catch { return null; }
  }

  function addPeer(name) {
    const clean = normalizeName(name);
    if (!clean || lower(clean) === lower(me) || !isValidName(clean)) return;
    peers.set(lower(clean), { name: clean, at: Date.now() });
    contacts.add(clean);
    saveContacts();
    drawPeople();
  }
  function prunePeers() {
    let changed = false;
    const now = Date.now();
    for (const [k, v] of peers.entries()) {
      if (now - v.at > 45000) { peers.delete(k); changed = true; }
    }
    if (changed) { drawPeople(); updateChatStatus(); }
  }

  function allNames() {
    const names = new Set(contacts);
    for (const v of peers.values()) names.add(v.name);
    for (const m of messageStore) {
      if (lower(m.sender) !== lower(me)) names.add(m.sender);
      if (lower(m.recipient) !== lower(me)) names.add(m.recipient);
    }
    names.delete(me);
    return [...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
  }

  function isOnline(name) {
    const p = peers.get(lower(name));
    return !!(p && Date.now() - p.at < 45000);
  }

  function drawPeople() {
    const root = $("people");
    const q = $("search").value.toLowerCase().trim();
    root.innerHTML = "";
    const matches = allNames().filter((n) => n.toLowerCase().includes(q));
    if (!matches.length) {
      const p = document.createElement("div");
      p.className = "no-people";
      p.textContent = "No contacts yet. Add your friend's name below (same room code + password).";
      root.append(p);
      return;
    }
    matches.forEach((n) => {
      const item = document.createElement("div");
      item.className = "person" + (lower(n) === lower(selected) ? " active" : "");
      const a = document.createElement("div");
      a.className = "avatar";
      a.textContent = initial(n);
      const info = document.createElement("div");
      const b = document.createElement("strong");
      b.textContent = n;
      const s = document.createElement("div");
      s.className = "person-sub";
      s.textContent = isOnline(n) ? "Online" : "Offline / waiting";
      info.append(b, s);
      item.append(a, info);
      item.addEventListener("click", () => openChat(n));
      root.append(item);
    });
  }

  function conversationMessages(otherName) {
    const meL = lower(me), otherL = lower(otherName);
    return messageStore.filter((m) => {
      const s = lower(m.sender), r = lower(m.recipient);
      return (s === meL && r === otherL) || (s === otherL && r === meL);
    }).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || String(a.id).localeCompare(String(b.id)));
  }

  function scrollMessagesToBottom() {
    const box = $("messages");
    box.scrollTop = box.scrollHeight;
  }
  function appendMessage(m) {
    if (!m || !m.id) return;
    if (document.querySelector('[data-message-id="' + CSS.escape(String(m.id)) + '"]')) return;
    const mine = lower(m.sender) === lower(me);
    const b = document.createElement("div");
    b.className = "bubble" + (mine ? " mine" : "");
    b.dataset.messageId = m.id;
    const body = document.createElement("div");
    body.textContent = m.body;
    const meta = document.createElement("small");
    const t = new Date(m.created_at || Date.now());
    const time = isNaN(t.getTime()) ? "" : t.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    meta.textContent = (mine ? "You" : m.sender) + (time ? " \u00B7 " + time : "");
    b.append(body, meta);
    $("messages").append(b);
    scrollMessagesToBottom();
  }
  function renderConversation(name) {
    $("messages").innerHTML = '<div class="day-chip">CONVERSATION</div>';
    conversationMessages(name).forEach(appendMessage);
    scrollMessagesToBottom();
  }
  function updateChatStatus() {
    const el = $("personStatus");
    if (!selected) return;
    el.textContent = isOnline(selected) ? "Connected (live)" : "Offline / waiting for connection";
    el.style.color = isOnline(selected) ? "#6fe3b0" : "";
  }
  function openChat(name) {
    selected = normalizeName(name);
    contacts.add(selected);
    saveContacts();
    $("empty").classList.add("hidden");
    $("thread").classList.remove("hidden");
    $("personName").textContent = selected;
    $("personAvatar").textContent = initial(selected);
    updateChatStatus();
    renderConversation(selected);
    drawPeople();
    publish({ type: "hello", name: me }); // announce so the other side sees us
  }

  function storeMessage(msg) {
    if (!msg || !msg.id) return false;
    if (messageStore.some((m) => m.id === msg.id)) return false;
    messageStore.push(msg);
    if (messageStore.length > 2000) messageStore = messageStore.slice(-2000);
    saveMessages();
    return true;
  }

  function publish(obj) {
    if (!client || !connected) return false;
    try {
      client.publish(topic(), JSON.stringify(obj), { qos: 0 });
      return true;
    } catch (e) {
      console.error("Publish failed", e);
      return false;
    }
  }
  function publishHello() {
    publish({ type: "hello", name: me });
  }
  function publishHistoryFor(targetName) {
    const relevant = messageStore.filter((m) => lower(m.sender) === lower(targetName) || lower(m.recipient) === lower(targetName)).slice(-200);
    if (relevant.length) publish({ type: "history", name: me, to: targetName, messages: relevant });
  }

  async function handlePacket(packet) {
    if (!packet || typeof packet !== "object") return;
    if (packet.type === "hello") {
      const name = normalizeName(packet.name);
      if (!isValidName(name) || lower(name) === lower(me)) return;
      const firstSeen = !peers.has(lower(name));
      addPeer(name);
      updateChatStatus();
      if (firstSeen) {
        publishHello();
        publishHistoryFor(name);
      }
      return;
    }
    if (packet.type === "history") {
      const from = normalizeName(packet.name);
      const to = normalizeName(packet.to);
      if (lower(to) !== lower(me) || !isValidName(from)) return;
      addPeer(from);
      let changed = false;
      for (const m of (packet.messages || [])) {
        if (!m || !m.id) continue;
        const clean = { id: String(m.id), sender: String(m.sender || ""), recipient: String(m.recipient || ""), body: String(m.body || ""), created_at: m.created_at || nowIso() };
        if (storeMessage(clean)) changed = true;
      }
      if (changed && selected && lower(selected) === lower(from)) renderConversation(selected);
      return;
    }
    if (packet.type === "chat") {
      const sender = normalizeName(packet.sender);
      const recipient = normalizeName(packet.recipient);
      if (!isValidName(sender) || lower(recipient) !== lower(me) || lower(sender) === lower(me)) return;
      const body = await decryptText(packet.enc);
      if (body == null) return; // wrong room password or corrupted
      const msg = {
        id: String(packet.id || makeId()),
        sender,
        recipient: me,
        body: String(body).slice(0, 4000),
        created_at: packet.created_at || nowIso()
      };
      if (!storeMessage(msg)) return;
      addPeer(sender);
      if (selected && lower(selected) === lower(sender)) appendMessage(msg);
      updateChatStatus();
    }
  }

  async function connect() {
    if (client) {
      try { client.end(true); } catch {}
      client = null;
    }
    connected = false;
    if (typeof mqtt === "undefined") {
      setStatus("Could not load chat library. Check internet.", "bad");
      return;
    }
    cryptoKey = await deriveKey();
    clientId = CLIENT_PREFIX + Math.random().toString(36).slice(2, 12);
    setStatus("Connecting...", "warn");
    const c = mqtt.connect(BROKER, {
      clientId,
      clean: true,
      keepalive: 25,
      reconnectPeriod: 3000,
      connectTimeout: 15000,
      protocolVersion: 4
    });
    client = c;
    c.on("connect", () => {
      connected = true;
      setStatus("Online (room: " + room + ")", "ok");
      c.subscribe(topic(), { qos: 0 }, (err) => {
        if (err) { setStatus("Could not join room. Retrying...", "bad"); return; }
        publishHello();
        for (const n of contacts) publish({ type: "hello", name: me, to: n });
      });
    });
    c.on("reconnect", () => { connected = false; setStatus("Reconnecting...", "warn"); });
    c.on("offline", () => { connected = false; setStatus("Disconnected. Retrying...", "warn"); });
    c.on("error", (err) => {
      console.error("MQTT error", err);
      setStatus("Connection problem. Retrying...", "warn");
    });
    c.on("message", (t, payload) => {
      if (t !== topic()) return;
      try { handlePacket(JSON.parse(payload.toString())); } catch {}
    });
  }

  async function sendMessage(body) {
    const text = String(body || "").trim();
    if (!text || !selected || !me) return;
    const enc = await encryptText(text);
    const msg = { id: makeId(), sender: me, recipient: selected, body: text, created_at: nowIso() };
    storeMessage(msg);
    appendMessage(msg);
    const ok = publish({ type: "chat", id: msg.id, sender: me, recipient: selected, enc, created_at: msg.created_at });
    if (!ok) setStatus("Not connected. Message saved locally; will retry when online.", "warn");
  }

  function doLogin(name, password, roomCode) {
    const cleanName = normalizeName(name);
    const cleanRoom = normalizeName(roomCode);
    if (!isValidName(cleanName)) throw new Error("Use 2-24 letters, numbers, spaces, dots, underscores or hyphens for your name.");
    if (!isValidRoom(cleanRoom)) throw new Error("Room code must be 2-32 letters/numbers/spaces/.-_");
    if (String(password || "") !== SHARED_PASSWORD) throw new Error("Incorrect password.");
    me = cleanName;
    room = cleanRoom;
    try { localStorage.setItem(ROOM_KEY, room); } catch {}
    messageStore = loadMessages();
    contacts = loadContacts();
    peers.clear();
    setSession({ me, room });
    appView();
    drawPeople();
    connect().catch((e) => setStatus(e.message || "Could not connect.", "bad"));
  }

  // UI events
  $("loginForm").addEventListener("submit", (e) => {
    e.preventDefault();
    showLoginError("");
    try { doLogin($("displayName").value, $("password").value, $("roomCode").value); }
    catch (err) { showLoginError(err.message || "Could not sign in."); }
  });
  $("search").addEventListener("input", drawPeople);
  $("sendForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const input = $("messageInput");
    const body = input.value.trim();
    if (!body) return;
    input.value = "";
    sendMessage(body).catch((err) => console.error(err));
    input.focus();
  });
  $("addFriendForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const name = normalizeName($("friendName").value);
    if (!name) return;
    $("friendName").value = "";
    if (!isValidName(name)) { alert("Invalid name (2-24 letters/numbers/spaces/.-_)"); return; }
    contacts.add(name);
    saveContacts();
    openChat(name);
    publish({ type: "hello", name: me, to: name });
  });
  $("copyInfo").addEventListener("click", async () => {
    const text = "Dragon Chat\nRoom code: " + room + "\nMy name: " + me + "\nPassword: " + SHARED_PASSWORD;
    try { await navigator.clipboard.writeText(text); setStatus("Room info copied. Share with your friend.", "ok"); }
    catch { prompt("Copy this and share with your friend:", text); }
  });
  $("logout").addEventListener("click", () => {
    try { if (client) { client.publish(topic(), JSON.stringify({ type: "bye", name: me })); client.end(true); } } catch {}
    client = null;
    connected = false;
    peers.clear();
    me = "";
    selected = "";
    room = "";
    setSession(null);
    $("messages").innerHTML = "";
    $("messageInput").value = "";
    $("search").value = "";
    $("thread").classList.add("hidden");
    $("empty").classList.remove("hidden");
    setStatus("Offline", "");
    loginView();
  });

  setInterval(() => {
    if (!me || !connected) return;
    prunePeers();
    publishHello();
  }, 15000);

  (function boot() {
    const s = getSession();
    if (s && s.me && s.room && isValidName(s.me) && isValidRoom(s.room)) {
      me = s.me;
      room = s.room;
      messageStore = loadMessages();
      contacts = loadContacts();
      appView();
      drawPeople();
      connect().catch((e) => setStatus(e.message || "Could not connect.", "bad"));
    } else {
      try { const r = localStorage.getItem(ROOM_KEY); if (r) $("roomCode").value = r; } catch {}
      loginView();
    }
  })();
})();
