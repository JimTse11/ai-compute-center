"use strict";

/**
 * AI 算力中心示例服务器（零依赖，仅 Node 标准库）
 *
 * - 静态服务：index.html / styles.css / app.js（白名单，防目录穿越）
 * - GET /api/hardware：本机硬件遥测
 *     Linux 优先读 /proc/stat 做 CPU 差分、/proc/meminfo 读可用内存、
 *     /proc/net/dev 做网络速率差分；其它平台用 os 模块兜底。
 *     进程占用通过 ps 读取，失败时返回 null；温度无传感器时返回 null，
 *     不编造数值。
 * - 默认只绑定 127.0.0.1:4173。监控接口包含进程名等本机信息，
 *   不要直接暴露到公网；如需远程访问，请放在带鉴权的反向代理之后。
 */

const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT) || 4173;
const ROOT = __dirname;

const STATIC_FILES = new Map([
  ["/", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/index.html", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["/styles.css", { file: "styles.css", type: "text/css; charset=utf-8" }],
  ["/app.js", { file: "app.js", type: "text/javascript; charset=utf-8" }],
]);

/* ---------------- CPU ---------------- */
function readProcStat() {
  // 返回 [{ idle, total }, ...]，第一项为汇总，其余为分核；非 Linux 返回 null。
  let text;
  try {
    text = fs.readFileSync("/proc/stat", "utf8");
  } catch {
    return null;
  }
  const rows = [];
  for (const line of text.split("\n")) {
    if (!/^cpu\d*\s/.test(line)) continue;
    const parts = line.trim().split(/\s+/).slice(1).map(Number);
    if (parts.length < 5 || parts.some((n) => !Number.isFinite(n))) continue;
    const idle = parts[3] + (parts[4] || 0); // idle + iowait
    const total = parts.reduce((sum, n) => sum + n, 0);
    rows.push({ idle, total });
  }
  return rows.length ? rows : null;
}

function readOsCpuTimes() {
  const cpus = os.cpus();
  const perCore = cpus.map((cpu) => {
    const t = cpu.times;
    const idle = t.idle;
    const total = t.user + t.nice + t.sys + t.idle + t.irq;
    return { idle, total };
  });
  const aggregate = perCore.reduce(
    (acc, row) => ({ idle: acc.idle + row.idle, total: acc.total + row.total }),
    { idle: 0, total: 0 }
  );
  return [aggregate, ...perCore];
}

function readCpuSnapshot() {
  return readProcStat() || readOsCpuTimes();
}

function cpuPercentBetween(prev, next) {
  if (!prev || !next) return null;
  const idleDelta = next.idle - prev.idle;
  const totalDelta = next.total - prev.total;
  if (totalDelta <= 0) return null;
  const percent = (1 - idleDelta / totalDelta) * 100;
  return Math.max(0, Math.min(100, Math.round(percent * 10) / 10));
}

let prevCpuSnapshot = null;

async function sampleCpu() {
  let snapshot = readCpuSnapshot();
  if (!prevCpuSnapshot || prevCpuSnapshot.length !== snapshot.length) {
    // 首次采样：间隔一小段时间再读一次，保证能算出差分。
    const first = snapshot;
    await new Promise((resolve) => setTimeout(resolve, 150));
    snapshot = readCpuSnapshot();
    const result = buildCpuResult(first, snapshot);
    prevCpuSnapshot = snapshot;
    return result;
  }
  const result = buildCpuResult(prevCpuSnapshot, snapshot);
  prevCpuSnapshot = snapshot;
  return result;
}

function buildCpuResult(prev, next) {
  const perCorePercent = [];
  for (let i = 1; i < next.length; i += 1) {
    perCorePercent.push(cpuPercentBetween(prev[i], next[i]));
  }
  return {
    totalPercent: cpuPercentBetween(prev[0], next[0]),
    perCorePercent,
    cores: Math.max(0, next.length - 1) || os.cpus().length,
    loadAverage: os.loadavg().map((n) => Math.round(n * 100) / 100),
  };
}

/* ---------------- 内存 ---------------- */
function readMemory() {
  try {
    const text = fs.readFileSync("/proc/meminfo", "utf8");
    const fields = {};
    for (const line of text.split("\n")) {
      const match = line.match(/^(\w+):\s+(\d+)\s*kB/);
      if (match) fields[match[1]] = Number(match[2]) * 1024;
    }
    if (fields.MemTotal) {
      return {
        totalBytes: fields.MemTotal,
        availableBytes: fields.MemAvailable ?? null,
      };
    }
  } catch {
    // 落到 os 兜底
  }
  return {
    totalBytes: os.totalmem(),
    availableBytes: os.freemem(),
  };
}

/* ---------------- 进程 ---------------- */
function readProcesses() {
  // 返回 { totalRssBytes, topProcesses }；ps 不可用或解析失败时返回 null 字段。
  return new Promise((resolve) => {
    execFile(
      "ps",
      ["-eo", "rss=,comm=", "--sort=-rss"],
      { timeout: 3000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error || !stdout) {
          resolve({ totalRssBytes: null, topProcesses: [] });
          return;
        }
        let totalRssBytes = 0;
        const processes = [];
        for (const line of stdout.split("\n")) {
          const match = line.trim().match(/^(\d+)\s+(.+)$/);
          if (!match) continue;
          const rssBytes = Number(match[1]) * 1024; // ps rss 单位为 KiB
          totalRssBytes += rssBytes;
          if (processes.length < 3) {
            // 只保留进程名（comm 本身不含参数），不暴露命令行。
            processes.push({ name: match[2].trim(), rssBytes });
          }
        }
        resolve({
          totalRssBytes: processes.length ? totalRssBytes : null,
          topProcesses: processes,
        });
      }
    );
  });
}

/* ---------------- 磁盘 ---------------- */
function readDisk() {
  try {
    if (typeof fs.statfsSync === "function") {
      const stats = fs.statfsSync("/");
      const totalBytes = stats.blocks * stats.bsize;
      const freeBytes = stats.bavail * stats.bsize;
      if (totalBytes > 0) {
        return {
          totalBytes,
          freeBytes,
          usedPercent: Math.round(((totalBytes - freeBytes) / totalBytes) * 1000) / 10,
        };
      }
    }
  } catch {
    // 忽略，走空值
  }
  return { totalBytes: null, freeBytes: null, usedPercent: null };
}

/* ---------------- 网络 ---------------- */
function readNetworkCounters() {
  let text;
  try {
    text = fs.readFileSync("/proc/net/dev", "utf8");
  } catch {
    return null;
  }
  let rxBytes = 0;
  let txBytes = 0;
  let found = false;
  for (const line of text.split("\n")) {
    const match = line.match(/^\s*([^:]+):\s*(.+)$/);
    if (!match) continue;
    const iface = match[1].trim();
    if (iface === "lo") continue;
    const fields = match[2].trim().split(/\s+/).map(Number);
    if (fields.length < 16 || fields.some((n) => !Number.isFinite(n))) continue;
    rxBytes += fields[0];
    txBytes += fields[8];
    found = true;
  }
  return found ? { rxBytes, txBytes, at: Date.now() } : null;
}

let prevNetwork = null;

function sampleNetwork() {
  const current = readNetworkCounters();
  if (!current) {
    prevNetwork = null;
    return { rxBytesPerSecond: null, txBytesPerSecond: null };
  }
  const prev = prevNetwork;
  prevNetwork = current;
  if (!prev) return { rxBytesPerSecond: null, txBytesPerSecond: null };
  const seconds = (current.at - prev.at) / 1000;
  if (seconds <= 0) return { rxBytesPerSecond: null, txBytesPerSecond: null };
  const rate = (now, before) => {
    const delta = now - before;
    return delta >= 0 ? Math.round(delta / seconds) : null;
  };
  return {
    rxBytesPerSecond: rate(current.rxBytes, prev.rxBytes),
    txBytesPerSecond: rate(current.txBytes, prev.txBytes),
  };
}

/* ---------------- 温度 ---------------- */
function readTemperature() {
  // 仅在存在可读的热区传感器且数值合理时返回摄氏度，否则返回 null。
  const base = "/sys/class/thermal";
  let entries;
  try {
    entries = fs.readdirSync(base).filter((name) => name.startsWith("thermal_zone"));
  } catch {
    return null;
  }
  for (const entry of entries) {
    try {
      const raw = fs.readFileSync(path.join(base, entry, "temp"), "utf8").trim();
      const milliCelsius = Number(raw);
      if (!Number.isFinite(milliCelsius)) continue;
      const celsius = milliCelsius > 1000 ? milliCelsius / 1000 : milliCelsius;
      if (celsius >= 0 && celsius <= 130) {
        return Math.round(celsius * 10) / 10;
      }
    } catch {
      // 继续尝试下一个热区
    }
  }
  return null;
}

/* ---------------- HTTP ---------------- */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

async function handleHardware(res) {
  const [cpu, processes] = await Promise.all([sampleCpu(), readProcesses()]);
  const memory = readMemory();
  sendJson(res, 200, {
    ok: true,
    source: "local",
    sampledAt: new Date().toISOString(),
    cpu,
    memory: {
      totalBytes: memory.totalBytes,
      availableBytes: memory.availableBytes,
      processRssBytes: processes.totalRssBytes,
    },
    disk: readDisk(),
    network: sampleNetwork(),
    temperatureC: readTemperature(),
    uptimeSeconds: Math.round(os.uptime()),
    topProcesses: processes.topProcesses,
  });
}

function handleStatic(req, res, entry) {
  const filePath = path.join(ROOT, entry.file);
  fs.readFile(filePath, (error, content) => {
    if (error) {
      sendJson(res, 500, { ok: false, error: "静态文件读取失败" });
      return;
    }
    res.writeHead(200, {
      "Content-Type": entry.type,
      "Content-Length": content.length,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    res.end(req.method === "HEAD" ? undefined : content);
  });
}

const server = http.createServer((req, res) => {
  let pathname;
  try {
    pathname = new URL(req.url, "http://127.0.0.1").pathname;
  } catch {
    sendJson(res, 400, { ok: false, error: "请求地址无效" });
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    sendJson(res, 405, { ok: false, error: "仅支持 GET / HEAD" });
    return;
  }

  if (pathname === "/api/hardware") {
    handleHardware(res).catch(() => {
      sendJson(res, 500, { ok: false, error: "硬件采样失败" });
    });
    return;
  }

  const entry = STATIC_FILES.get(pathname);
  if (entry) {
    handleStatic(req, res, entry);
    return;
  }

  sendJson(res, 404, { ok: false, error: "未找到" });
});

server.listen(PORT, HOST, () => {
  console.log(`AI 算力中心已启动：http://${HOST}:${PORT}/（仅本机回环）`);
});
