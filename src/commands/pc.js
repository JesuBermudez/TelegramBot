import { getPcInfo } from "../services/pcInfo.js";
import { escapeMarkdownV2 } from "../utils/escapeMarkdownV2.js";

function escapeMd(text) {
  return escapeMarkdownV2(String(text).replace(/\\/g, "\\\\"));
}

function formatBytes(bytes) {
  const gb = bytes / 1024 ** 3;
  if (gb >= 1) {
    return `${gb.toFixed(2)} GB`;
  }
  const mb = bytes / 1024 ** 2;
  return `${mb.toFixed(0)} MB`;
}

function formatUptime(totalSeconds) {
  const seconds = Math.floor(totalSeconds);
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;

  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0 || days > 0) parts.push(`${hours}h`);
  if (minutes > 0 || hours > 0 || days > 0) parts.push(`${minutes}m`);
  parts.push(`${secs}s`);

  return parts.join(" ");
}

function formatPlatform(platform) {
  if (platform === "win32") return "Windows";
  if (platform === "linux") return "Linux";
  if (platform === "darwin") return "macOS";
  return platform;
}

function formatBatteryStatus(status) {
  if (!status) return "";
  const map = {
    Charging: "Cargando",
    Discharging: "Descargando",
    Full: "Completa",
    "Not charging": "Conectada",
  };
  return map[status] ?? status;
}

function formatPcInfoMessage(info) {
  const cpu = escapeMd(`${info.cpuPercent.toFixed(1)}%`);

  const ram = escapeMd(
    `${formatBytes(info.ram.usedBytes)} / ${formatBytes(info.ram.totalBytes)} (${info.ram.percent.toFixed(1)}%)`,
  );

  const disk = escapeMd(
    `${formatBytes(info.disk.usedBytes)} / ${formatBytes(info.disk.totalBytes)} (${info.disk.percent.toFixed(1)}%)`,
  );

  let battery = "No disponible";
  if (info.battery !== null) {
    const statusLabel = formatBatteryStatus(info.battery.status);
    const suffix = statusLabel ? ` (${statusLabel})` : "";
    battery = escapeMd(`${info.battery.percent}%${suffix}`);
  }

  const temperature =
    info.temperatureCelsius !== null
      ? escapeMd(`${info.temperatureCelsius.toFixed(1)} °C`)
      : "No disponible";

  const uptime = escapeMd(formatUptime(info.uptimeSeconds));
  const osName = escapeMd(formatPlatform(info.platform));
  const host = escapeMd(info.hostname);

  return (
    `*Estado del PC* \\(${host} \\- ${osName}\\)\n\n` +
    `• *Uso de CPU:* ${cpu}\n` +
    `• *Uso de RAM:* ${ram}\n` +
    `• *Espacio en disco:* ${disk}\n` +
    `• *Batería:* ${battery}\n` +
    `• *Temperatura:* ${temperature}\n` +
    `• *Tiempo encendido:* ${uptime}`
  );
}

async function deleteCommandMessage(ctx) {
  try {
    const chatId = ctx.chat?.id;
    const messageId = ctx.message?.message_id;
    if (!chatId || !messageId) return;
    await ctx.telegram.deleteMessage(chatId, messageId);
  } catch {
    // Ignorar si el mensaje ya fue eliminado o no se tienen permisos
  }
}

/**
 * Secret /pc command handler: reports host resource usage and deletes the trigger message.
 */
export default async function pc(ctx) {
  try {
    await ctx.sendChatAction("typing");
    const info = await getPcInfo();
    await ctx.reply(formatPcInfoMessage(info), { parse_mode: "MarkdownV2" });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Error desconocido";
    console.error(`[ERROR] /pc: ${msg}`);
    await ctx.reply(
      "No pude obtener la información del PC\\. Intenta de nuevo más tarde\\.",
      { parse_mode: "MarkdownV2" },
    );
  } finally {
    await deleteCommandMessage(ctx);
  }
}
