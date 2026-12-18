export type ProcessTreeStopCommand =
  | { kind: 'group-signal'; pid: number; signal: NodeJS.Signals }
  | { kind: 'exec'; command: string; args: string[] };

export function buildProcessTreeStopCommand(pid: number, platform: NodeJS.Platform): ProcessTreeStopCommand {
  if (platform === 'win32') {
    return { kind: 'exec', command: 'taskkill', args: ['/PID', String(pid), '/T', '/F'] };
  }
  return { kind: 'group-signal', pid: -pid, signal: 'SIGTERM' };
}
