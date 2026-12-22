import path from 'node:path';
import type { SandboxTaskView } from './task-view.ts';

export const CODEX_TASK_PROJECTION_MOUNT = '/run/agent-infra/codex-task';

export function codexTaskProjectionDir(controlRoot: string, taskId: string, generation: string): string {
  if (!/^TASK-\d{8}-\d{6}$/u.test(taskId) || !/^[a-f0-9]{32}$/u.test(generation)) {
    throw new Error('SANDBOX_CODEX_PROJECTION_ID_INVALID');
  }
  return path.join(path.dirname(controlRoot), '.codex-task-projections', taskId, generation);
}

export function codexTaskProjection(input: Readonly<{
  taskId: string; generation: string; containerId: string; view: SandboxTaskView;
  healthy: boolean; verified: boolean; now: number;
}>) {
  if (!input.verified || !input.healthy || !/^TASK-\d{8}-\d{6}$/u.test(input.taskId)
    || !input.generation || !input.containerId || !Number.isSafeInteger(input.now)
    || input.view.state !== 'current' || input.view.observedSource !== 'active'
    || input.view.taskId !== input.taskId) return null;
  return {
    version: 1, taskId: input.taskId, generation: input.generation, containerId: input.containerId,
    updatedAt: input.now,
    directories: [`/task-workspace/active/${input.taskId}`, `/task-workspace/completed/${input.taskId}`]
  };
}
