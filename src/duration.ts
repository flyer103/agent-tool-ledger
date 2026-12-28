const UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

export function parseSince(input: string, now = Date.now()): number {
  const match = /^(\d+)(ms|s|m|h|d|w)$/i.exec(input.trim());
  if (!match) {
    throw new Error(`Invalid duration ${JSON.stringify(input)}. Use a value like 30m, 24h, 7d, or 1w.`);
  }
  const amount = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  const factor = UNIT_MS[unit];
  if (factor === undefined) {
    throw new Error(`Invalid duration ${JSON.stringify(input)}.`);
  }
  return now - amount * factor;
}
