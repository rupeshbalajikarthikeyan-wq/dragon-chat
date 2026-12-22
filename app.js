(function () {
  const $ = (id) => document.getElementById(id);
  const SESSION_KEY = "dc_session_name";
  const ROOM_KEY = "dc_room";
  const SHARED_PASSWORD = "232722";
  const PEER_PREFIX = "dragonchat-v1";

  let me = "";
  let room = "";
  let selected = "";
  let peer = null;
  let connections = new Map(); // nameLower -> conn
  let people = []; // discovered/added names
  let messageStore = loadMessages();

  function loadMessages() {
    try { return JSON.parse(localStorage.getItem("dc_messages") || "[]"); } catch { return []; }
  }
  function saveMessages() {
    try { localStorage.setItem("dc_messages", JSON.stringify(messageStore)); } catch {}
  }
  function loadPeople() {
    try { return JSON.parse(localStorage.getItem("dc_people") || "[]"); } catch { return []; }
  }
  function savePeople() {
    try { localStorage.setItem("dc_people", JSON.stringify(people)); } catch {}
  }
  function getSession() { try { return JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null"); } catch { return null; } }
  function setSession(v) { try { v ? sessionStorage.setItem(SESSION_KEY, JSON.stringify(v)) : sessionStorage.removeItem(SESSION_KEY); } catch {} }

  function initial(name) { return (name || "?").trim().slice(0, 1).toUpperCase(); }
  function normalizeName(name) { return String(name || "").trim(); }
  function isValidName(name) { return /^[\p{L}\p{N} _.-]{2,24}$/u.test(name); }
  function hash32(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36);
  }
  function slug(s) {
    const raw = String(s || "");
    const clean = raw.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
      .replace(/[^a-z0-9]+/g, "-").replace(/-+/g, "-").slice(0, 28).replace(/^-|-$/g, "");
    return (clean || "x") + "-" + hash32(raw).slice(0, 4);
  }
  function myPeerId() { return PEER_PREFIX + "-" + slug(room) + "-" + slug(me); }
  function peerIdFor(name) { return PEER_PREFIX + "-" + slug(room) + "-" + slug(name); }
  function nowIso() { return new Date().toISOString(); }
  function msgId() { return "m_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 9); }
  function lower(s) { return String(s || "").toLowerCase(); }

  function setStatus(text, kind) {
    const el = $("statusText");
    el.textContent = text;
    el.className = "status-text " + (kind || "");
  }

  function loginView() {
    $("login").classList.remove("hidden");
    $("app").classList.add("hidden");
  }
  function appView() {
    $("login").classList.add("hidden");
    $("app").classList.remove("hidden");
    $("myName").textContent = "Signed in as " + me;
    $("roomLabel").textContent = "Room: " + room;
    $("myCode").textContent = me;
    $("shareHint").textContent = "Share room code '" + room + "' and your name '" + me + "' with your friend.";
  }
  function showLoginError(msg) { $("loginError").textContent = msg || ""; }

  function addPerson(name) {
    const clean = normalizeName(name);
    if (!clean || lower(clean) === lower(me)) return;
    if (!people.find((p) => lower(p) === lower(clean))) {
      people.push(clean);
      people.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
      savePeople();
    }
    drawPeople();
  }

  function drawPeople() {
    const root = $("people");
    const q = $("search").value.toLowerCase().trim();
    root.innerHTML = "";
    const matches = people.filter((n) => n.toLowerCase().includes(q));
    if (!matches.length) {
      const p = document.createElement("div");
      p.className = "no-people";
      p.textContent = people.length
        ? "No names match your search."
        : "No contacts yet. Add your friend's name below (they must use the same room code).";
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
      const c = connections.get(lower(n));
      s.textContent = c && c.open ? "Connected" : "Tap to open/connect";
      info.append(b, s);
      item.append(a, info);
      item.addEventListener("click", () => openChat(n));
      root.append(item);
    });
  }

  function conversationMessages(otherName) {
    const meL = lower(me);
    const otherL = lower(otherName);
    return messageStore.filter((m) => {
      const s = lower(m.sender);
      const r = lower(m.recipient);
      return (s === meL && r === otherL) || (s === otherL && r === meL);
    }).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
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

  function openChat(name) {
    selected = normalizeName(name);
    addPerson(selected);
    $("empty").classList.add("hidden");
    $("thread").classList.remove("hidden");
    $("personName").textContent = selected;
    $("personAvatar").textContent = initial(selected);
    updateChatStatus();
    renderConversation(selected);
    drawPeople();
    connectToPeer(selected, false);
  }

  function updateChatStatus() {
    const c = selected ? connections.get(lower(selected)) : null;
    $("personStatus").textContent = c && c.open ? "Connected (live)" : "Offline / waiting for connection";
    $("personStatus").style.color = c && c.open ? "#6fe3b0" : "";
  }

  function ensurePeer() {
    if (peer && !peer.destroyed) return Promise.resolve(peer);
    return new Promise((resolve, reject) => {
      if (typeof Peer === "undefined") {
        reject(new Error("PeerJS library did not load. Check internet connection."));
        return;
      }
      setStatus("Connecting to network...", "warn");
      const id = myPeerId();
      const p = new Peer(id, { debug: 0 });
      let settled = false;

      p.on("open", () => {
        peer = p;
        setStatus("Online as " + me + " (room: " + room + ")", "ok");
        settled = true;
        resolve(p);
      });

      p.on("connection", (incoming) => {
        setupConnection(incoming, "in");
      });

      p.on("disconnected", () => {
        setStatus("Disconnected. Trying to reconnect...", "warn");
        try { p.reconnect(); } catch {}
      });

      p.on("close", () => {
        if (peer === p) peer = null;
        setStatus("Offline", "bad");
      });

      p.on("error", (err) => {
        console.error("Peer error", err);
        const msg = (err && err.type) ? err.type : (err && err.message) || "peer error";
        if (!settled) {
          if (msg === "unavailable-id") {
            setStatus("Name already in use in this room. Choose another name.", "bad");
            reject(new Error("This name is already being used in this room on another device. Use a different name or close the other session."));
          } else if (msg === "network" || msg === "server-error" || msg === "socket-error") {
            setStatus("Network error. Check internet and retry.", "bad");
            reject(new Error("Could not connect to the signaling server. Check your internet connection."));
          } else {
            setStatus("Connection error: " + msg, "bad");
            reject(new Error("Connection error: " + msg));
          }
          settled = true;
        } else {
          if (msg === "peer-unavailable") {
            // Normal when friend is offline; we retry automatically
            if (selected) setStatus(selected + " is not online yet. Waiting...", "warn");
            updateChatStatus();
          } else {
            setStatus("Network issue: " + msg, "warn");
          }
        }
      });
    });
  }

  function isPreferredConnection(name, c) {
    // Both sides pick the same connection when both initiate at once
    const wantOutgoing = myPeerId() < peerIdFor(name);
    return wantOutgoing ? c.__direction === "out" : c.__direction === "in";
  }

  function setupConnection(c, direction) {
    if (!c) return;
    c.__direction = direction;
    c.on("open", () => {
      try { c.send({ type: "hello", name: me, room }); } catch {}
    });

    c.on("data", (data) => handleData(c, data));

    c.on("close", () => {
      const name = c.__peerName;
      if (name && connections.get(lower(name)) === c) {
        connections.delete(lower(name));
        drawPeople();
        updateChatStatus();
      }
    });

    c.on("error", (err) => {
      console.error("Conn error", err);
    });
  }

  function bindConnection(name, c) {
    const key = lower(name);
    if (!isPreferredConnection(name, c)) return false;
    const old = connections.get(key);
    if (old && old !== c) {
      try { old.close(); } catch {}
    }
    c.__peerName = name;
    connections.set(key, c);
    addPerson(name);
    drawPeople();
    updateChatStatus();
    return true;
  }

  function handleData(c, data) {
    if (!data || typeof data !== "object") return;
    if (data.type === "hello") {
      const name = normalizeName(data.name);
      if (name && isValidName(name) && lower(name) !== lower(me)) {
        const bound = bindConnection(name, c);
        // reply so both sides know each other
        try { c.send({ type: "hello-ack", name: me, room }); } catch {}
        if (!bound) {
          // Our preferred connection is the other direction
          addPerson(name);
          connectToPeer(name, false);
        }
      }
      return;
    }
    if (data.type === "hello-ack") {
      const name = normalizeName(data.name);
      if (name && isValidName(name) && lower(name) !== lower(me)) {
        bindConnection(name, c);
      }
      return;
    }
    if (data.type === "chat") {
      const sender = normalizeName(data.sender);
      const recipient = normalizeName(data.recipient);
      const body = String(data.body || "").trim();
      if (!sender || !recipient || !body) return;
      if (lower(recipient) !== lower(me)) return;
      bindConnection(sender, c);
      const msg = {
        id: String(data.id || msgId()),
        sender: sender,
        recipient: me,
        body: body.slice(0, 4000),
        created_at: data.created_at || nowIso()
      };
      storeMessage(msg);
      if (lower(selected) === lower(sender)) appendMessage(msg);
      addPerson(sender);
      return;
    }
  }

  function storeMessage(msg) {
    if (!msg || !msg.id) return;
    if (messageStore.some((m) => m.id === msg.id)) return;
    messageStore.push(msg);
    if (messageStore.length > 2000) messageStore = messageStore.slice(-2000);
    saveMessages();
  }

  const pending = new Map();

  async function connectToPeer(name, manual, silent) {
    const clean = normalizeName(name);
    if (!clean || lower(clean) === lower(me)) return;
    if (!isValidName(clean)) {
      if (manual) alert("Invalid name.");
      return;
    }
    addPerson(clean);
    const key = lower(clean);
    if (pending.has(key) && Date.now() - pending.get(key) < 6000) return;
    const existing = connections.get(key);
    if (existing && existing.open) {
      updateChatStatus();
      drawPeople();
      if (manual) setStatus("Already connected to " + clean + ".", "ok");
      return;
    }
    pending.set(key, Date.now());
    try {
      await ensurePeer();
    } catch (e) {
      pending.delete(key);
      if (manual) alert(e.message || "Could not connect.");
      return;
    }
    const current = connections.get(key);
    if (current && current.open) {
      pending.delete(key);
      updateChatStatus();
      if (manual) setStatus("Already connected to " + clean + ".", "ok");
      return;
    }
    if (!silent) setStatus("Connecting to " + clean + "...", "warn");
    const targetId = peerIdFor(clean);
    let c;
    try {
      c = peer.connect(targetId, { reliable: true });
    } catch (e) {
      console.error(e);
      pending.delete(key);
      if (manual) alert("Could not start connection.");
      return;
    }
    const clearPending = () => {
      pending.delete(key);
      setTimeout(() => {
        updateChatStatus();
        drawPeople();
      }, 400);
    };
    setupConnection(c, "out");
    c.on("open", () => {
      clearPending();
      if (bindConnection(clean, c)) setStatus("Connected to " + clean + ".", "ok");
    });
    c.on("close", clearPending);
    c.on("error", clearPending);
  }

  function sendMessage(body) {
    const text = String(body || "").trim();
    if (!text || !selected || !me) return;
    const c = connections.get(lower(selected));
    const msg = { id: msgId(), sender: me, recipient: selected, body: text, created_at: nowIso() };
    storeMessage(msg);
    appendMessage(msg);

    if (c && c.open) {
      try {
        c.send({ type: "chat", id: msg.id, sender: me, recipient: selected, body: text, created_at: msg.created_at });
      } catch (e) {
        console.error(e);
        setStatus("Message saved locally but failed to send. Try reconnect.", "warn");
      }
    } else {
      setStatus("Not connected to " + selected + ". Message saved locally; connect and resend if needed.", "warn");
      // Try connecting automatically
      connectToPeer(selected, false);
    }
  }

  function doLogin(name, password, roomCode) {
    const cleanName = normalizeName(name);
    const cleanRoom = normalizeName(roomCode) || "dragon-room";
    const pass = String(password || "");
    if (!isValidName(cleanName)) throw new Error("Use 2-24 letters, numbers, spaces, dots, underscores or hyphens for your name.");
    if (!/^[\p{L}\p{N} _.-]{2,32}$/u.test(cleanRoom)) throw new Error("Room code must be 2-32 letters/numbers.");
    if (pass !== SHARED_PASSWORD) throw new Error("Incorrect password.");
    me = cleanName;
    room = cleanRoom;
    try { localStorage.setItem(ROOM_KEY, room); } catch {}
    people = loadPeople().filter((n) => lower(n) !== lower(me));
    setSession({ me, room });
    appView();
    drawPeople();
    ensurePeer().catch((e) => {
      showLoginError("");
      setStatus(e.message || "Connection failed.", "bad");
    });
  }

  // UI events
  $("loginForm").addEventListener("submit", (e) => {
    e.preventDefault();
    showLoginError("");
    try {
      doLogin($("displayName").value, $("password").value, $("roomCode").value);
    } catch (err) {
      showLoginError(err.message || "Could not sign in.");
    }
  });

  $("search").addEventListener("input", drawPeople);

  $("sendForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const input = $("messageInput");
    const body = input.value.trim();
    if (!body) return;
    sendMessage(body);
    input.value = "";
    input.focus();
  });

  $("addFriendForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = normalizeName($("friendName").value);
    if (!name) return;
    $("friendName").value = "";
    addPerson(name);
    openChat(name);
    connectToPeer(name, true);
  });

  $("copyInfo").addEventListener("click", async () => {
    const text = "Dragon Chat\nRoom code: " + room + "\nMy name: " + me + "\nPassword: " + SHARED_PASSWORD;
    try {
      await navigator.clipboard.writeText(text);
      setStatus("Room info copied. Share it with your friend.", "ok");
    } catch {
      prompt("Copy this and share with your friend:", text);
    }
  });

  $("logout").addEventListener("click", () => {
    try { if (peer && !peer.destroyed) peer.destroy(); } catch {}
    peer = null;
    connections.clear();
    pending.clear();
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

  // Auto-retry connecting to the currently open chat while the friend is offline
  setInterval(() => {
    if (me && selected && peer && !peer.destroyed && peer.open) {
      const c = connections.get(lower(selected));
      if (!c || !c.open) connectToPeer(selected, false, true);
    }
  }, 8000);

  // boot
  (function boot() {
    const s = getSession();
    if (s && s.me && s.room && isValidName(s.me)) {
      me = s.me;
      room = s.room;
      people = loadPeople().filter((n) => lower(n) !== lower(me));
      appView();
      drawPeople();
      ensurePeer().catch((e) => setStatus(e.message || "Could not connect.", "bad"));
    } else {
      // prefill room if saved
      try { const r = localStorage.getItem(ROOM_KEY); if (r) $("roomCode").value = r; } catch {}
      loginView();
    }
  })();
})();
