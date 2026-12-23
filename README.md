# Live Phone Connect

A consent-based camera + screen-sharing starter project with Telegram-issued private links.

## What this project does

1. Send `/live` to your Telegram bot.
2. The bot creates two random, time-limited links: an owner link and a viewer link.
3. The phone owner opens the owner link and presses **Approve & start sharing**.
4. The browser asks for camera permission and then a separate screen-sharing permission.
5. The viewer opens the private viewer link to receive the WebRTC stream.
6. The owner can stop the session at any time.

The owner must actively approve camera and screen sharing. This project does not secretly access a phone, bypass operating-system prompts, or enable background monitoring.

## Files

- `server.js` — Express server, Socket.IO signaling, Telegram bot and expiring sessions.
- `public/index.html` — owner page; CSS and JavaScript are embedded.
- `public/viewer.html` — viewer page; CSS and JavaScript are embedded.
- `package.json` — Node dependencies and start script.
- `.env.example` — environment variable template.

## Run locally

Use Node.js 20 or newer.

```bash
npm install
cp .env.example .env
```

Edit `.env` and set:

- `BOT_TOKEN` — token from BotFather.
- `TELEGRAM_CHAT_ID` — the private chat ID allowed to use the bot.
- `PUBLIC_URL` — your public HTTPS URL (for local testing, use a secure tunnel URL).

Then run:

```bash
npm start
```

Open `http://localhost:3000` to see the owner landing page. The camera and screen APIs require HTTPS in production (localhost is treated as a secure context by browsers).

## Deploy on Render

1. Push this folder to a private GitHub repository.
2. In Render, create a **Web Service** and connect the repository.
3. Build command: `npm install`
4. Start command: `npm start`
5. Add `BOT_TOKEN`, `TELEGRAM_CHAT_ID`, and `PUBLIC_URL` in Render Environment.
6. Set `PUBLIC_URL` to the exact Render HTTPS service URL.
7. Deploy, then send `/live` to your Telegram bot.

Keep the bot token out of GitHub. Do not commit `.env`.

## Real wallpaper asset

The pages look for a real video file at:

```text
public/wallpaper-8k.mp4
```

Add a high-quality MP4 that you own or are licensed to use. It is intentionally not fabricated or padded into the HTML. A 4 MB HTML file does not guarantee 8K quality; a genuine 8K video asset is usually much larger. Consider a 4K/1080p version for mobile bandwidth and performance.

## Production networking note

This starter uses a public STUN server. STUN alone cannot connect every pair of networks. For reliable production streaming, configure a TURN service and add its credentials to the `iceServers` arrays in both HTML files. Keep TURN credentials private and use short-lived credentials where possible.

## Important limitations

- Mobile browsers differ in their support for `getDisplayMedia`. Some phones/browsers may not allow screen sharing. The owner page reports an error if unavailable.
- This starter is designed for one owner and one viewer per session.
- Session records are kept in server memory. Restarting or redeploying the Render service invalidates active sessions.
- Render free instances may sleep when idle; this is not suitable for guaranteed always-on streaming.
- The viewer URL is a bearer secret. Anyone who obtains it may attempt to view while the owner is sharing. Share it only with a trusted person.
- Add stronger user authentication, rate limiting, HTTPS-only deployment, TURN, and persistent session storage before public production use.
