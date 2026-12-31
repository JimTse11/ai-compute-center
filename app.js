"use strict";

/* AI 算力中心（脱敏开源示例）
 * 席位、日志、告警均为通用示例数据。
 * 硬件区优先读取同源 /api/hardware；读取失败时切换为明确标注的演示数据，
 * 并持续小幅模拟波动，绝不把演示数据冒充真实采样。
 */

const $ = (id) => document.getElementById(id);

/* ---------------- 示例席位（通用角色） ---------------- */
const SEATS = [
  { id: "chair", name: "主席", duty: "主持裁决与任务分派", status: "online", task: "示例：汇总各席结论", load: 32, queue: 1 },
  { id: "research", name: "研究", duty: "资料检索与事实核查", status: "busy", task: "示例：核对公开资料来源", load: 68, queue: 3 },
  { id: "coding", name: "编码", duty: "实现与修复代码", status: "busy", task: "示例：补齐接口边界用例", load: 74, queue: 2 },
  { id: "review", name: "评审", duty: "交叉评审与风险挑错", status: "online", task: "示例：复核方案清单", load: 41, queue: 0 },
  { id: "vision", name: "视觉", duty: "界面与图像理解", status: "standby", task: "示例：等待视觉任务", load: 8, queue: 0 },
  { id: "data", name: "数据", duty: "统计整理与报表", status: "unknown", task: "示例：状态未上报", load: null, queue: null },
  { id: "ops", name: "运维", duty: "巡检与额度调度", status: "offline", task: "示例：席位未接入", load: 0, queue: 0 },
];

const STATUS_LABEL = {
  online: "在线",
  busy: "忙碌",
  standby: "待命",
  offline: "离线",
  unknown: "未知",
};

/* ---------------- 示例日志与告警 ---------------- */
const DEMO_LOGS = [
  { level: "ok", text: "示例：调度中枢心跳正常，席位状态已同步" },
  { level: "info", text: "示例：研究席领取新任务，开始检索公开资料" },
  { level: "info", text: "示例：编码席提交一版实现，等待评审" },
  { level: "warn", text: "示例：数据席状态超过阈值未上报，标记为未知" },
  { level: "ok", text: "示例：评审席完成交叉复核，无阻塞项" },
  { level: "info", text: "示例：运维席离线，任务已自动改派待命席位" },
];

const ALERTS = [
  { title: "示例告警：数据席状态未知", detail: "超过心跳阈值未上报，界面以空心点显示，不推测其真实状态。", clear: false },
  { title: "示例提示：其余席位正常", detail: "在线与忙碌席位均在阈值内，无需处理。", clear: true },
];

/* ---------------- 硬件状态 ---------------- */
const GiB = 1024 ** 3;

function makeDemoHardware() {
  return {
    source: "demo",
    sampledAt: new Date(),
    cpuTotal: 37,
    perCore: [42, 31, 55, 26, 38, 47, 29, 34],
    cores: 8,
    memTotal: 16 * GiB,
    memAvailable: 9.4 * GiB,
    memProcess: 4.1 * GiB,
    diskUsedPercent: 58,
    diskDetail: "根分区 58%（演示）",
    netRx: 1.8 * 1024 * 1024,
    netTx: 0.6 * 1024 * 1024,
    temperature: null,
    uptimeSeconds: 3 * 86400 + 7 * 3600 + 24 * 60,
    topProcesses: [
      { name: "示例进程 · 浏览器", rssBytes: 1.24 * GiB },
      { name: "示例进程 · 编辑器", rssBytes: 0.86 * GiB },
      { name: "示例进程 · 运行时", rssBytes: 0.52 * GiB },
    ],
  };
}

let hardware = makeDemoHardware();
let hardwareIsLive = false;
const history = []; // { cpu, memProcessPercent }
const HISTORY_MAX = 60;

/* ---------------- 格式化 ---------------- */
function fmtBytes(bytes) {
  if (bytes == null || !Number.isFinite(bytes)) return "--";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

function fmtRate(bytesPerSecond) {
  if (bytesPerSecond == null || !Number.isFinite(bytesPerSecond)) return "--";
  return `${fmtBytes(bytesPerSecond)}/s`;
}

function fmtPercent(value) {
  if (value == null || !Number.isFinite(value)) return "--%";
  return `${Math.round(value)}%`;
}

function fmtUptime(seconds) {
  if (seconds == null || !Number.isFinite(seconds)) return "--";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  return `${minutes} 分钟`;
}

function fmtClock(date) {
  return date.toLocaleTimeString("zh-CN", { hour12: false });
}

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/* ---------------- 时钟 ---------------- */
function tickClock() {
  const now = new Date();
  $("clockTime").textContent = fmtClock(now);
  $("clockDate").textContent = now.toLocaleDateString("zh-CN", {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "long",
  });
}

/* ---------------- 席位渲染 ---------------- */
function renderSeats() {
  $("seatGrid").innerHTML = SEATS.map((seat) => `
    <button class="seat" type="button" data-seat="${seat.id}" aria-label="查看${escapeHtml(seat.name)}席详情">
      <span class="seat-top">
        <i class="status-dot status-${seat.status}" aria-hidden="true"></i>
        <span class="seat-name">${escapeHtml(seat.name)}</span>
        <span class="seat-status">${STATUS_LABEL[seat.status]}</span>
      </span>
      <span class="seat-duty">${escapeHtml(seat.duty)}</span>
      <span class="seat-task">${escapeHtml(seat.task)}</span>
    </button>`).join("");

  document.querySelectorAll("[data-seat]").forEach((el) => {
    el.addEventListener("click", () => {
      const seat = SEATS.find((item) => item.id === el.dataset.seat);
      if (seat) openSeatDrawer(seat);
    });
  });
}

/* ---------------- 日志与告警 ---------------- */
let logIndex = 0;
function renderLogs() {
  const now = Date.now();
  const items = [];
  for (let i = 0; i < DEMO_LOGS.length; i += 1) {
    const entry = DEMO_LOGS[(logIndex + i) % DEMO_LOGS.length];
    const time = new Date(now - i * 47_000);
    items.push({ ...entry, time });
  }
  $("logList").innerHTML = items.map((entry) => `
    <li>
      <span class="log-time">${fmtClock(entry.time)}</span>
      <span class="log-level level-${entry.level}">${entry.level.toUpperCase()}</span>
      <span>${escapeHtml(entry.text)}</span>
    </li>`).join("");
}

function renderAlerts() {
  $("alertList").innerHTML = ALERTS.map((alert) => `
    <li class="${alert.clear ? "is-clear" : ""}">
      <strong>${escapeHtml(alert.title)}</strong>
      <span>${escapeHtml(alert.detail)}</span>
    </li>`).join("");
}

/* ---------------- 指标卡 ---------------- */
function metricDefinitions() {
  const memProcessPercent = hardware.memTotal
    ? (hardware.memProcess / hardware.memTotal) * 100
    : null;
  return [
    { id: "cpu", label: "CPU 使用率", value: fmtPercent(hardware.cpuTotal), sub: `${hardware.cores ?? "--"} 核 · 分核见左栏`, detail: "全部逻辑核的平均占用，由两次采样差分计算；首次采样或接口不可用时可能暂缺。" },
    { id: "mem-available", label: "可用内存", value: fmtBytes(hardware.memAvailable), sub: `总计 ${fmtBytes(hardware.memTotal)}`, detail: "可用内存包含可回收缓存，是判断内存压力的主要口径。" },
    { id: "mem-process", label: "进程占用", value: fmtBytes(hardware.memProcess), sub: `占总内存 ${fmtPercent(memProcessPercent)}`, detail: "全部进程常驻内存（RSS）合计；进程信息读取失败时显示暂缺，不做推测。" },
    { id: "disk", label: "磁盘使用", value: fmtPercent(hardware.diskUsedPercent), sub: hardware.diskDetail, detail: "根分区使用率。不同挂载点的容量不在本示例统计范围内。" },
    { id: "net-rx", label: "网络接收", value: fmtRate(hardware.netRx), sub: "非回环接口合计", detail: "由相邻两次采样的接收字节差分得到速率；首次采样暂缺。" },
    { id: "net-tx", label: "网络发送", value: fmtRate(hardware.netTx), sub: "非回环接口合计", detail: "由相邻两次采样的发送字节差分得到速率；首次采样暂缺。" },
    { id: "temp", label: "系统温度", value: hardware.temperature == null ? "暂无" : `${hardware.temperature.toFixed(0)}°C`, sub: hardware.temperature == null ? "未检测到温度传感器" : "主温度传感器", detail: "无传感器或读取失败时返回空值并显示“暂无”，不编造温度。" },
  ];
}

function renderMetrics() {
  $("metricGrid").innerHTML = metricDefinitions().map((metric) => `
    <button class="metric-card" type="button" data-metric="${metric.id}" aria-label="查看${escapeHtml(metric.label)}详情">
      <span class="metric-label">${escapeHtml(metric.label)}</span>
      <span class="metric-value">${escapeHtml(metric.value)}</span>
      <span class="metric-sub">${escapeHtml(metric.sub)}</span>
    </button>`).join("");

  document.querySelectorAll("[data-metric]").forEach((el) => {
    el.addEventListener("click", () => {
      const metric = metricDefinitions().find((item) => item.id === el.dataset.metric);
      if (metric) openMetricDrawer(metric);
    });
  });
}

/* ---------------- 硬件渲染 ---------------- */
function renderHardware() {
  const badge = $("sourceBadge");
  if (hardwareIsLive) {
    badge.className = "source-badge is-live";
    badge.textContent = `真实数据 · 本机接口 · 采样 ${fmtClock(hardware.sampledAt)}`;
    $("sampledAt").textContent = `采样于 ${fmtClock(hardware.sampledAt)}`;
  } else {
    badge.className = "source-badge is-demo";
    badge.textContent = "演示数据 · 本机接口不可用，数值仅为模拟";
    $("sampledAt").textContent = "演示模式 · 非真实采样";
  }

  $("cpuTotal").textContent = fmtPercent(hardware.cpuTotal);
  $("cpuCores").textContent = `${hardware.cores ?? "--"} 核`;
  $("memAvailable").textContent = fmtBytes(hardware.memAvailable);
  $("memTotal").textContent = `总计 ${fmtBytes(hardware.memTotal)}`;
  $("memProcess").textContent = fmtBytes(hardware.memProcess);
  $("temperature").textContent = hardware.temperature == null ? "暂无" : `${hardware.temperature.toFixed(0)}°C`;
  $("diskUsed").textContent = fmtPercent(hardware.diskUsedPercent);
  $("diskDetail").textContent = hardware.diskDetail || "根分区 --";
  $("uptime").textContent = fmtUptime(hardware.uptimeSeconds);
  $("netRx").textContent = fmtRate(hardware.netRx);
  $("netTx").textContent = fmtRate(hardware.netTx);

  const perCore = Array.isArray(hardware.perCore) ? hardware.perCore : [];
  $("coreBars").innerHTML = perCore.length
    ? perCore.map((value, index) => `
        <div class="core-row">
          <span>核 ${index}</span>
          <span class="core-track"><span class="core-fill" style="display:block;width:${Math.max(0, Math.min(100, value ?? 0))}%"></span></span>
          <span>${fmtPercent(value)}</span>
        </div>`).join("")
    : '<p class="hint">分核数据暂缺。</p>';

  const processPercent = hardware.memTotal && hardware.memProcess != null
    ? (hardware.memProcess / hardware.memTotal) * 100
    : null;
  const availablePercent = hardware.memTotal && hardware.memAvailable != null
    ? (hardware.memAvailable / hardware.memTotal) * 100
    : null;
  $("memProcessBar").style.width = `${Math.max(0, Math.min(100, processPercent ?? 0))}%`;
  $("memAvailableBar").style.width = `${Math.max(0, Math.min(100, availablePercent ?? 0))}%`;
  $("memProcessPct").textContent = fmtPercent(processPercent);
  $("memAvailablePct").textContent = fmtPercent(availablePercent);

  const processes = Array.isArray(hardware.topProcesses) ? hardware.topProcesses : [];
  $("topProcesses").innerHTML = processes.length
    ? processes.map((proc) => `
        <li>
          <span class="pname">${escapeHtml(proc.name)}</span>
          <span class="prss">${fmtBytes(proc.rssBytes)}</span>
        </li>`).join("")
    : '<li><span class="pname">进程信息暂缺</span><span class="prss">--</span></li>';

  renderMetrics();
  pushHistory(processPercent);
  drawTrend();
}

function pushHistory(memProcessPercent) {
  history.push({
    cpu: hardware.cpuTotal ?? null,
    mem: memProcessPercent ?? null,
  });
  while (history.length > HISTORY_MAX) history.shift();
}

/* ---------------- 趋势图 ---------------- */
function drawTrend() {
  const canvas = $("trendCanvas");
  const parentWidth = canvas.parentElement ? canvas.parentElement.clientWidth : 600;
  const cssWidth = Math.max(260, parentWidth - 2);
  const cssHeight = 180;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(cssWidth * ratio);
  canvas.height = Math.round(cssHeight * ratio);
  canvas.style.height = `${cssHeight}px`;

  const ctx = canvas.getContext("2d");
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, cssWidth, cssHeight);

  const pad = { left: 34, right: 10, top: 12, bottom: 22 };
  const plotW = cssWidth - pad.left - pad.right;
  const plotH = cssHeight - pad.top - pad.bottom;

  ctx.strokeStyle = "rgba(148, 163, 184, 0.18)";
  ctx.fillStyle = "rgba(148, 163, 184, 0.85)";
  ctx.font = "11px system-ui, sans-serif";
  ctx.lineWidth = 1;
  [0, 25, 50, 75, 100].forEach((value) => {
    const y = pad.top + plotH - (value / 100) * plotH;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(pad.left + plotW, y);
    ctx.stroke();
    ctx.fillText(String(value), 8, y + 4);
  });
  ctx.fillText("近 60 个采样点", pad.left, cssHeight - 6);

  const drawSeries = (key, color) => {
    const points = history
      .map((item, index) => ({ index, value: item[key] }))
      .filter((item) => item.value != null && Number.isFinite(item.value));
    if (points.length < 2) return;
    ctx.beginPath();
    points.forEach((point, order) => {
      const x = pad.left + (point.index / Math.max(1, HISTORY_MAX - 1)) * plotW;
      const y = pad.top + plotH - (Math.max(0, Math.min(100, point.value)) / 100) * plotH;
      if (order === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.lineJoin = "round";
    ctx.stroke();
  };

  drawSeries("cpu", "#2dd4bf");
  drawSeries("mem", "#fbbf24");
}

/* ---------------- 数据获取与演示模拟 ---------------- */
function normalizeHardware(payload) {
  const cpu = payload.cpu || {};
  const memory = payload.memory || {};
  const disk = payload.disk || {};
  const network = payload.network || {};
  return {
    source: "live",
    sampledAt: payload.sampledAt ? new Date(payload.sampledAt) : new Date(),
    cpuTotal: cpu.totalPercent ?? null,
    perCore: Array.isArray(cpu.perCorePercent) ? cpu.perCorePercent : [],
    cores: cpu.cores ?? null,
    memTotal: memory.totalBytes ?? null,
    memAvailable: memory.availableBytes ?? null,
    memProcess: memory.processRssBytes ?? null,
    diskUsedPercent: disk.usedPercent ?? null,
    diskDetail: disk.totalBytes
      ? `根分区 ${fmtBytes(disk.freeBytes)} 可用 / ${fmtBytes(disk.totalBytes)}`
      : "根分区 --",
    netRx: network.rxBytesPerSecond ?? null,
    netTx: network.txBytesPerSecond ?? null,
    temperature: payload.temperatureC ?? null,
    uptimeSeconds: payload.uptimeSeconds ?? null,
    topProcesses: Array.isArray(payload.topProcesses) ? payload.topProcesses : [],
  };
}

async function pollHardware() {
  try {
    const response = await fetch("/api/hardware", { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    if (!payload || payload.ok !== true) throw new Error("接口返回异常");
    hardware = normalizeHardware(payload);
    hardwareIsLive = true;
  } catch {
    if (hardwareIsLive) {
      hardware = makeDemoHardware();
      hardwareIsLive = false;
    }
    simulateDemoTick();
  }
  renderHardware();
}

function jitter(value, amount, min, max) {
  const next = value + (Math.random() * 2 - 1) * amount;
  return Math.max(min, Math.min(max, next));
}

function simulateDemoTick() {
  hardware.sampledAt = new Date();
  hardware.cpuTotal = jitter(hardware.cpuTotal, 6, 8, 88);
  hardware.perCore = hardware.perCore.map((value) => jitter(value, 9, 3, 97));
  hardware.memAvailable = jitter(hardware.memAvailable, 0.08 * GiB, 4 * GiB, 13 * GiB);
  hardware.memProcess = jitter(hardware.memProcess, 0.06 * GiB, 2.4 * GiB, 7 * GiB);
  hardware.netRx = jitter(hardware.netRx, 0.35 * 1024 * 1024, 0.1 * 1024 * 1024, 6 * 1024 * 1024);
  hardware.netTx = jitter(hardware.netTx, 0.15 * 1024 * 1024, 0.05 * 1024 * 1024, 3 * 1024 * 1024);
  hardware.uptimeSeconds += 2;
  hardware.topProcesses = hardware.topProcesses.map((proc) => ({
    ...proc,
    rssBytes: jitter(proc.rssBytes, 0.02 * GiB, 0.1 * GiB, 2 * GiB),
  }));
}

/* ---------------- 抽屉 ---------------- */
let lastFocused = null;

function openDrawer(kicker, title, rows, note) {
  lastFocused = document.activeElement;
  $("drawerKicker").textContent = kicker;
  $("drawerTitle").textContent = title;
  $("drawerBody").innerHTML = `
    <dl style="display:grid;gap:12px;margin:0">
      ${rows.map(([label, value]) => `
        <div class="drawer-row"><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join("")}
    </dl>
    ${note ? `<p class="drawer-note">${escapeHtml(note)}</p>` : ""}`;
  document.body.classList.add("drawer-open");
  $("drawer").setAttribute("aria-hidden", "false");
  // 桌面端核心区已让位，不需要遮罩；窄屏底部抽屉同样让位，仅保留轻遮罩提示层级。
  $("drawerScrim").hidden = window.innerWidth > 820;
  $("drawerClose").focus();
  // 让位后画布宽度变化，重绘趋势图。
  requestAnimationFrame(drawTrend);
}

function closeDrawer() {
  document.body.classList.remove("drawer-open");
  $("drawer").setAttribute("aria-hidden", "true");
  $("drawerScrim").hidden = true;
  if (lastFocused && typeof lastFocused.focus === "function") lastFocused.focus();
  requestAnimationFrame(drawTrend);
}

function openSeatDrawer(seat) {
  openDrawer(
    "席位详情 · 示例",
    `${seat.name}席`,
    [
      ["状态", STATUS_LABEL[seat.status]],
      ["职责", seat.duty],
      ["当前任务", seat.task],
      ["示例负载", seat.load == null ? "未上报" : `${seat.load}%`],
      ["示例队列", seat.queue == null ? "未上报" : `${seat.queue} 项`],
    ],
    "席位与任务均为脱敏示例。接入真实调度系统时，应由后端写入状态并标注来源与更新时间；过期或未上报应显示为未知，不要推测。"
  );
}

function openMetricDrawer(metric) {
  openDrawer(
    hardwareIsLive ? "指标详情 · 真实采样" : "指标详情 · 演示数据",
    metric.label,
    [
      ["当前值", metric.value],
      ["补充", metric.sub],
      ["数据来源", hardwareIsLive ? `本机接口，采样于 ${fmtClock(hardware.sampledAt)}` : "演示模拟，非真实采样"],
    ],
    metric.detail
  );
}

$("drawerClose").addEventListener("click", closeDrawer);
$("drawerScrim").addEventListener("click", closeDrawer);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && document.body.classList.contains("drawer-open")) closeDrawer();
});

let resizeTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(drawTrend, 120);
});

/* ---------------- 启动 ---------------- */
tickClock();
setInterval(tickClock, 1000);
renderSeats();
renderLogs();
renderAlerts();
renderHardware();
pollHardware();
setInterval(pollHardware, 5000);
// 演示模式下每 2 秒小幅波动；真实模式由 5 秒轮询驱动。
setInterval(() => {
  if (!hardwareIsLive) {
    simulateDemoTick();
    renderHardware();
  }
}, 2000);
setInterval(() => {
  logIndex = (logIndex + 1) % DEMO_LOGS.length;
  renderLogs();
}, 9000);
