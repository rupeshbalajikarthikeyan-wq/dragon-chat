(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const SESSION_KEY = "dc_v3_session";
  const ROOM_KEY = "dc_v3_room";
  const PASSWORD_KEY = "dc_v3_password";
  const DEFAULT_PASSWORD = "232722";
  const OWNER_CODE = "rupeshbalaji 2400";
  const BROKER = "wss://broker.hivemq.com:8884/mqtt";
  const CLIENT_PREFIX = "dragonchat-v3-";
  const CHUNK_SIZE = 64 * 1024;                 // 64 KB raw per chunk (~87 KB base64)
  const MAX_FILE_BYTES = 25 * 1024 * 1024 * 1024; // 25 GB selection limit
  const MEMORY_FILE_LIMIT = 200 * 1024 * 1024;  // 200 MB in-memory download cap

  let me = "";
  let room = "";
  let selected = "";
  let client = null;
  let loginClient = null;
  let cryptoKey = null;
  let peers = new Map();      // nameLower -> { name, at }
  let contacts = new Set();
  let messageStore = [];
  let connected = false;
  let transfers = new Map();  // transferId -> state
  let ownerUnlocked = false;
  let appOwnerUnlocked = false;

  // ---------- helpers ----------
  const lower = (s) => String(s || "").toLowerCase();
  const normalizeName = (s) => String(s || "").trim();
  const isValidName = (s) => /^[\p{L}\p{N} _.-]{2,24}$/u.test(s);
  const isValidRoom = (s) => /^[\p{L}\p{N} _.-]{2,32}$/u.test(s);
  const initial = (s) => (s || "?").trim().slice(0, 1).toUpperCase();
  const nowIso = () => new Date().toISOString();
  function makeId() { return "m_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 10); }
  function hash32(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36);
  }
  function slug(s) {
    const raw = String(s || "");
    const clean = raw.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
      .replace(/[^a-z0-9]+/g, "-").replace(/-+/g, "-").slice(0, 28).replace(/^-|-$/g, "");
    return (clean || "x") + "-" + hash32(raw).slice(0, 6);
  }
  function getPassword() {
    try { return localStorage.getItem(PASSWORD_KEY) || DEFAULT_PASSWORD; } catch { return DEFAULT_PASSWORD; }
  }
  function setPassword(p) {
    try { localStorage.setItem(PASSWORD_KEY, p); } catch {}
    const el = $("password");
    if (el) el.value = p;
  }
  function isOwnerCode(v) { return normalizeName(v).toLowerCase() === OWNER_CODE.toLowerCase(); }
  function fmtSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MB";
    return (n / (1024 * 1024 * 1024)).toFixed(2) + " GB";
  }
  function escapeHtml(s) {
    return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  // ---------- storage (per display name = their own old chat) ----------
  function topic() { return "dragonchat/v3/" + slug(room) + "/messages"; }
  function chatKey(name) { return "dc_v3_chats_" + slug(name); }
  function contactsKey(name) { return "dc_v3_contacts_" + slug(name); }
  function loadMessages(name) {
    try { return JSON.parse(localStorage.getItem(chatKey(name)) || "[]"); } catch { return []; }
  }
  function saveMessages() {
    if (!me) return;
    try { localStorage.setItem(chatKey(me), JSON.stringify(messageStore)); } catch {}
  }
  function loadContacts(name) {
    try { return new Set(JSON.parse(localStorage.getItem(contactsKey(name)) || "[]")); } catch { return new Set(); }
  }
  function saveContacts() {
    if (!me) return;
    try { localStorage.setItem(contactsKey(me), JSON.stringify([...contacts])); } catch {}
  }
  function getSession() { try { return JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null"); } catch { return null; } }
  function setSession(v) { try { v ? sessionStorage.setItem(SESSION_KEY, JSON.stringify(v)) : sessionStorage.removeItem(SESSION_KEY); } catch {} }

  function migrateLegacy(name, currentRoom) {
    try {
      if (localStorage.getItem(chatKey(name)) !== null) return;
      const merged = [];
      const old1 = JSON.parse(localStorage.getItem("dc_messages") || "[]");
      const old2 = JSON.parse(localStorage.getItem("dc_v2_msgs_" + slug(currentRoom)) || "[]");
      for (const m of [...old1, ...old2]) {
        if (m && m.id && (lower(m.sender) === lower(name) || lower(m.recipient) === lower(name))) {
          merged.push({ ...m, room: m.room || currentRoom });
        }
      }
      if (merged.length) {
        localStorage.setItem(chatKey(name), JSON.stringify(merged));
        const c = new Set(JSON.parse(localStorage.getItem("dc_people") || "[]"));
        const oldContacts = JSON.parse(localStorage.getItem("dc_v2_contacts_" + slug(currentRoom)) || "[]");
        oldContacts.forEach((n) => c.add(n));
        localStorage.setItem(contactsKey(name), JSON.stringify([...c]));
      }
    } catch {}
  }

  // ---------- crypto ----------
  function toBase64(bytes) {
    let s = "";
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
    return btoa(s);
  }
  function fromBase64(b64) {
    const s = atob(b64);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  async function deriveKey(pass, r) {
    const material = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode((r || room) + "|" + pass), "PBKDF2", false, ["deriveKey"]
    );
    return crypto.subtle.deriveKey(
      { name: "PBKDF2", salt: new TextEncoder().encode("dragon-chat-v3"), iterations: 100000, hash: "SHA-256" },
      material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]
    );
  }
  async function encryptBytesWith(key, data) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const enc = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data);
    return { iv: toBase64(iv), data: toBase64(new Uint8Array(enc)) };
  }
  async function decryptBytesWith(key, payload) {
    if (!payload || !payload.iv || !payload.data) return null;
    try {
      const buf = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(payload.iv) }, key, fromBase64(payload.data));
      return new Uint8Array(buf);
    } catch { return null; }
  }
  async function encryptText(text) { return encryptBytesWith(cryptoKey, new TextEncoder().encode(text)); }
  async function decryptText(payload) {
    const bytes = await decryptBytesWith(cryptoKey, payload);
    return bytes == null ? null : new TextDecoder().decode(bytes);
  }

  // ---------- UI basics ----------
  function setStatus(text, kind) {
    const el = $("statusText");
    if (!el) return;
    el.textContent = text;
    el.className = "status-text " + (kind || "");
    const dot = $("statusDot");
    if (dot) dot.className = "status-dot " + (kind || "");
  }
  function showLoginError(msg) { $("loginError").textContent = msg || ""; }
  function loginView() {
    $("login").classList.remove("hidden");
    $("app").classList.add("hidden");
    startLoginListener();
  }
  function appView() {
    stopLoginListener();
    $("login").classList.add("hidden");
    $("app").classList.remove("hidden");
    $("myName").textContent = "Signed in as " + me;
    $("roomLabel").textContent = "Room: " + room;
    $("myCode").textContent = me;
    $("shareHint").textContent = "Share room code '" + room + "' and your name '" + me + "' with your friend.";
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
  function isOnline(name) {
    const p = peers.get(lower(name));
    return !!(p && Date.now() - p.at < 45000);
  }
  function inRoom(m) { return !m.room || m.room === room; }

  function allNames() {
    const names = new Set(contacts);
    for (const v of peers.values()) names.add(v.name);
    for (const m of messageStore) {
      if (!inRoom(m)) continue;
      if (lower(m.sender) !== lower(me)) names.add(m.sender);
      if (lower(m.recipient) !== lower(me)) names.add(m.recipient);
    }
    names.delete(me);
    return [...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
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
      if (!inRoom(m)) return false;
      const s = lower(m.sender), r = lower(m.recipient);
      return (s === meL && r === otherL) || (s === otherL && r === meL);
    }).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || String(a.id).localeCompare(String(b.id)));
  }
  function scrollMessagesToBottom() {
    const box = $("messages");
    box.scrollTop = box.scrollHeight;
  }
  function timeLabel(createdAt) {
    const t = new Date(createdAt || Date.now());
    return isNaN(t.getTime()) ? "" : t.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function appendMessage(m) {
    if (!m || !m.id) return;
    if (document.querySelector('[data-message-id="' + CSS.escape(String(m.id)) + '"]')) return;
    const mine = lower(m.sender) === lower(me);
    const b = document.createElement("div");
    b.className = "bubble" + (mine ? " mine" : "");
    b.dataset.messageId = m.id;
    const time = timeLabel(m.created_at);
    const metaLine = (mine ? "You" : m.sender) + (time ? " \u00B7 " + time : "");

    if (m.type === "file" || m.type === "file-start") {
      const tr = transfers.get(m.transferId || m.id);
      const name = m.filename || (tr && tr.name) || "file";
      const size = m.size || (tr && tr.size) || 0;
      const box = document.createElement("div");
      box.className = "file-box";
      box.innerHTML =
        '<div class="file-icon">&#128206;</div>' +
        '<div class="file-info"><div class="file-name">' + escapeHtml(name) + '</div>' +
        '<div class="file-size">' + fmtSize(size) + '</div>' +
        '<div class="file-progress"><span style="width:0%"></span></div>' +
        '<div class="file-msg"></div><div class="file-actions"></div></div>';
      b.append(box);
      const small = document.createElement("small");
      small.textContent = metaLine;
      b.append(small);
      if (tr) bindTransferUI(tr, box);
      else {
        box.querySelector(".file-msg").textContent = "File message (download expired — resend the file)";
      }
    } else {
      const body = document.createElement("div");
      body.textContent = m.body;
      const small = document.createElement("small");
      small.textContent = metaLine;
      b.append(body, small);
    }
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
    el.style.color = isOnline(selected) ? "#56f0ff" : "";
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
    publish({ type: "hello", name: me, to: selected });
  }

  function storeMessage(msg) {
    if (!msg || !msg.id) return false;
    if (messageStore.some((m) => m.id === msg.id)) return false;
    messageStore.push({ ...msg, room: msg.room || room });
    if (messageStore.length > 4000) messageStore = messageStore.slice(-4000);
    saveMessages();
    return true;
  }

  // ---------- MQTT ----------
  function publishOn(obj, mq, topicName) {
    if (!mq || !mq.connected) return false;
    try { mq.publish(topicName, JSON.stringify(obj), { qos: 0 }); return true; }
    catch (e) { console.error("Publish failed", e); return false; }
  }
  function publish(obj, c) {
    return publishOn(obj, c || client, topic());
  }
  function publishHello() { publish({ type: "hello", name: me }); }
  async function publishHistoryFor(targetName) {
    const relevant = messageStore.filter((m) =>
      inRoom(m) && (lower(m.sender) === lower(targetName) || lower(m.recipient) === lower(targetName))
    ).slice(-100);
    if (!relevant.length) return;
    const enc = await encryptText(JSON.stringify(relevant));
    if (enc) publish({ type: "history", name: me, to: targetName, room, enc });
  }

  // Login-screen listener: auto-updates password if owner changes it while friend is on login screen
  function stopLoginListener() {
    if (loginClient) {
      try { loginClient.end(true); } catch {}
      loginClient = null;
    }
  }
  function startLoginListener() {
    stopLoginListener();
    if (typeof mqtt === "undefined") return;
    const r = normalizeName($("roomCode").value) || "dragon-room";
    const p = getPassword();
    const oldRoom = room;
    room = r;
    const c = mqtt.connect(BROKER, {
      clientId: CLIENT_PREFIX + "login-" + Math.random().toString(36).slice(2, 10),
      clean: true, keepalive: 25, reconnectPeriod: 5000, connectTimeout: 10000, protocolVersion: 4
    });
    loginClient = c;
    c.on("connect", () => {
      deriveKey(p, r).then((k) => {
        if (loginClient !== c) { c.end(true); return; }
        c.subscribe("dragonchat/v3/" + slug(r) + "/messages", { qos: 0 }, (err) => {
          if (err) return;
          c.on("message", (t, payload) => {
            if (t !== "dragonchat/v3/" + slug(r) + "/messages") return;
            try {
              const packet = JSON.parse(payload.toString());
              if (packet.type !== "password-change") return;
              decryptBytesWith(k, packet.encOld).then((bytes) => {
                if (!bytes) return;
                const info = JSON.parse(new TextDecoder().decode(bytes));
                if (info && info.newPassword && info.newPassword !== getPassword()) {
                  setPassword(info.newPassword);
                  $("ownerResult").textContent = "Owner updated the room password. Use the new password to continue.";
                  $("loginError").textContent = "Room password changed by owner. Updated automatically.";
                }
              }).catch(() => {});
            } catch {}
          });
        });
      }).catch(() => {});
    });
    c.on("error", () => {});
    room = oldRoom;
  }

  async function connect() {
    if (client) { try { client.end(true); } catch {} client = null; }
    connected = false;
    if (typeof mqtt === "undefined") {
      setStatus("Could not load chat library. Check internet.", "bad");
      return;
    }
    cryptoKey = await deriveKey(getPassword(), room);
    setStatus("Connecting...", "warn");
    const c = mqtt.connect(BROKER, {
      clientId: CLIENT_PREFIX + Math.random().toString(36).slice(2, 12),
      clean: true, keepalive: 25, reconnectPeriod: 3000, connectTimeout: 15000, protocolVersion: 4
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
    c.on("error", (err) => { console.error("MQTT error", err); setStatus("Connection problem. Retrying...", "warn"); });
    c.on("message", (t, payload) => {
      if (t !== topic()) return;
      try { handlePacket(JSON.parse(payload.toString())); } catch {}
    });
  }

  // ---------- packets ----------
  async function handlePacket(packet) {
    if (!packet || typeof packet !== "object") return;
    if (packet.type === "password-change") {
      const bytes = await decryptBytesWith(cryptoKey, packet.encOld);
      if (!bytes) return; // we are already on the new password or wrong password
      try {
        const info = JSON.parse(new TextDecoder().decode(bytes));
        if (!info || !info.newPassword) return;
        const newKey = await deriveKey(info.newPassword, room);
        cryptoKey = newKey;
        setPassword(info.newPassword);
        $("ownerResult").textContent = "Password updated by owner: " + info.newPassword;
        $("appOwnerResult").textContent = "Password updated by " + (info.by || "owner") + ".";
        if (me) setStatus("Room password updated by owner.", "ok");
      } catch {}
      return;
    }
    if (packet.type === "hello") {
      const name = normalizeName(packet.name);
      if (!isValidName(name) || lower(name) === lower(me)) return;
      const firstSeen = !peers.has(lower(name));
      addPeer(name);
      updateChatStatus();
      if (firstSeen || (packet.to && lower(packet.to) === lower(me))) {
        publishHello();
        publishHistoryFor(name).catch(() => {});
      }
      return;
    }
    if (packet.type === "history") {
      const from = normalizeName(packet.name);
      const to = normalizeName(packet.to);
      if (lower(to) !== lower(me) || !isValidName(from)) return;
      const plain = await decryptText(packet.enc);
      if (plain == null) return;
      let list;
      try { list = JSON.parse(plain); } catch { return; }
      addPeer(from);
      let changed = false;
      for (const raw of (list || [])) {
        if (!raw || !raw.id) continue;
        const clean = {
          id: String(raw.id),
          type: raw.type === "file" ? "file" : undefined,
          transferId: raw.transferId ? String(raw.transferId) : undefined,
          filename: raw.filename ? String(raw.filename) : undefined,
          size: raw.size || 0,
          sender: String(raw.sender || ""),
          recipient: String(raw.recipient || ""),
          room: packet.room || room,
          body: raw.body ? String(raw.body) : undefined,
          created_at: raw.created_at || nowIso()
        };
        // only accept history that belongs to this room and involves me
        if (clean.room !== room || (lower(clean.sender) !== lower(me) && lower(clean.recipient) !== lower(me))) continue;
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
      if (body == null) return;
      const msg = {
        id: String(packet.id || makeId()),
        sender,
        recipient: me,
        room: room,
        body: String(body).slice(0, 4000),
        created_at: packet.created_at || nowIso()
      };
      if (!storeMessage(msg)) return;
      addPeer(sender);
      if (selected && lower(selected) === lower(sender)) appendMessage(msg);
      updateChatStatus();
      return;
    }
    if (packet.type === "file-start") {
      const sender = normalizeName(packet.sender);
      const recipient = normalizeName(packet.recipient);
      if (!isValidName(sender) || lower(recipient) !== lower(me) || lower(sender) === lower(me)) return;
      const rawMeta = await decryptText(packet.encMeta);
      if (!rawMeta) return;
      let meta;
      try { meta = JSON.parse(rawMeta); } catch { return; }
      if (!meta || !meta.name || typeof meta.size !== "number" || meta.size < 0 || meta.size > MAX_FILE_BYTES) return;
      const id = String(packet.id || makeId());
      if (transfers.has(id)) return;
      const totalChunks = Math.ceil(meta.size / (meta.chunkSize || CHUNK_SIZE));
      const tr = {
        id, direction: "in", name: String(meta.name), size: Number(meta.size),
        mime: String(meta.mime || "application/octet-stream"),
        chunkSize: Number(meta.chunkSize || CHUNK_SIZE), totalChunks,
        sender, recipient: me, room,
        parts: new Map(), queue: new Map(), nextSeq: 0,
        received: 0, writer: null, status: "receiving",
        created_at: packet.created_at || nowIso()
      };
      transfers.set(id, tr);
      const msg = {
        id: "file_" + id, type: "file", transferId: id,
        filename: tr.name, size: tr.size,
        sender, recipient: me, room, created_at: tr.created_at
      };
      storeMessage(msg);
      addPeer(sender);
      if (selected && lower(selected) === lower(sender)) appendMessage(msg);
      if (tr.totalChunks === 0) await finishIncoming(tr);
      return;
    }
    if (packet.type === "file-chunk") {
      const tr = transfers.get(String(packet.id || ""));
      if (!tr || tr.direction !== "in" || tr.status !== "receiving") return;
      const seq = Number(packet.seq);
      if (!Number.isInteger(seq) || seq < 0 || seq >= tr.totalChunks) return;
      const bytes = await decryptBytesWith(cryptoKey, packet.enc);
      if (!bytes) return;
      if (tr.writer) {
        if (tr.queue.has(seq)) return;
        tr.queue.set(seq, bytes);
        await flushOrderedChunks(tr);
      } else if (!tr.parts.has(seq)) {
        tr.parts.set(seq, bytes);
      } else {
        return;
      }
      tr.received++;
      updateTransferProgress(tr);
      if (tr.received >= tr.totalChunks) await finishIncoming(tr);
    }
  }

  // ---------- file transfers ----------
  function bindTransferUI(tr, box) {
    tr.ui = {
      bar: box.querySelector(".file-progress span"),
      msg: box.querySelector(".file-msg"),
      actions: box.querySelector(".file-actions")
    };
    updateTransferProgress(tr);
  }
  function updateTransferProgress(tr) {
    if (!tr.ui) return;
    const pct = tr.totalChunks ? Math.min(100, Math.round((tr.received / tr.totalChunks) * 100)) : 0;
    if (tr.direction === "out") {
      tr.ui.bar.style.width = pct + "%";
      tr.ui.msg.textContent = tr.status === "done" ? "Sent \u2713" : tr.status === "cancelled" ? "Cancelled" : "Sending " + pct + "%";
      if (tr.status === "done" || tr.status === "cancelled") tr.ui.actions.innerHTML = "";
      return;
    }
    if (tr.status === "complete") {
      tr.ui.bar.style.width = "100%";
      tr.ui.msg.textContent = tr.writer ? "Saved to disk \u2713" : "Ready to download \u2713";
      if (!tr.writer) {
        tr.ui.actions.innerHTML = "";
        const btn = document.createElement("button");
        btn.className = "file-btn";
        btn.textContent = "Download";
        btn.addEventListener("click", () => downloadTransfer(tr));
        tr.ui.actions.append(btn);
      } else tr.ui.actions.innerHTML = "";
      return;
    }
    tr.ui.bar.style.width = pct + "%";
    tr.ui.msg.textContent = "Receiving " + pct + "%" + (tr.writer ? " (saving to disk)" : "");
    tr.ui.actions.innerHTML = "";
    if (!tr.writer && typeof window.showSaveFilePicker === "function") {
      const btn = document.createElement("button");
      btn.className = "file-btn";
      btn.textContent = "Save to disk";
      btn.addEventListener("click", () => pickDiskDestination(tr));
      tr.ui.actions.append(btn);
    }
  }

  async function pickDiskDestination(tr) {
    if (tr.writer || tr.status === "complete") return;
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: tr.name.replace(/[\\/:*?"<>|]/g, "_").slice(0, 120) || "dragon-file",
        types: [{ description: "File", accept: { "application/octet-stream": [".*"] } }]
      });
      tr.writer = await handle.createWritable();
      for (const [seq, bytes] of tr.parts.entries()) {
        tr.queue.set(seq, bytes);
      }
      tr.parts.clear();
      await flushOrderedChunks(tr);
      updateTransferProgress(tr);
      if (tr.received >= tr.totalChunks) await finishIncoming(tr);
    } catch (e) {
      if (e && e.name === "AbortError") return;
      console.error("Save to disk failed", e);
      if (tr.ui) tr.ui.msg.textContent = "Could not save to disk. Waiting to buffer in memory.";
    }
  }
  async function flushOrderedChunks(tr) {
    if (!tr.writer) return;
    if (tr.flushing) return tr.flushing;
    tr.flushing = (async () => {
      while (tr.queue.has(tr.nextSeq)) {
        const bytes = tr.queue.get(tr.nextSeq);
        tr.queue.delete(tr.nextSeq);
        await tr.writer.write(bytes);
        tr.nextSeq++;
      }
    })().finally(() => { tr.flushing = null; });
    return tr.flushing;
  }
  async function finishIncoming(tr) {
    if (tr.status === "complete") return;
    tr.status = "complete";
    try {
      if (tr.writer) {
        if (tr.flushing) await tr.flushing;
        await flushOrderedChunks(tr);
        await tr.writer.close();
      }
      else {
        const parts = [];
        for (let i = 0; i < tr.totalChunks; i++) {
          const p = tr.parts.get(i);
          if (p) parts.push(p);
        }
        tr.blob = new Blob(parts, { type: tr.mime });
        tr.parts.clear();
      }
    } catch (e) {
      console.error("Finish file failed", e);
      tr.status = "error";
      if (tr.ui) tr.ui.msg.textContent = "Could not finish saving file.";
      return;
    }
    updateTransferProgress(tr);
  }
  function downloadTransfer(tr) {
    if (!tr.blob) return;
    const url = URL.createObjectURL(tr.blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = tr.name || "dragon-file";
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  function waitConnected(timeoutMs) {
    return new Promise((resolve) => {
      if (connected) return resolve(true);
      const start = Date.now();
      const t = setInterval(() => {
        if (connected) { clearInterval(t); resolve(true); }
        else if (Date.now() - start > timeoutMs) { clearInterval(t); resolve(false); }
      }, 500);
    });
  }
  async function sendFile(file) {
    if (!selected || !me) return;
    if (file.size > MAX_FILE_BYTES) {
      alert("This file is larger than the 25 GB limit.");
      return;
    }
    const id = makeId();
    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
    const tr = {
      id, direction: "out", name: file.name, size: file.size,
      mime: file.type || "application/octet-stream",
      chunkSize: CHUNK_SIZE, totalChunks, received: 0, status: "sending", cancelled: false, file
    };
    transfers.set(id, tr);
    const msg = {
      id: "file_" + id, type: "file", transferId: id,
      filename: file.name, size: file.size,
      sender: me, recipient: selected, room, created_at: nowIso()
    };
    storeMessage(msg);
    appendMessage(msg);

    if (file.size > 50 * 1024 * 1024) {
      setStatus("Sending large file in chunks (" + fmtSize(file.size) + "). Keep this tab open.", "warn");
    }
    const meta = await encryptText(JSON.stringify({ name: file.name, size: file.size, mime: tr.mime, chunkSize: CHUNK_SIZE }));
    if (!publish({ type: "file-start", id, sender: me, recipient: selected, room, encMeta: meta, created_at: msg.created_at })) {
      tr.status = "cancelled";
      updateTransferProgress(tr);
      setStatus("Not connected. File saved in chat history; reconnect and resend.", "warn");
      return;
    }
    for (let seq = 0; seq < totalChunks; seq++) {
      if (tr.cancelled || !me) { tr.status = "cancelled"; updateTransferProgress(tr); return; }
      if (!(await waitConnected(300000))) { tr.status = "cancelled"; updateTransferProgress(tr); setStatus("File transfer stopped (offline too long).", "bad"); return; }
      const bytes = new Uint8Array(await file.slice(seq * CHUNK_SIZE, Math.min((seq + 1) * CHUNK_SIZE, file.size)).arrayBuffer());
      const enc = await encryptBytesWith(cryptoKey, bytes);
      publish({ type: "file-chunk", id, seq, enc });
      tr.received = seq + 1;
      if (seq % 4 === 0) {
        updateTransferProgress(tr);
        await new Promise((r) => setTimeout(r, 12));
      }
    }
    tr.status = "done";
    updateTransferProgress(tr);
    if (file.size <= 50 * 1024 * 1024) setStatus("File sent: " + file.name, "ok");
  }

  // ---------- messaging & password change ----------
  async function sendMessage(body) {
    const text = String(body || "").trim();
    if (!text || !selected || !me) return;
    const enc = await encryptText(text);
    const msg = { id: makeId(), sender: me, recipient: selected, room, body: text, created_at: nowIso() };
    storeMessage(msg);
    appendMessage(msg);
    const ok = publish({ type: "chat", id: msg.id, sender: me, recipient: selected, room, enc, created_at: msg.created_at });
    if (!ok) setStatus("Not connected. Message saved locally; will retry when online.", "warn");
  }

  async function changePassword(newPass, source) {
    const clean = String(newPass || "").trim();
    if (clean.length < 4 || clean.length > 64) return "Use 4-64 characters for the new password.";
    const targetRoom = me ? room : (normalizeName($("roomCode").value) || "dragon-room");
    const oldKey = await deriveKey(getPassword(), targetRoom);
    const newKey = await deriveKey(clean, targetRoom);
    const notice = await encryptBytesWith(oldKey, new TextEncoder().encode(JSON.stringify({ newPassword: clean, by: me || "owner" })));
    cryptoKey = newKey;
    setPassword(clean);
    publishOn({ type: "password-change", encOld: notice }, me ? client : loginClient, "dragonchat/v3/" + slug(targetRoom) + "/messages");
    const msg = "Password changed to: " + clean + " . Share it with friends who are offline.";
    if (source === "app") $("appOwnerResult").textContent = msg;
    else $("ownerResult").textContent = msg;
    setStatus("Room password changed.", "ok");
    return "";
  }

  function doLogin(name, password, roomCode) {
    const cleanName = normalizeName(name);
    const cleanRoom = normalizeName(roomCode);
    if (!isValidName(cleanName)) throw new Error("Use 2-24 letters, numbers, spaces, dots, underscores or hyphens for your name.");
    if (!isValidRoom(cleanRoom)) throw new Error("Room code must be 2-32 letters/numbers/spaces/.-_");
    if (String(password || "") !== getPassword()) throw new Error("Incorrect password.");
    me = cleanName;
    room = cleanRoom;
    try { localStorage.setItem(ROOM_KEY, room); } catch {}
    migrateLegacy(me, room);
    messageStore = loadMessages(me);
    contacts = loadContacts(me);
    peers.clear();
    setSession({ me, room });
    appView();
    drawPeople();
    connect().catch((e) => setStatus(e.message || "Could not connect.", "bad"));
  }

  // ---------- UI events ----------
  $("loginForm").addEventListener("submit", (e) => {
    e.preventDefault();
    showLoginError("");
    try { doLogin($("displayName").value, $("password").value, $("roomCode").value); }
    catch (err) { showLoginError(err.message || "Could not sign in."); }
  });
  let loginDebounce = null;
  $("roomCode").addEventListener("input", () => {
    if (!$("app").classList.contains("hidden")) return;
    clearTimeout(loginDebounce);
    loginDebounce = setTimeout(startLoginListener, 500);
  });

  $("ownerToggle").addEventListener("click", () => {
    $("ownerPanel").classList.toggle("hidden");
    $("ownerToggle").textContent = $("ownerPanel").classList.contains("hidden")
      ? "\u2699 Owner settings (change password)" : "\u2699 Hide owner settings";
  });
  $("ownerCode").addEventListener("input", () => {
    const ok = isOwnerCode($("ownerCode").value);
    ownerUnlocked = ok;
    $("ownerFields").classList.toggle("hidden", !ok);
    $("ownerUnlockError").textContent = $("ownerCode").value.trim() && !ok ? "Incorrect owner code." : "";
  });
  $("changePasswordBtn").addEventListener("click", async () => {
    const p = $("newPassword").value, c = $("confirmPassword").value;
    if (p !== c) { $("ownerResult").textContent = "Passwords do not match."; return; }
    const err = await changePassword(p, "login");
    if (err) $("ownerResult").textContent = err;
    $("newPassword").value = "";
    $("confirmPassword").value = "";
    $("ownerCode").value = "";
    ownerUnlocked = false;
    $("ownerFields").classList.add("hidden");
  });

  $("ownerAppToggle").addEventListener("click", () => $("ownerAppPanel").classList.toggle("hidden"));
  $("appOwnerCode").addEventListener("input", () => {
    const ok = isOwnerCode($("appOwnerCode").value);
    appOwnerUnlocked = ok;
    $("appOwnerFields").classList.toggle("hidden", !ok);
    $("appUnlockError").textContent = $("appOwnerCode").value.trim() && !ok ? "Incorrect owner code." : "";
  });
  $("appChangePasswordBtn").addEventListener("click", async () => {
    const p = $("appNewPassword").value, c = $("appConfirmPassword").value;
    if (p !== c) { $("appOwnerResult").textContent = "Passwords do not match."; return; }
    const err = await changePassword(p, "app");
    if (err) $("appOwnerResult").textContent = err;
    $("appNewPassword").value = "";
    $("appConfirmPassword").value = "";
    $("appOwnerCode").value = "";
    appOwnerUnlocked = false;
    $("appOwnerFields").classList.add("hidden");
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
  $("attachBtn").addEventListener("click", () => $("fileInput").click());
  $("fileInput").addEventListener("change", () => {
    const f = $("fileInput").files && $("fileInput").files[0];
    $("fileInput").value = "";
    if (!f || !selected) return;
    if (!connected) { setStatus("Not connected. Reconnect before sending a file.", "warn"); return; }
    sendFile(f).catch((err) => { console.error(err); setStatus("File send failed: " + (err.message || "error"), "bad"); });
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
  });
  $("copyInfo").addEventListener("click", async () => {
    const text = "Dragon Chat\nRoom code: " + room + "\nMy name: " + me + "\nPassword: " + getPassword();
    try { await navigator.clipboard.writeText(text); setStatus("Room info copied. Share with your friend.", "ok"); }
    catch { prompt("Copy this and share with your friend:", text); }
  });
  $("logout").addEventListener("click", () => {
    try { if (client) { publish({ type: "bye", name: me }); client.end(true); } } catch {}
    client = null;
    connected = false;
    transfers.forEach((tr) => { tr.cancelled = true; if (tr.writer) { try { tr.writer.abort(); } catch {} } });
    transfers.clear();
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

  // ---------- boot ----------
  (function boot() {
    try {
      $("password").value = getPassword();
      const r = localStorage.getItem(ROOM_KEY);
      if (r) $("roomCode").value = r;
    } catch {}
    const s = getSession();
    if (s && s.me && s.room && isValidName(s.me) && isValidRoom(s.room)) {
      me = s.me;
      room = s.room;
      migrateLegacy(me, room);
      messageStore = loadMessages(me);
      contacts = loadContacts(me);
      appView();
      drawPeople();
      connect().catch((e) => setStatus(e.message || "Could not connect.", "bad"));
    } else {
      loginView();
    }
  })();
})();
