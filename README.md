# Infinity Chatting · Powered by Dragon AI

WhatsApp-style, blue/neon, **web-only** chat (no Node.js, no install, no phone number).
See **HOW_IT_WORKS.docx** (or `HOW_IT_WORKS.txt`) for the full step-by-step guide.

Live site: https://rupeshbalajikarthikeyan-wq.github.io/dragon-chat/
GitHub repo: https://github.com/rupeshbalajikarthikeyan-wq/dragon-chat

## Quick start
1. You and your friends open the **same https:// link** above.
2. **Every field is blank** — nobody is logged in as `dragon` and there is no prefilled password. Each person types:
   - **Your display name** (your own identity; reuse the same name later to reopen your own chats)
   - **Your own password for this name** (first time you use a name, you choose its password; after that the password is remembered on this device)
   - **Room code** (same for everyone, e.g. `dragon-room`)
   - **Shared room key** (same for everyone, e.g. `232722`, used to encrypt messages and files)
3. Tap **＋ Chat** and type a friend's display name (or click them when they appear online), or tap **＋ Group** to make a group, or **✨ AI** for automatic AI chat.

## WhatsApp-style features
- **One password per name**: every display name has its own password on this device. A friend can talk to you even if your personal passwords are different, because encryption uses the shared room key.
- **Master code / standard code**: `rupeshbalaji 2400` (or standard code `232722`) in **⚙ Master code** resets any name's password on this device. Only the master code can change the shared room key for everyone online; connected peers update automatically.
- **Delete messages**: hover/tap a message → **✕ Delete for me** (removes it only on your device) or **🚫 Delete for everyone** (removes it for everyone).
- **Reply & Forward**: reply with a quoted message, or forward any message (text or in-memory file) to another chat or group.
- **Groups**: create groups, name/rename them, add or remove members, see member count and who is online.
- **Edit profile**: set your About/status and pick or upload a small avatar image; change this name's password with the master code.
- **Offline delivery**: messages and files sent while someone is offline are queued and delivered when they reconnect (via persistent offline queue and encrypted history exchange; files are re-requested in chunks).
- **Files up to 25 GB**: encrypted 64 KB chunks with progress bar; Chrome/Edge can **Save to disk** to stream large files directly to your hard drive, other browsers buffer up to 200 MB and offer **Download**.
  - Practical note: the free public relay is best for text and small/medium files; a 25 GB transfer is allowed by the app but will be very slow and depends on the public broker's limits.
- **✨ AI auto-chat only**: the Dragon AI button opens a separate automatic chat (offline built-in replies by default; optionally add a Gemini / OpenRouter API key in Edit Profile for full AI answers). AI never joins or reads your chats with friends.
- **Your own history**: chats, contacts, groups and offline queue are stored per display name in `localStorage`; signing in with the same name restores them.

## How it works
- `mqtt.js` (from `unpkg.com`) connects each browser to the public MQTT broker `wss://broker.hivemq.com:8884/mqtt` on a topic derived from the room code.
- Text, history packets, group definitions and file chunks are AES-GCM encrypted in the browser with a PBKDF2 key derived from the room code + shared room key.
- No Node.js and no custom backend. Internet is required; nothing is stored on a central chat server.
- The master code is checked client-side, so it protects against casual changes, not against someone reading the source code.

## Files in this folder
- `public/index.html`, `public/style.css`, `public/app.js`, `public/ball-dragon.png`, `public/ball-top.png`, `public/dragon.jpg` — the published web app
- `HOW_IT_WORKS.docx` / `HOW_IT_WORKS.txt` — the guide explaining how it works
- `server.js`, `package.json`, `.env.example` — old Node.js starter, not used by this version
