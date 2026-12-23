require("dotenv").config();

const crypto = require("crypto");
const path = require("path");
const http = require("http");
const express = require("express");
const { Server } = require("socket.io");
const TelegramBot = require("node-telegram-bot-api");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: true, methods: ["GET", "POST"] }
});

const PORT = process.env.PORT || 3000;
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/+$/, "");
const SESSION_MINUTES = Math.max(5, Number(process.env.SESSION_MINUTES || 30));
const sessions = new Map();

app.use(express.static(path.join(__dirname, "public"), {
  extensions: ["html"],
  maxAge: "1h"
}));

app.get("/", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.get("/owner/:token", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.get("/watch/:token", (_req, res) => res.sendFile(path.join(__dirname, "public", "viewer.html")));
app.get("/health", (_req, res) => res.json({ ok: true }));

function makeToken() {
  return crypto.randomBytes(24).toString("hex");
}

function getSessionByToken(token, role) {
  if (!token) return null;
  for (const session of sessions.values()) {
    if (role === "owner" && session.ownerToken === token) return session;
    if (role === "viewer" && session.viewerToken === token) return session;
  }
  return null;
}

function expireOldSessions() {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (session.expiresAt <= now) {
      io.to(`owner:${id}`).emit("session-ended", "This viewing link has expired.");
      io.to(`viewer:${id}`).emit("session-ended", "This viewing link has expired.");
      sessions.delete(id);
    }
  }
}
setInterval(expireOldSessions, 60_000).unref();

const botToken = process.env.BOT_TOKEN;
const allowedChatId = process.env.TELEGRAM_CHAT_ID;
let bot = null;

if (botToken) {
  bot = new TelegramBot(botToken, { polling: true });

  bot.onText(/^\/start(?:@\w+)?$/, async (msg) => {
    if (allowedChatId && String(msg.chat.id) !== String(allowedChatId)) return;
    bot.sendMessage(msg.chat.id,
      "Welcome. Send /live to create a private, time-limited camera and screen-sharing session. The phone owner must open the owner link and approve each browser permission.");
  });

  bot.onText(/^\/live(?:@\w+)?$/, async (msg) => {
    if (allowedChatId && String(msg.chat.id) !== String(allowedChatId)) {
      return bot.sendMessage(msg.chat.id, "This bot is not enabled for this chat.");
    }
    if (!PUBLIC_URL) {
      return bot.sendMessage(msg.chat.id, "The server is missing its PUBLIC_URL configuration. Add your Render URL in the environment settings.");
    }

    const id = crypto.randomBytes(12).toString("hex");
    const session = {
      id,
      ownerToken: makeToken(),
      viewerToken: makeToken(),
      expiresAt: Date.now() + SESSION_MINUTES * 60_000,
      ownerSocket: null,
      viewerSocket: null,
      ownerApproved: false
    };
    sessions.set(id, session);

    const ownerLink = `${PUBLIC_URL}/owner/${session.ownerToken}`;
    const viewerLink = `${PUBLIC_URL}/watch/${session.viewerToken}`;

    const message =
      "🔐 New private live session created\n\n" +
      "PHONE OWNER — open this link on the phone that will share:\n" + ownerLink + "\n\n" +
      "VIEWER — keep this link private and open it to watch:\n" + viewerLink + "\n\n" +
      `Expires in ${SESSION_MINUTES} minutes. The owner must approve camera and screen sharing in the browser.`;
    await bot.sendMessage(msg.chat.id, message, { disable_web_page_preview: true });
  });

  bot.on("polling_error", (err) => console.error("Telegram polling error:", err.message));
} else {
  console.warn("BOT_TOKEN is not set. Website will run, but Telegram commands are disabled.");
}

io.on("connection", (socket) => {
  socket.on("join-session", ({ token, role } = {}, callback = () => {}) => {
    const session = getSessionByToken(token, role);
    if (!session || session.expiresAt <= Date.now()) {
      callback({ ok: false, error: "Invalid or expired session link." });
      return;
    }

    if (role === "owner") {
      if (session.ownerSocket && session.ownerSocket !== socket.id) {
        io.to(session.ownerSocket).emit("session-ended", "The owner page was opened in another browser.");
      }
      session.ownerSocket = socket.id;
      socket.join(`owner:${session.id}`);
      callback({ ok: true, expiresAt: session.expiresAt });
      if (session.viewerSocket) io.to(socket.id).emit("viewer-ready");
    } else if (role === "viewer") {
      if (session.viewerSocket && session.viewerSocket !== socket.id) {
        callback({ ok: false, error: "A viewer is already connected." });
        return;
      }
      session.viewerSocket = socket.id;
      socket.join(`viewer:${session.id}`);
      callback({ ok: true, expiresAt: session.expiresAt });
      if (session.ownerSocket) io.to(session.ownerSocket).emit("viewer-ready");
    } else {
      callback({ ok: false, error: "Invalid role." });
    }

    socket.data.sessionId = session.id;
    socket.data.role = role;
  });

  socket.on("signal", ({ description, candidate } = {}) => {
    const id = socket.data.sessionId;
    const role = socket.data.role;
    if (!id || !role || !sessions.has(id)) return;
    const targetRoom = role === "owner" ? `viewer:${id}` : `owner:${id}`;
    io.to(targetRoom).emit("signal", { description, candidate });
  });

  socket.on("owner-sharing", () => {
    const id = socket.data.sessionId;
    if (!id || socket.data.role !== "owner" || !sessions.has(id)) return;
    sessions.get(id).ownerApproved = true;
    io.to(`viewer:${id}`).emit("owner-sharing");
    // If the viewer joined before the owner approved sharing, start negotiation now.
    if (sessions.get(id).viewerSocket) {
      io.to(sessions.get(id).ownerSocket).emit("viewer-ready");
    }
  });

  socket.on("stop-sharing", () => {
    const id = socket.data.sessionId;
    if (!id) return;
    io.to(`owner:${id}`).emit("session-ended", "The owner stopped sharing.");
    io.to(`viewer:${id}`).emit("session-ended", "The owner stopped sharing.");
    sessions.delete(id);
  });

  socket.on("disconnect", () => {
    const id = socket.data.sessionId;
    if (!id || !sessions.has(id)) return;
    const session = sessions.get(id);
    if (socket.data.role === "owner" && session.ownerSocket === socket.id) {
      io.to(`viewer:${id}`).emit("owner-disconnected", "The phone owner disconnected.");
      session.ownerSocket = null;
    }
    if (socket.data.role === "viewer" && session.viewerSocket === socket.id) {
      io.to(`owner:${id}`).emit("viewer-disconnected");
      session.viewerSocket = null;
    }
  });
});

server.listen(PORT, () => {
  console.log(`Live Phone Connect listening on port ${PORT}`);
});
