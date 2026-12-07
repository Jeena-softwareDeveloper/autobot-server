import fs from 'node:fs';
import os from 'node:os';

export interface HostTelemetry {
  platform: string;
  arch: string;
  cpuCores: number;
  cpuModel: string;
  cpuUsagePercent: number;
  loadAvg1m: number;
  totalMemMb: number;
  usedMemMb: number;
  freeMemMb: number;
  memUsagePercent: number;
}

export interface ProcessTelemetry {
  uptimeSeconds: number;
  heapUsedMb: number;
  rssMb: number;
}

export interface SystemTelemetry {
  host: HostTelemetry;
  process: ProcessTelemetry;
}

interface CpuSnapshot {
  idle: number;
  total: number;
}

function captureCpuSnapshot(): CpuSnapshot {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;

  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total +=
      cpu.times.user +
      cpu.times.nice +
      cpu.times.sys +
      cpu.times.idle +
      cpu.times.irq;
  }

  return { idle, total };
}

function readCgroupV2MemoryMb(): { totalMemMb: number; usedMemMb: number } | null {
  if (os.platform() !== 'linux') {
    return null;
  }

  try {
    const rawMax = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
    if (!rawMax || rawMax === 'max') {
      return null;
    }
    const maxBytes = Number.parseInt(rawMax, 10);
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      return null;
    }
    const rawCurrent = fs.readFileSync('/sys/fs/cgroup/memory.current', 'utf8').trim();
    const currentBytes = Number.parseInt(rawCurrent, 10);
    if (!Number.isFinite(currentBytes) || currentBytes < 0) {
      return null;
    }

    const hostTotalBytes = os.totalmem();
    const effectiveMaxBytes = Math.min(maxBytes, hostTotalBytes);
    return {
      totalMemMb: Math.round(effectiveMaxBytes / (1024 * 1024)),
      usedMemMb: Math.round(currentBytes / (1024 * 1024))
    };
  } catch {
    return null;
  }
}

function sampleMemory(): {
  totalMemMb: number;
  usedMemMb: number;
  freeMemMb: number;
  memUsagePercent: number;
} {
  const cgroup = readCgroupV2MemoryMb();
  if (cgroup) {
    const freeMemMb = Math.max(0, cgroup.totalMemMb - cgroup.usedMemMb);
    const memUsagePercent =
      cgroup.totalMemMb > 0
        ? Math.min(100, Math.round((cgroup.usedMemMb / cgroup.totalMemMb) * 1000) / 10)
        : 0;
    return {
      totalMemMb: cgroup.totalMemMb,
      usedMemMb: cgroup.usedMemMb,
      freeMemMb,
      memUsagePercent
    };
  }

  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  const totalMemMb = Math.round(totalBytes / (1024 * 1024));
  const freeMemMb = Math.round(freeBytes / (1024 * 1024));
  const usedMemMb = Math.round(usedBytes / (1024 * 1024));
  const memUsagePercent =
    totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 1000) / 10) : 0;

  return {
    totalMemMb,
    usedMemMb,
    freeMemMb,
    memUsagePercent
  };
}

let previousCpuSnapshot = captureCpuSnapshot();
let latestCpuUsagePercent = 0;
let latestMemory = sampleMemory();

const samplerTimer = setInterval(() => {
  const current = captureCpuSnapshot();
  const idleDelta = current.idle - previousCpuSnapshot.idle;
  const totalDelta = current.total - previousCpuSnapshot.total;

  if (totalDelta > 0) {
    const busyRatio = Math.max(0, Math.min(1, 1 - idleDelta / totalDelta));
    latestCpuUsagePercent = Math.round(busyRatio * 1000) / 10;
  }

  previousCpuSnapshot = current;
  latestMemory = sampleMemory();
}, 2000);

samplerTimer.unref();

export function getSystemTelemetry(): SystemTelemetry {
  const cpus = os.cpus();
  const memory = process.memoryUsage();
  const loadAvg = os.loadavg();

  return {
    host: {
      platform: os.platform(),
      arch: os.arch(),
      cpuCores: cpus.length || 1,
      cpuModel: cpus[0]?.model?.trim() || 'Unknown CPU',
      cpuUsagePercent: latestCpuUsagePercent,
      loadAvg1m: Math.round((loadAvg[0] ?? 0) * 100) / 100,
      totalMemMb: latestMemory.totalMemMb,
      usedMemMb: latestMemory.usedMemMb,
      freeMemMb: latestMemory.freeMemMb,
      memUsagePercent: latestMemory.memUsagePercent
    },
    process: {
      uptimeSeconds: Math.floor(process.uptime()),
      heapUsedMb: Math.round((memory.heapUsed / (1024 * 1024)) * 100) / 100,
      rssMb: Math.round((memory.rss / (1024 * 1024)) * 100) / 100
    }
  };
}
