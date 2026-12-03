export type FrameReadyType = 'relic:sandbox-ready' | 'relic:docx-print-ready';

export interface FramePing {
  readonly type: 'relic:frame-ping';
  readonly nonce: number;
}

export interface FramePong {
  readonly type: 'relic:frame-pong';
  readonly nonce: number;
}

export function isFrameReadyType(value: unknown): value is FrameReadyType {
  return value === 'relic:sandbox-ready' || value === 'relic:docx-print-ready';
}

function isNonceMessage(value: unknown, type: string): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== 2 || !keys.includes('type') || !keys.includes('nonce'))
    return false;
  const data = value as Record<string, unknown>;
  return (
    data['type'] === type &&
    typeof data['nonce'] === 'number' &&
    Number.isSafeInteger(data['nonce']) &&
    data['nonce'] >= 1
  );
}

export function isFramePing(value: unknown): value is FramePing {
  return isNonceMessage(value, 'relic:frame-ping');
}

export function isFramePong(value: unknown): value is FramePong {
  return isNonceMessage(value, 'relic:frame-pong');
}
