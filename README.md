# Dragon Chat — Neon (Web-only, chat across different devices)

No Node.js, no install, no account. Plain HTML + CSS + JavaScript with a blue/neon theme.
See **HOW_IT_WORKS.docx** (or `HOW_IT_WORKS.txt`) for the full step-by-step guide.

Live site: https://rupeshbalajikarthikeyan-wq.github.io/dragon-chat/
GitHub repo: https://github.com/rupeshbalajikarthikeyan-wq/dragon-chat

## Quick start
1. Both people open the **same https:// link** (the live site above, or your own GitHub Pages / Netlify Drop host of `public/`).
2. Sign in with:
   - Your display name (use the **same name as before** to reopen your own saved chats)
   - Same **Room code** (e.g. `dragon-room`)
   - Password: `232722` (or the owner's new password)
3. Add the other person's display name in "Friend's display name" and press `+` (or click their name in the list), then send messages or attach files.

## Features
- **Your own old chats**: chat history is saved per display name in `localStorage`. Enter the same name again and your old conversations open automatically. When both people are online, they also exchange recent history.
- **File sharing up to 25 GB**: click the paperclip (📎) to attach a file. Files are split into encrypted 64 KB chunks and sent over the relay with a progress bar. In Chrome/Edge you can click **Save to disk** to stream incoming files straight to your hard drive (needed for very large files); in other browsers files are buffered in memory (up to 200 MB).
  - Practical note: the public MQTT relay is free and works well for text and small/medium files. A 25 GB transfer is allowed by the app but will be very slow and depends on the public broker's limits and keeping both tabs open. For huge files, a direct server/direct P2P connection is better.
- **Owner password change**: click **⚙ Owner settings**, enter owner code `rupeshbalaji 2400`, then set a new password. Friends already connected update automatically; offline friends get the new password when the login screen is open or must type it manually.
- **Blue/neon design**: dark navy background with cyan/electric-blue glows.

## How it works
- `mqtt.js` (loaded from `unpkg.com`) connects each browser to the public MQTT broker `wss://broker.hivemq.com:8884/mqtt` on a topic derived from the room code.
- Message text and file chunks are encrypted in the browser with AES-GCM (key derived from room + password with PBKDF2) before being published.
- No Node.js and no custom backend. Because there is no server storing data permanently, history lives in each browser's `localStorage` and files are transferred live while both users are online.
- The owner code is checked in the browser (client-side), so it is not a secret against someone who reads the source code.

## Files in this folder
- `public/index.html`, `public/style.css`, `public/app.js` — the web app (these are the only files published to GitHub Pages)
- `HOW_IT_WORKS.docx` / `HOW_IT_WORKS.txt` — the guide explaining how it works
- `server.js`, `package.json`, `.env.example` — old Node.js starter, not used by this version
