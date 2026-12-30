# Infinity Chatting · Powered by Dragon AI

WhatsApp-style, blue/neon, **web-only** chat (no Node.js, no install, no phone number).
See **HOW_IT_WORKS.docx** (or `HOW_IT_WORKS.txt`) for the full step-by-step guide.

Live site: https://rupeshbalajikarthikeyan-wq.github.io/dragon-chat/
GitHub repo: https://github.com/rupeshbalajikarthikeyan-wq/dragon-chat

## Quick start
1. You and your friends open the **same https:// link** above.
2. **Every field is blank** — nobody is logged in as `dragon` and there is no prefilled password. Each person types:
   - **Your display name** (your own identity; reuse the same name on any device to reopen your own chats)
   - **Your own password for this name** (first time you use a name, you choose its password; the password and all of that name's data are stored in the room's encrypted cloud state)
   - **Room code** (same for everyone, e.g. `dragon-room`)
   - **Shared room key** (same for everyone, e.g. `232722`, used to encrypt messages and files)
3. Tap **＋ Chat** and type a friend's display name (or click them when they appear online), or tap **＋ Group** to make a group, or **✨ AI** for automatic AI chat.

## WhatsApp-style features
- **One password per name, synced everywhere**: every display name has its own password in the room's shared encrypted state. Log in with the same name + password on any browser/device and your messages, profile, contacts, groups and small files are restored. Friends can talk to you even if your personal passwords are different, because encryption uses the shared room key.
- **Master code / standard code**: `rupeshbalaji 2400` (or standard code `232722`) in **⚙ Master code** resets any name's password in the shared room (from any device). Only the master code can change the shared room key for everyone online; connected peers update automatically.
- **Delete messages**: hover/tap a message → **✕ Delete for me** (hidden on every device logged in as you) or **🚫 Delete for everyone** (removed for everyone in the room).
- **Reply & Forward**: reply with a quoted message, or forward any message (text or file) to another chat or group.
- **Groups**: create groups, name/rename them, add or remove members, see member count and who is online — groups are restored on any device too.
- **Edit profile**: set your About/status and pick or upload a small avatar image; profile is synced to all your devices. Change this name's password with the master code.
- **Offline delivery**: messages and files are saved in the room's encrypted state as soon as you send them, so they appear automatically for friends (and on your other devices) when they reconnect. Files are re-requested in chunks.
- **Files up to 25 GB**: encrypted 64 KB chunks with progress bar; Chrome/Edge can **Save to disk** to stream large files directly to your hard drive, other browsers buffer up to 200 MB and offer **Download**. Files up to 512 KB are also saved on the relay so they appear on other devices after a fresh login.
  - Practical note: the free public relay is best for text and small/medium files; a 25 GB transfer is allowed by the app but will be very slow and depends on the public broker's limits.
- **✨ AI auto-chat only**: the Dragon AI button opens a separate automatic chat (offline built-in replies by default; optionally add a Gemini / OpenRouter API key in Edit Profile for full AI answers). AI never joins or reads your chats with friends.
- **Same name on any device = same account**: profiles, password hashes, messages, contacts, groups, delete markers and unread counts are stored in the room's shared encrypted state on the public relay, not in one browser's `localStorage`. Signing in with the same display name and password on another browser/device restores everything.

## How it works
- `mqtt.js` (from `unpkg.com`) connects each browser to the public MQTT broker `wss://broker.hivemq.com:8884/mqtt` on topics derived from the room code.
- The room's complete state (profiles, per-name passwords, contacts, groups, messages, unread counts) is AES-GCM encrypted and published as **retained MQTT messages** in 100 KB shards. The broker keeps those retained shards, so any browser/device joining later with the same room code + shared room key receives the full history automatically.
- Live messages and 64 KB file chunks are encrypted with a PBKDF2 key derived from the room code + shared room key and sent over the same relay.
- No Node.js and no custom backend. Internet is required; the broker holds only encrypted blobs it cannot read.
- The master code is checked client-side, so it protects against casual changes, not against someone reading the source code.

## Files in this folder
- `public/index.html`, `public/style.css`, `public/app.js`, `public/ball-dragon.png`, `public/ball-top.png`, `public/dragon.jpg` — the published web app
- `HOW_IT_WORKS.docx` / `HOW_IT_WORKS.txt` — the guide explaining how it works
- `server.js`, `package.json`, `.env.example` — old Node.js starter, not used by this version
