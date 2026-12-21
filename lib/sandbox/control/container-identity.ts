import type { SandboxControlManifest } from './protocol.ts';
import { runProbe } from '../shell.ts';
import { discoverExactContainer } from '../engines/docker-exact-discovery.ts';

export type ContainerObservation =
  | Readonly<{ state: 'found'; id: string; running: boolean; labels: Readonly<Record<string, string>> }>
  | Readonly<{ state: 'absent'; id: string }>
  | Readonly<{ state: 'unknown'; reason: string }>;

export type ContainerInspection = Readonly<{
  id?: unknown;
  running?: unknown;
  labels?: unknown;
}>;

export function classifySandboxContainerInspection(
  expected: SandboxControlManifest['containerIdentity'],
  inspection: ContainerInspection | { notFound: true } | { error: unknown }
): ContainerObservation {
  if ('notFound' in inspection) return { state: 'absent', id: expected.id };
  if ('error' in inspection) {
    return { state: 'unknown', reason: `container inspection failed: ${inspection.error instanceof Error ? inspection.error.message : String(inspection.error)}` };
  }
  const response = inspection as ContainerInspection;
  if (typeof response.id !== 'string' || response.id !== expected.id
    || typeof response.running !== 'boolean' || !response.labels
    || typeof response.labels !== 'object' || Array.isArray(response.labels)) {
    return { state: 'unknown', reason: 'container inspection response is incomplete' };
  }
  const labels = response.labels as Record<string, unknown>;
  for (const [key, value] of Object.entries(expected.labels)) {
    if (labels[key] !== value) return { state: 'unknown', reason: 'container labels do not match the manifest' };
  }
  return {
    state: 'found',
    id: response.id,
    running: response.running,
    labels: Object.fromEntries(
      Object.entries(labels).flatMap(([key, value]) => typeof value === 'string' ? [[key, value]] : [])
    )
  };
}

export function inspectSandboxControlContainer(
  manifest: SandboxControlManifest,
  options: { probe?: typeof runProbe; timeoutMs?: number } = {}
): Promise<ContainerObservation> {
  try {
    const discovered = discoverExactContainer(manifest.engine, manifest.containerIdentity.id, {
      probe: options.probe,
      timeoutMs: options.timeoutMs
    });
    if (discovered.state === 'absent') return Promise.resolve({ state: 'absent', id: discovered.id });
    if (discovered.state === 'conflict') {
      return Promise.resolve({ state: 'unknown', reason: `SANDBOX_CONTROL_CONTAINER_CONFLICT: ${discovered.reason}` });
    }
    if (discovered.state === 'unknown') return Promise.resolve(discovered);
    return Promise.resolve(classifySandboxContainerInspection(manifest.containerIdentity, discovered));
  } catch (error) {
    try {
      return Promise.resolve(classifySandboxContainerInspection(manifest.containerIdentity, { error }));
    } catch (cause) {
      return Promise.reject(cause);
    }
  }
}
