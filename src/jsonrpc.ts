export type JsonRpcId = string | number;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isJsonRpcId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || typeof value === "number";
}

/** Distinguish string and numeric ids so "1" and 1 never collide. */
export function idKey(id: JsonRpcId): string {
  return typeof id === "number" ? `n:${id}` : `s:${id}`;
}

export function isJsonRpcResponse(msg: Record<string, unknown>): boolean {
  return isJsonRpcId(msg.id) && !("method" in msg) && ("result" in msg || "error" in msg);
}

export function parseFrame(line: string): unknown | undefined {
  const trimmed = line.trim();
  if (trimmed.length === 0) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}
