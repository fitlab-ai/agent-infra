import { execNoInput } from './exec-no-input.ts';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

export type ProcessStartTime = number;

export type ProcessIdentity = Readonly<{
  pid: number;
  startTime: ProcessStartTime;
}>;

export type ProcessIdentityState = 'alive' | 'dead' | 'unknown';
export type ProcessIdentityProbe = (identity: ProcessIdentity) => ProcessIdentityState;

type ProcessIdentityRuntime = Readonly<{
  probePid?: (pid: number) => void;
  execFileSync?: typeof execFileSync;
}>;

export type ProcessStartTimeQuery = { command: string; args: string[] };

export type LinuxProcessStat = { state: string; startTime: number };

export function parseLinuxProcessStat(raw: string): LinuxProcessStat | null {
  const closeParen = raw.lastIndexOf(')');
  if (closeParen < 0) return null;
  const fields = raw.slice(closeParen + 1).trim().split(/\s+/);
  const state = fields[0];
  const startTime = fields[19];
  if (typeof state !== 'string' || state.length !== 1 || !/^\d+$/.test(startTime ?? '')) {
    return null;
  }
  const numericStartTime = Number(startTime);
  if (!Number.isSafeInteger(numericStartTime)) return null;
  return { state, startTime: numericStartTime };
}

export function buildProcessStartTimeQuery(
  pid: number,
  platform: NodeJS.Platform
): ProcessStartTimeQuery | null {
  if (platform === 'darwin') {
    return { command: 'ps', args: ['-p', String(pid), '-o', 'lstart='] };
  }
  if (platform === 'win32') {
    const script =
      `$process = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; ` +
      `if ($null -ne $process) { $process.CreationDate.ToUniversalTime().ToString('o') }`;
    return {
      command: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', script]
    };
  }
  return null;
}

export function isProcessAlive(pid: number, platform: NodeJS.Platform = process.platform): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (platform === 'linux') {
    try {
      const stat = parseLinuxProcessStat(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
      return stat !== null && stat.state !== 'Z';
    } catch {
      return false;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function parseDarwinStartTime(output: string): number | null {
  const match = output.trim().match(/^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) ([A-Z][a-z]{2})\s+(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/);
  if (!match) return null;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const month = months.indexOf(match[1]!);
  if (month < 0) return null;
  const timestamp = Date.UTC(
    Number(match[6]), month, Number(match[2]), Number(match[3]), Number(match[4]), Number(match[5])
  );
  return Number.isNaN(timestamp) ? null : timestamp;
}

function parseQueriedStartTime(output: string, platform: NodeJS.Platform): number | null {
  if (output.length === 0) return null;
  if (platform === 'win32') {
    const timestamp = new Date(output).getTime();
    return Number.isNaN(timestamp) ? null : timestamp;
  }
  return platform === 'darwin' ? parseDarwinStartTime(output) : null;
}

export function getProcessStartTime(
  pid: number,
  platform: NodeJS.Platform = process.platform
): ProcessStartTime | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (platform === 'linux') {
    try {
      const stat = parseLinuxProcessStat(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
      return stat !== null && stat.state !== 'Z' ? stat.startTime : null;
    } catch {
      return null;
    }
  }
  if (!isProcessAlive(pid, platform)) return null;
  const query = buildProcessStartTimeQuery(pid, platform);
  if (query === null) return null;
  try {
    const output = execNoInput(query.command, query.args, {
      encoding: 'utf8',
      windowsHide: true,
      env: platform === 'darwin' ? { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC' } : process.env
    }).trim();
    return parseQueriedStartTime(output, platform);
  } catch {
    return null;
  }
}

function getLinuxIdentityState(identity: ProcessIdentity): ProcessIdentityState {
  try {
    const stat = parseLinuxProcessStat(fs.readFileSync(`/proc/${identity.pid}/stat`, 'utf8'));
    if (stat === null) return 'unknown';
    if (stat.state === 'Z') return 'dead';
    return stat.startTime === identity.startTime ? 'alive' : 'dead';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'dead' : 'unknown';
  }
}

function probeIdentityPid(identity: ProcessIdentity, probePid: (pid: number) => void): ProcessIdentityState | null {
  try {
    probePid(identity.pid);
    return null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return 'dead';
    return code === 'EPERM' ? null : 'unknown';
  }
}

export function getProcessIdentityState(
  identity: ProcessIdentity,
  platform: NodeJS.Platform = process.platform,
  runtime: ProcessIdentityRuntime = {}
): ProcessIdentityState {
  if (!Number.isInteger(identity.pid) || identity.pid <= 0 || !Number.isSafeInteger(identity.startTime)) {
    return 'dead';
  }
  if (platform === 'linux') return getLinuxIdentityState(identity);
  const probePid = runtime.probePid ?? ((pid: number) => process.kill(pid, 0));
  const probeState = probeIdentityPid(identity, probePid);
  if (probeState !== null) return probeState;
  const query = buildProcessStartTimeQuery(identity.pid, platform);
  if (query === null) return 'unknown';
  try {
    const output = (runtime.execFileSync ?? execNoInput)(query.command, query.args, {
      encoding: 'utf8',
      windowsHide: true,
      env: platform === 'darwin' ? { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC' } : process.env
    }).trim();
    const startTime = parseQueriedStartTime(output, platform);
    if (startTime === null) return recheckProcessExit(identity.pid, platform, probePid);
    return startTime === identity.startTime ? 'alive' : 'dead';
  } catch {
    return recheckProcessExit(identity.pid, platform, probePid);
  }
}

function recheckProcessExit(
  pid: number,
  platform: NodeJS.Platform,
  probePid: (pid: number) => void
): ProcessIdentityState {
  if (platform !== 'darwin' && platform !== 'win32') return 'unknown';
  try {
    probePid(pid);
    return 'unknown';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'dead' : 'unknown';
  }
}

export function removePidFileIfMatches(pidFile: string, expectedSnapshot: string | null): boolean {
  if (expectedSnapshot === null) return false;
  try {
    if (fs.readFileSync(pidFile, 'utf8') !== expectedSnapshot) return false;
    fs.unlinkSync(pidFile);
    return true;
  } catch {
    return false;
  }
}
