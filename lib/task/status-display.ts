export type DisplayTone = 'info' | 'success' | 'warning' | 'danger' | 'running';

export type DisplayMessage = {
  kind: 'status-card';
  title: string;
  tone: DisplayTone;
  fields?: [string, string][];
  body?: string;
};

export function statusCard(
  title: string,
  tone: DisplayTone,
  fields?: [string, string][],
  body?: string
): DisplayMessage {
  return { kind: 'status-card', title, tone, fields, body };
}
