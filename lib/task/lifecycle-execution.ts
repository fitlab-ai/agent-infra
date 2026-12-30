import { parseTypedTaskFrontmatter } from './frontmatter.ts';

const labels = {
  'Analyze Task': 'analyze', 'Review Analysis': 'review-analysis', 'Plan Task': 'plan',
  'Review Plan': 'review-plan', 'Code Task': 'code', 'Review Code': 'review-code',
  'Run Manual Validation': 'validation-run'
} as const;
export type ExecutionFamily = typeof labels[keyof typeof labels] | 'manual-validation' | 'other';
export type LifecycleExecution = {
  family: ExecutionFamily; agent: string; startedAt: string; round?: number;
  fixFor?: string; implementationInput?: string; transactionId?: string;
};

export function lifecycleExecutions(content: string): LifecycleExecution[] {
  const value = parseTypedTaskFrontmatter(content).lifecycle_execution;
  if (value !== undefined) {
    if (typeof value !== 'string') throw new Error('invalid lifecycle execution state');
    const state: unknown = JSON.parse(value);
    if (!state || typeof state !== 'object' || !('version' in state) || state.version !== 1 || !('open' in state) || !Array.isArray(state.open)) throw new Error('invalid lifecycle execution state');
    return state.open.map((item: unknown) => {
      if (!item || typeof item !== 'object' || !('family' in item) || typeof item.family !== 'string' || ![...Object.values(labels), 'manual-validation', 'other'].includes(item.family) || !('agent' in item) || typeof item.agent !== 'string' || !('startedAt' in item) || typeof item.startedAt !== 'string') throw new Error('invalid lifecycle execution identity');
      return item as LifecycleExecution;
    });
  }
  return [];
}

export type PrReviewExecution = { open: { artifact: string; head: string; agent: string; startedAt: string } | null; terminals: Array<{ artifact: string; head: string; agent: string; note: string }> };
export function prReviewExecution(content: string): PrReviewExecution {
  const value = parseTypedTaskFrontmatter(content).lifecycle_execution;
  if (value === undefined) return { open: null, terminals: [] };
  if (typeof value !== 'string') throw new Error('invalid lifecycle execution state');
  const state = JSON.parse(value) as { version: unknown; open: unknown; prReview?: unknown };
  if (state.version !== 1 || !Array.isArray(state.open)) throw new Error('invalid lifecycle execution state');
  const pr = (state.prReview ?? { open: null, terminals: [] }) as { open: unknown; terminals: unknown };
  const valid = (item: unknown): item is { artifact: string; head: string; agent: string } => {
    const candidate = item as { artifact?: unknown; head?: unknown; agent?: unknown } | null | undefined;
    return Boolean(candidate && typeof candidate.artifact === 'string' && typeof candidate.head === 'string' && typeof candidate.agent === 'string');
  };
  if (!Array.isArray(pr.terminals) || (pr.open !== null && (!valid(pr.open) || typeof (pr.open as { startedAt?: unknown }).startedAt !== 'string')) || !pr.terminals.every((item: unknown) => valid(item) && typeof (item as { note?: unknown }).note === 'string')) throw new Error('invalid PR review execution state');
  return pr as PrReviewExecution;
}
export type CodeReviewTerminal = { artifact: string; head: string; artifactSha256: string; agent: string; requestId: string; initiator: string; reasonCode: string };
export function codeReviewTerminals(content: string): CodeReviewTerminal[] {
  const value = parseTypedTaskFrontmatter(content).lifecycle_execution;
  if (value === undefined) return [];
  if (typeof value !== 'string') throw new Error('invalid lifecycle execution state');
  const state = JSON.parse(value) as { codeReviewTerminals?: unknown };
  const terminals = state.codeReviewTerminals ?? [];
  if (!Array.isArray(terminals) || !terminals.every((item: unknown) => {
    if (!item || typeof item !== 'object') return false;
    const row = item as Record<string, unknown>;
    return ['artifact', 'head', 'artifactSha256', 'agent', 'requestId', 'initiator', 'reasonCode'].every((key) => typeof row[key] === 'string' && row[key] !== '');
  })) throw new Error('invalid code review terminal state');
  return terminals as CodeReviewTerminal[];
}
export function serializeLifecycleExecution(open: readonly LifecycleExecution[], content?: string, prReview?: PrReviewExecution, codeTerminals?: readonly CodeReviewTerminal[]): string {
  const pr = prReview ?? (content ? prReviewExecution(content) : { open: null, terminals: [] });
  const terminals = codeTerminals ?? (content ? codeReviewTerminals(content) : []);
  return JSON.stringify({ version: 1, open, prReview: pr, ...(terminals.length ? { codeReviewTerminals: terminals } : {}) });
}
