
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
  cors: {
    origin: true,
    methods: ["GET", "POST"]
  }
});

const PORT = process.env.PORT || 3000;

// Prefer Render's actual service URL when deployed there.
const PUBLIC_URL = (
  process.env.RENDER_EXTERNAL_URL ||
  process.env.PUBLIC_URL ||
  ""
).replace(/\/+$/, "");

const SESSION_MINUTES = Math.max(
  5,
  Number(process.env.SESSION_MINUTES || 30)
);

const sessions = new Map();

app.disable("x-powered-by");

// Health check
app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "Live Phone Connect",
    publicUrlConfigured: Boolean(PUBLIC_URL),
    activeSessions: sessions.size
  });
});

// Main website
app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// Owner page
app.get("/owner/:token", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// Viewer page
app.get("/watch/:token", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "viewer.html"));
});

// Static assets
app.use(express.static(path.join(__dirname, "public"), {
  maxAge: "1h",
  index: "index.html"
}));

// Unknown routes
app.use((_req, res) => {
  res.status(404).send("Not Found");
});

function makeToken() {
  return crypto.randomBytes(24).toString("hex");
}

function getSessionByToken(token, role) {
  if (!token || !["owner", "viewer"].includes(role)) {
    return null;
  }

  for (const session of sessions.values()) {
    if (role === "owner" && session.ownerToken === token) {
      return session;
    }

    if (role === "viewer" && session.viewerToken === token) {
      return session;
    }
  }

  return null;
}

function expireOldSessions() {
  const now = Date.now();

  for (const [id, session] of sessions.entries()) {
    if (session.expiresAt <= now) {
      io.to(`owner:${id}`).emit(
        "session-ended",
        "This viewing link has expired."
      );

      io.to(`viewer:${id}`).emit(
        "session-ended",
        "This viewing link has expired."
      );

      sessions.delete(id);
    }
  }
}

setInterval(expireOldSessions, 60_000).unref();

// Telegram bot
const botToken = process.env.BOT_TOKEN;
const allowedChatId = process.env.TELEGRAM_CHAT_ID;

let bot = null;

if (botToken) {
  bot = new TelegramBot(botToken, {
    polling: true
  });

  bot.onText(/^\/start(?:@\w+)?$/, async (msg) => {
    if (
      allowedChatId &&
      String(msg.chat.id) !== String(allowedChatId)
    ) {
      return;
    }

    await bot.sendMessage(
      msg.chat.id,
      "Welcome to Live Phone Connect.\n\n" +
      "Send /live to create a private session.\n" +
      "The phone owner must open the owner link and approve " +
      "camera and screen-sharing permissions."
    );
  });

  bot.onText(/^\/live(?:@\w+)?$/, async (msg) => {
    if (
      allowedChatId &&
      String(msg.chat.id) !== String(allowedChatId)
    ) {
      return bot.sendMessage(
        msg.chat.id,
        "This bot is not enabled for this chat."
      );
    }

    if (!PUBLIC_URL) {
      return bot.sendMessage(
        msg.chat.id,
        "Server URL is not configured. Set PUBLIC_URL in Render."
      );
    }

    try {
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

      const ownerLink =
        `${PUBLIC_URL}/owner/${session.ownerToken}`;

      const viewerLink =
        `${PUBLIC_URL}/watch/${session.viewerToken}`;

      const message =
        "🔐 NEW PRIVATE SESSION\n\n" +
        "PHONE OWNER — open this link on the phone that will share:\n" +
        ownerLink + "\n\n" +
        "VIEWER — open this link to watch:\n" +
        viewerLink + "\n\n" +
        `Session expires in ${SESSION_MINUTES} minutes.\n\n` +
        "The phone owner must approve camera and screen sharing.";

      await bot.sendMessage(msg.chat.id, message, {
        disable_web_page_preview: true
      });

      console.log("New session created:", id);
    } catch (error) {
      console.error("Session creation error:", error.message);

      await bot.sendMessage(
        msg.chat.id,
        "Could not create the session. Please try again."
      );
    }
  });

  bot.on("polling_error", (err) => {
    console.error("Telegram polling error:", err.message);
  });

  bot.on("webhook_error", (err) => {
    console.error("Telegram webhook error:", err.message);
  });

} else {
  console.warn(
    "BOT_TOKEN is missing. Telegram commands are disabled."
  );
}

// Socket.IO
io.on("connection", (socket) => {
  console.log("Socket connected:", socket.id);

  socket.on("join-session", ({ token, role } = {}, callback = () => {}) => {
    if (typeof callback !== "function") return;

    const session = getSessionByToken(token, role);

    if (!session || session.expiresAt <= Date.now()) {
      callback({
        ok: false,
        error: "Invalid or expired session link."
      });
      return;
    }

    if (role === "owner") {
      if (
        session.ownerSocket &&
        session.ownerSocket !== socket.id
      ) {
        io.to(session.ownerSocket).emit(
          "session-ended",
          "The owner page was opened in another browser."
        );
      }

      session.ownerSocket = socket.id;
      socket.join(`owner:${session.id}`);

      callback({
        ok: true,
        expiresAt: session.expiresAt
      });

      if (session.viewerSocket) {
        io.to(socket.id).emit("viewer-ready");
      }

    } else if (role === "viewer") {
      if (
        session.viewerSocket &&
        session.viewerSocket !== socket.id
      ) {
        callback({
          ok: false,
          error: "A viewer is already connected."
        });
        return;
      }

      session.viewerSocket = socket.id;
      socket.join(`viewer:${session.id}`);

      callback({
        ok: true,
        expiresAt: session.expiresAt
      });

      if (session.ownerSocket) {
        io.to(session.ownerSocket).emit("viewer-ready");
      }
    }

    socket.data.sessionId = session.id;
    socket.data.role = role;
  });

  // WebRTC signaling
  socket.on("signal", (data = {}) => {
    const id = socket.data.sessionId;
    const role = socket.data.role;

    if (!id || !role || !sessions.has(id)) return;

    const session = sessions.get(id);

    if (session.expiresAt <= Date.now()) return;

    const targetRoom =
      role === "owner" ? `viewer:${id}` : `owner:${id}`;

    io.to(targetRoom).emit("signal", {
      description: data.description,
      candidate: data.candidate
    });
  });

  // Owner has approved sharing
  socket.on("owner-sharing", () => {
    const id = socket.data.sessionId;

    if (
      !id ||
      socket.data.role !== "owner" ||
      !sessions.has(id)
    ) {
      return;
    }

    const session = sessions.get(id);

    session.ownerApproved = true;

    io.to(`viewer:${id}`).emit("owner-sharing");

    if (session.viewerSocket) {
      io.to(session.ownerSocket).emit("viewer-ready");
    }
  });

  // Stop session — only the owner can do this
  socket.on("stop-sharing", () => {
    const id = socket.data.sessionId;

    if (
      !id ||
      socket.data.role !== "owner" ||
      !sessions.has(id)
    ) {
      return;
    }

    io.to(`owner:${id}`).emit(
      "session-ended",
      "The owner stopped sharing."
    );

    io.to(`viewer:${id}`).emit(
      "session-ended",
      "The owner stopped sharing."
    );

    sessions.delete(id);
  });

  socket.on("disconnect", () => {
    const id = socket.data.sessionId;

    if (!id || !sessions.has(id)) return;

    const session = sessions.get(id);

    if (
      socket.data.role === "owner" &&
      session.ownerSocket === socket.id
    ) {
      io.to(`viewer:${id}`).emit(
        "owner-disconnected",
        "The phone owner disconnected."
      );

      session.ownerSocket = null;
    }

    if (
      socket.data.role === "viewer" &&
      session.viewerSocket === socket.id
    ) {
      io.to(`owner:${id}`).emit("viewer-disconnected");

      session.viewerSocket = null;
    }
  });
});

// Start server
server.listen(PORT, "0.0.0.0", () => {
  console.log(`Server listening on port ${PORT}`);
  console.log(`Public URL: ${PUBLIC_URL || "NOT CONFIGURED"}`);
});
