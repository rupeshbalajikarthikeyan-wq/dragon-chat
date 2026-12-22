# Dragon Chat (Web-only, chat across different devices)

No Node.js and no installation needed. This is a browser-only peer-to-peer chat.
See **HOW_IT_WORKS.docx** (or `HOW_IT_WORKS.txt`) for the full step-by-step guide.

## Quick start
1. Publish the `public/` folder to a free static web host (GitHub Pages, Netlify Drop, Vercel, etc.).
   Both you and your friend must open the **same https:// link**.
   (You can also open `public/index.html` locally to test with two tabs in the same browser.)
2. Sign in on both devices with:
   - Different display names (e.g. `Alex` and `Sam`)
   - Same **Room code** (e.g. `dragon-room`)
   - Password: `232722`
3. On each device, add the other person's display name in the "Friend's display name" box and press `+`
   (or click their name in the list), then send messages.

## How it works
- Uses PeerJS public signaling to introduce the two browsers, then WebRTC DataChannel to send
  messages directly between devices (no chat server stores your messages).
- Needs internet access to load PeerJS from `unpkg.com` and reach the signaling/STUN servers.
- Both people must be online at the same time; there is no offline delivery queue.
- Chat history is kept locally in each browser (`localStorage`).

## Files
- `public/index.html`, `public/style.css`, `public/app.js` — the web app (these are the only files you need to publish)
- `HOW_IT_WORKS.docx` / `HOW_IT_WORKS.txt` — guide explaining how it works
- `server.js`, `package.json`, `.env.example` — old Node.js starter, not used by this version
