import http from "node:http";
import axios from "axios";

const DEFAULT_IPC_HOST = "127.0.0.1";
const DEFAULT_IPC_PORT = 5201;
const DEFAULT_BRIDGE_TARGET_URL = "http://127.0.0.1:5199/internal/bot-message";
const MAX_BRIDGE_MEDIA_BYTES = 50 * 1024 * 1024; // Matches Telegram 50MB bot limit (~67MB JSON with base64)
const SYNTHETIC_USER_TTL_MS = 2 * 60 * 1000;
const RECENT_MSG_CACHE_LIMIT = 200;

const TRANSIENT_STATUS_REGEX = /^(?:⏳|🤖\s*Pensando\b|⚙\s*Procesando\b|📤\s*Enviando\b)/i;

const MEDIA_METHOD_CONFIG = {
  sendPhoto: { field: "photo", mimetype: "image/jpeg", fileName: "image.jpg", isSticker: false },
  sendVideo: { field: "video", mimetype: "video/mp4", fileName: "video.mp4", isSticker: false },
  sendAudio: { field: "audio", mimetype: "audio/mpeg", fileName: "audio.mp3", isSticker: false },
  sendVoice: { field: "voice", mimetype: "audio/ogg; codecs=opus", fileName: "voice.ogg", isSticker: false },
  sendDocument: { field: "document", mimetype: "application/octet-stream", fileName: "document", isSticker: false },
  sendSticker: { field: "sticker", mimetype: "image/webp", fileName: "sticker.webp", isSticker: true },
};

/**
 * Convert Telegram MarkdownV2 or HTML text into clean WhatsApp-compatible text
 * before sending it through `/internal/bot-message`.
 */
export function formatOutgoingBridgeText(text, parseMode) {
  if (!text) return "";
  if (parseMode !== "MarkdownV2") return String(text);

  let result = String(text);
  // MarkdownV2 links [label](url) -> label (enlace: url)
  result = result.replace(/(?<!\\)\[([^\]]+)\]\(([^)]+)\)/g, "$1 (enlace: $2)");
  // MarkdownV2 spoilers ||text|| -> text
  result = result.replace(/\|\|([\s\S]*?)\|\|/g, "$1");
  // Unescape MarkdownV2 backslash-escaped punctuation
  result = result.replace(/\\([_*[\]()~`>#+\-=|{}.!\\])/g, "$1");
  return result;
}

function isLoopbackAddress(ip = "") {
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

function isTransientStatusText(text) {
  return typeof text === "string" && TRANSIENT_STATUS_REGEX.test(text.trim());
}

/**
 * Installs bidirectional IPC between this Telegram bot and `telegram-to-wpp`:
 * 1. Exposes `POST /internal/bridge-update` on loopback so WhatsApp `/commands`
 *    run through `bot.handleUpdate(update)`.
 * 2. Intercepts bot responses sent to the bridged group (and synthetic bridge DMs)
 *    and forwards them to `telegram-to-wpp`'s `POST /internal/bot-message`.
 */
export function setupBridgeIpc(bot, log = console.error) {
  const enabled = process.env.BRIDGE_IPC_ENABLED !== "false";
  if (!enabled) {
    return {
      close: () => {},
      forwardVideoToBridge: async () => {},
    };
  }

  const ipcHost = process.env.BRIDGE_IPC_HOST || DEFAULT_IPC_HOST;
  const ipcPort = Number.parseInt(process.env.BRIDGE_IPC_PORT || String(DEFAULT_IPC_PORT), 10);
  const bridgeTargetUrl = process.env.BRIDGE_TARGET_URL || DEFAULT_BRIDGE_TARGET_URL;

  const knownGroupIds = new Set();
  if (process.env.TELEGRAM_GROUP_ID) {
    knownGroupIds.add(String(process.env.TELEGRAM_GROUP_ID).trim());
  }

  // Tracks synthetic `from.id`s created by `telegram-to-wpp` for DM-style commands like /help
  const syntheticUsers = new Map();
  // Tracks recent messages in the group for `replyTo` context when forwarding bot replies
  const recentMessages = new Map();

  const rememberMessage = (message) => {
    if (!message || !message.message_id) return;
    const msgText = message.text || message.caption;
    if (!msgText) return;

    const fromName = message.from?.is_bot
      ? `🤖 ${message.from?.first_name || message.from?.username || "Bot"}`
      : message.from?.first_name || message.from?.username || "Usuario";

    recentMessages.set(String(message.message_id), {
      text: msgText,
      fromName,
      isFromBot: Boolean(message.from?.is_bot),
    });

    if (recentMessages.size > RECENT_MSG_CACHE_LIMIT) {
      const oldestKey = recentMessages.keys().next().value;
      if (oldestKey !== undefined) recentMessages.delete(oldestKey);
    }
  };

  const cleanupSyntheticUsers = () => {
    const now = Date.now();
    for (const [id, expiresAt] of syntheticUsers.entries()) {
      if (expiresAt <= now) syntheticUsers.delete(id);
    }
  };

  const getBotDisplayName = () => {
    if (process.env.BRIDGE_BOT_DISPLAY_NAME) {
      return process.env.BRIDGE_BOT_DISPLAY_NAME;
    }
    const name = bot.botInfo?.first_name || bot.botInfo?.username || "TeamCodersBot";
    return `🤖 ${name}`;
  };

  const postToBridge = async (payload) => {
    const timeoutMs = payload?.media ? 120_000 : 10_000;
    try {
      const res = await fetch(bridgeTargetUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        log("bridge-ipc", `POST ${bridgeTargetUrl} responded ${res.status}`);
      }
    } catch (err) {
      log("bridge-ipc", `Error enviando mensaje al bridge: ${err?.message ?? err}`);
    }
  };

  const resolveReplyTo = (payload) => {
    const replyId =
      payload?.reply_to_message_id ?? payload?.reply_parameters?.message_id;
    if (!replyId) return undefined;
    return recentMessages.get(String(replyId));
  };

  const extractMediaInfo = async (method, payload, result) => {
    const cfg = MEDIA_METHOD_CONFIG[method];
    if (!cfg) return null;

    const input = payload?.[cfg.field];
    let buffer = null;
    let fileName = input?.filename || cfg.fileName;
    let mimetype = cfg.mimetype;

    if (input && typeof input === "object" && Buffer.isBuffer(input.source)) {
      buffer = input.source;
    } else if (result) {
      let fileId = null;
      if (method === "sendPhoto" && Array.isArray(result.photo) && result.photo.length > 0) {
        fileId = result.photo[result.photo.length - 1].file_id;
      } else if (method === "sendVideo" && result.video) {
        fileId = result.video.file_id;
        mimetype = result.video.mime_type || mimetype;
        fileName = result.video.file_name || fileName;
      } else if (method === "sendAudio" && result.audio) {
        fileId = result.audio.file_id;
        mimetype = result.audio.mime_type || mimetype;
        fileName = result.audio.file_name || fileName;
      } else if (method === "sendVoice" && result.voice) {
        fileId = result.voice.file_id;
        mimetype = result.voice.mime_type || mimetype;
      } else if (method === "sendDocument" && result.document) {
        fileId = result.document.file_id;
        mimetype = result.document.mime_type || mimetype;
        fileName = result.document.file_name || fileName;
      } else if (method === "sendSticker" && result.sticker) {
        if (result.sticker.is_animated || result.sticker.is_video) {
          return { unsupportedSticker: true };
        }
        fileId = result.sticker.file_id;
      }

      if (fileId) {
        const fileLink = await bot.telegram.getFileLink(fileId);
        const resp = await axios.get(fileLink.href, {
          responseType: "arraybuffer",
          timeout: 30_000,
        });
        buffer = Buffer.from(resp.data);
      }
    }

    if (!buffer || buffer.byteLength > MAX_BRIDGE_MEDIA_BYTES) {
      return null;
    }

    return {
      base64: buffer.toString("base64"),
      mimetype,
      fileName,
      isSticker: cfg.isSticker,
    };
  };

  const forwardApiResultToBridge = async (method, payload, result) => {
    const chatId = payload?.chat_id !== undefined ? String(payload.chat_id) : "";
    if (!chatId || !knownGroupIds.has(chatId)) return;

    const tgMessageId = result?.message_id;
    const replyTo = resolveReplyTo(payload);

    if (method === "sendMessage") {
      const rawText = payload?.text ?? result?.text ?? "";
      if (!rawText || isTransientStatusText(rawText)) return;

      const text = formatOutgoingBridgeText(rawText, payload?.parse_mode);
      if (result) rememberMessage(result);

      await postToBridge({
        fromName: getBotDisplayName(),
        text,
        tgMessageId,
        replyTo,
      });
      return;
    }

    if (method in MEDIA_METHOD_CONFIG) {
      const mediaInfo = await extractMediaInfo(method, payload, result);
      if (mediaInfo?.unsupportedSticker) {
        await postToBridge({
          fromName: getBotDisplayName(),
          text: "🎨 [Sticker animado]",
          tgMessageId,
          replyTo,
        });
        return;
      }

      const rawCaption = payload?.caption ?? result?.caption;
      const text = rawCaption
        ? formatOutgoingBridgeText(rawCaption, payload?.parse_mode)
        : undefined;

      if (result) rememberMessage(result);

      if (mediaInfo) {
        await postToBridge({
          fromName: getBotDisplayName(),
          ...(text ? { text } : {}),
          media: mediaInfo,
          tgMessageId,
          replyTo,
        });
      } else if (text) {
        await postToBridge({
          fromName: getBotDisplayName(),
          text,
          tgMessageId,
          replyTo,
        });
      }
    }
  };

  const wrapTelegramClient = (telegramClient) => {
    if (!telegramClient || telegramClient.__bridgeWrapped) return;
    const originalCallApi = telegramClient.callApi.bind(telegramClient);

    telegramClient.callApi = async (method, payload = {}, extra) => {
      cleanupSyntheticUsers();
      const targetChatId =
        payload?.chat_id !== undefined ? String(payload.chat_id) : "";

      // DM-targeting commands (/help, /commands) invoked from WhatsApp have a hashed
      // synthetic `from.id`; route their reply straight to WhatsApp instead of failing on Telegram.
      if (
        method === "sendMessage" &&
        targetChatId &&
        syntheticUsers.has(targetChatId) &&
        !knownGroupIds.has(targetChatId)
      ) {
        const rawText = payload?.text ?? "";
        if (rawText && !isTransientStatusText(rawText)) {
          void postToBridge({
            fromName: getBotDisplayName(),
            text: formatOutgoingBridgeText(rawText, payload?.parse_mode),
          });
        }
        return { message_id: 0, text: rawText };
      }

      const result = await originalCallApi(method, payload, extra);

      if (method === "sendMessage" || method in MEDIA_METHOD_CONFIG) {
        void forwardApiResultToBridge(method, payload, result).catch((err) => {
          log("bridge-ipc", `Error reenviando respuesta (${method}): ${err?.message ?? err}`);
        });
      }

      return result;
    };

    telegramClient.__bridgeWrapped = true;
  };

  // Wrap both `bot.telegram` (used directly by helpers) and per-update `ctx.telegram`
  wrapTelegramClient(bot.telegram);
  bot.use((ctx, next) => {
    wrapTelegramClient(ctx.telegram);
    if (!ctx.update?.__isBridgeSynthetic && ctx.from?.id !== undefined) {
      syntheticUsers.delete(String(ctx.from.id));
    }
    if (ctx.message) {
      rememberMessage(ctx.message);
    }
    return next();
  });

  const server = http.createServer((req, res) => {
    const remoteIp = req.socket.remoteAddress || "";
    if (!isLoopbackAddress(remoteIp)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden" }));
      return;
    }

    if (req.method !== "POST" || req.url !== "/internal/bridge-update") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    let rawBody = "";
    let aborted = false;
    req.on("data", (chunk) => {
      rawBody += chunk;
      if (rawBody.length > 1024 * 1024) {
        aborted = true;
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Payload too large" }));
        req.destroy();
      }
    });

    req.on("end", () => {
      if (aborted) return;
      let update;
      try {
        update = JSON.parse(rawBody);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid JSON" }));
        return;
      }

      if (!update || typeof update !== "object" || !update.message?.chat?.id) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid Telegram update payload" }));
        return;
      }

      const groupId = String(update.message.chat.id);
      knownGroupIds.add(groupId);

      const senderId = update.message.from?.id;
      if (senderId !== undefined && senderId !== null) {
        syntheticUsers.set(String(senderId), Date.now() + SYNTHETIC_USER_TTL_MS);
      }

      Object.defineProperty(update, "__isBridgeSynthetic", {
        value: true,
        enumerable: false,
      });

      // Respond immediately so `dispatchLocalBotUpdate`'s 2.5s timeout never fires on slow commands
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));

      void bot.handleUpdate(update).catch((err) => {
        log("bridge-ipc", `Error procesando update del bridge: ${err?.message ?? err}`);
      });
    });
  });

  server.on("error", (err) => {
    log("bridge-ipc", `Error en servidor IPC (${ipcHost}:${ipcPort}): ${err?.message ?? err}`);
  });

  server.listen(ipcPort, ipcHost, () => {
    log("bridge-ipc", `Escuchando comandos del bridge en http://${ipcHost}:${ipcPort}/internal/bridge-update`);
  });

  const forwardVideoToBridge = async (chatId, videoBuffer, fileName, caption, tgMessageId) => {
    if (!knownGroupIds.has(String(chatId))) return;

    if (videoBuffer && videoBuffer.byteLength <= MAX_BRIDGE_MEDIA_BYTES) {
      await postToBridge({
        fromName: getBotDisplayName(),
        ...(caption ? { text: caption } : {}),
        media: {
          base64: videoBuffer.toString("base64"),
          mimetype: "video/mp4",
          fileName: fileName || "video.mp4",
          isSticker: false,
        },
        tgMessageId,
      });
    } else {
      await postToBridge({
        fromName: getBotDisplayName(),
        text: caption
          ? `${caption}\n🎥 Video enviado al grupo de Telegram (supera el límite del bridge).`
          : "🎥 Video enviado al grupo de Telegram (supera el límite del bridge).",
        tgMessageId,
      });
    }
  };

  return {
    close: () => {
      try {
        server.close();
      } catch {}
    },
    forwardVideoToBridge,
  };
}
