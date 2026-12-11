import { exec } from "child_process";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { promisify } from "util";

const execAsync = promisify(exec);
const COMMAND_TIMEOUT_MS = 5000;
const CPU_SAMPLE_MS = 500;

function readCpuTotals() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;

  for (const cpu of cpus) {
    const { user, nice, sys, idle: cpuIdle, irq } = cpu.times;
    idle += cpuIdle;
    total += user + nice + sys + cpuIdle + irq;
  }

  return { idle, total };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runCommand(command) {
  try {
    const { stdout } = await execAsync(command, {
      timeout: COMMAND_TIMEOUT_MS,
      windowsHide: true,
    });
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function parseNumber(value) {
  if (value === null || value === undefined) return null;
  const parsed = Number(String(value).trim());
  return Number.isFinite(parsed) ? parsed : null;
}

async function getCpuUsagePercent() {
  const start = readCpuTotals();
  await delay(CPU_SAMPLE_MS);
  const end = readCpuTotals();

  const idleDelta = end.idle - start.idle;
  const totalDelta = end.total - start.total;

  if (totalDelta <= 0) return 0;

  const usage = ((totalDelta - idleDelta) / totalDelta) * 100;
  return Math.min(100, Math.max(0, Math.round(usage * 10) / 10));
}

async function getRamUsage() {
  const totalBytes = os.totalmem();
  let freeBytes = os.freemem();

  if (process.platform === "linux") {
    try {
      const meminfo = await fs.readFile("/proc/meminfo", "utf8");
      const match = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB$/m);
      if (match) {
        freeBytes = Number(match[1]) * 1024;
      }
    } catch {
      // Fallback to os.freemem()
    }
  }

  const usedBytes = Math.max(0, totalBytes - freeBytes);
  const percent = totalBytes > 0 ? (usedBytes / totalBytes) * 100 : 0;

  return { usedBytes, totalBytes, percent };
}

function getWindowsSystemRoot() {
  const systemDrive = process.env.SystemDrive?.trim() || "C:";
  return systemDrive.endsWith("\\") ? systemDrive : `${systemDrive}\\`;
}

async function getDiskUsage() {
  const targetPath =
    process.platform === "win32" ? getWindowsSystemRoot() : "/";

  const stats = await fs.statfs(targetPath);
  const totalBytes = stats.blocks * stats.bsize;
  const freeBytes = stats.bfree * stats.bsize;
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  const percent = totalBytes > 0 ? (usedBytes / totalBytes) * 100 : 0;

  return { usedBytes, totalBytes, percent };
}

async function getBatteryInfo() {
  if (process.platform === "linux") {
    try {
      const entries = await fs.readdir("/sys/class/power_supply");
      const batteries = entries.filter((name) => /^BAT\d+$/.test(name)).sort();

      for (const bat of batteries) {
        const batDir = path.join("/sys/class/power_supply", bat);
        const [capRaw, statusRaw] = await Promise.all([
          fs.readFile(path.join(batDir, "capacity"), "utf8").catch(() => null),
          fs.readFile(path.join(batDir, "status"), "utf8").catch(() => null),
        ]);

        const percent = parseNumber(capRaw);
        if (percent !== null) {
          return {
            percent: Math.min(100, Math.max(0, percent)),
            status: statusRaw ? statusRaw.trim() : null,
          };
        }
      }
    } catch {
      // No battery sysfs available
    }
    return null;
  }

  if (process.platform === "win32") {
    const out = await runCommand(
      'powershell -NoProfile -Command "(Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue | Select-Object -First 1).EstimatedChargeRemaining"',
    );
    const percent = parseNumber(out);
    return percent !== null ? { percent, status: null } : null;
  }

  return null;
}

async function getTemperatureCelsius() {
  if (process.platform === "linux") {
    const preferredDrivers = [
      "k10temp",
      "coretemp",
      "zenpower",
      "cpu_thermal",
      "acpitz",
    ];

    try {
      const entries = await fs.readdir("/sys/class/hwmon");
      const candidates = [];

      for (const entry of entries) {
        const hwmonDir = path.join("/sys/class/hwmon", entry);
        const nameRaw = await fs
          .readFile(path.join(hwmonDir, "name"), "utf8")
          .catch(() => null);
        const name = nameRaw ? nameRaw.trim().toLowerCase() : "";
        const tempRaw = await fs
          .readFile(path.join(hwmonDir, "temp1_input"), "utf8")
          .catch(() => null);
        const tempMilli = parseNumber(tempRaw);

        if (tempMilli !== null && tempMilli > -50000 && tempMilli < 150000) {
          const priority = preferredDrivers.indexOf(name);
          candidates.push({
            priority: priority === -1 ? 999 : priority,
            celsius: Math.round((tempMilli / 1000) * 10) / 10,
          });
        }
      }

      if (candidates.length > 0) {
        candidates.sort((a, b) => a.priority - b.priority);
        return candidates[0].celsius;
      }
    } catch {
      // Fallback to thermal_zone
    }

    try {
      const zones = await fs.readdir("/sys/class/thermal");
      for (const zone of zones.filter((z) => /^thermal_zone\d+$/.test(z))) {
        const tempRaw = await fs
          .readFile(path.join("/sys/class/thermal", zone, "temp"), "utf8")
          .catch(() => null);
        const tempMilli = parseNumber(tempRaw);
        if (tempMilli !== null && tempMilli > -50000 && tempMilli < 150000) {
          return Math.round((tempMilli / 1000) * 10) / 10;
        }
      }
    } catch {
      // No thermal_zone available
    }

    return null;
  }

  if (process.platform === "win32") {
    const out = await runCommand(
      'powershell -NoProfile -Command "$t = Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction SilentlyContinue | Select-Object -First 1; if ($t) { [math]::Round(($t.CurrentTemperature / 10) - 273.15, 1) }"',
    );
    return parseNumber(out);
  }

  return null;
}

/**
 * Collects CPU, RAM, disk, battery, temperature, and uptime metrics.
 */
export async function getPcInfo() {
  // Sample CPU before spawning PowerShell subprocesses so their startup spike does not skew the reading.
  const cpuPercent = await getCpuUsagePercent();
  const [ram, disk, battery, temperatureCelsius] = await Promise.all([
    getRamUsage(),
    getDiskUsage(),
    getBatteryInfo(),
    getTemperatureCelsius(),
  ]);

  return {
    platform: os.platform(),
    hostname: os.hostname(),
    cpuPercent,
    ram,
    disk,
    battery,
    temperatureCelsius,
    uptimeSeconds: os.uptime(),
  };
}
