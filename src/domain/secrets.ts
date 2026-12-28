export type SecretType =
  | 'aws_access_key_id'
  | 'aws_secret_access_key'
  | 'github_token'
  | 'openai_api_key'
  | 'anthropic_api_key'
  | 'xai_api_key'
  | 'private_key'
  | 'bearer_token'
  | 'jwt'
  | 'generic_secret';

export interface SecretFinding {
  type: SecretType;
  count: number;
}

interface Pattern {
  type: SecretType;
  source: string;
}

interface Span {
  type: SecretType;
  start: number;
  end: number;
}

/**
 * Specific patterns first. Later patterns cannot claim a span that an earlier
 * pattern already matched, so `sk-ant-...` stays anthropic rather than openai.
 */
const PATTERNS: Pattern[] = [
  {
    type: 'private_key',
    source:
      '-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----[\\s\\S]*?-----END (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----',
  },
  {
    type: 'private_key',
    source: '-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----',
  },
  {
    type: 'anthropic_api_key',
    source: '\\bsk-ant-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])',
  },
  {
    type: 'openai_api_key',
    source: '\\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])',
  },
  {
    type: 'xai_api_key',
    source: '\\bxai-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])',
  },
  {
    type: 'github_token',
    source: '\\bgithub_pat_[A-Za-z0-9_]{22,}(?![A-Za-z0-9_])',
  },
  {
    type: 'github_token',
    source: '\\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}(?![A-Za-z0-9])',
  },
  {
    type: 'aws_access_key_id',
    source: '\\b(?:AKIA|ASIA)[0-9A-Z]{16}\\b',
  },
  {
    type: 'jwt',
    source: '\\beyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])',
  },
  {
    type: 'bearer_token',
    source: '\\bBearer\\s+[A-Za-z0-9\\-._~+/]{16,}={0,2}(?![A-Za-z0-9\\-._~+/=])',
  },
  {
    type: 'aws_secret_access_key',
    source:
      '\\b(?:aws[_-]?secret[_-]?access[_-]?key)\\b\\s*[=:]\\s*[\'"]?([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=])',
  },
  {
    type: 'generic_secret',
    source:
      '\\b(?:api[_-]?key|secret|password|passwd|token|access[_-]?key)\\b\\s*[=:]\\s*[\'"]?([A-Za-z0-9_\\-/.+]{12,})(?![A-Za-z0-9_\\-/.+])',
  },
];

const MAX_SCAN_CHARS = 2_000_000;

export function findSecretSpans(input: string): Span[] {
  const text = input.length > MAX_SCAN_CHARS ? input.slice(0, MAX_SCAN_CHARS) : input;
  const spans: Span[] = [];
  for (const pattern of PATTERNS) {
    const regex = new RegExp(pattern.source, 'g');
    for (const match of text.matchAll(regex)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (end <= start) continue;
      if (overlaps(spans, start, end)) continue;
      spans.push({ type: pattern.type, start, end });
    }
  }
  spans.sort((a, b) => a.start - b.start);
  return spans;
}

export function scanString(
  input: string,
  redact: boolean,
): { text: string; findings: SecretFinding[]; changed: boolean } {
  const spans = findSecretSpans(input);
  if (spans.length === 0) {
    return { text: input, findings: [], changed: false };
  }
  const counts = new Map<SecretType, number>();
  for (const span of spans) {
    counts.set(span.type, (counts.get(span.type) ?? 0) + 1);
  }
  const findings = [...counts.entries()].map(([type, count]) => ({ type, count }));
  if (!redact) {
    return { text: input, findings, changed: false };
  }
  let text = input;
  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const span = spans[i];
    if (!span) continue;
    text = `${text.slice(0, span.start)}[REDACTED:${span.type}]${text.slice(span.end)}`;
  }
  return { text, findings, changed: text !== input };
}

export function scanValue(
  value: unknown,
  redact: boolean,
): { value: unknown; findings: SecretFinding[]; changed: boolean } {
  const counts = new Map<SecretType, number>();
  const walked = walk(value, redact, counts);
  const findings = [...counts.entries()]
    .map(([type, count]) => ({ type, count }))
    .sort((a, b) => a.type.localeCompare(b.type));
  return { value: walked.value, findings, changed: walked.changed };
}

export function mergeFindings(groups: SecretFinding[][]): SecretFinding[] {
  const counts = new Map<SecretType, number>();
  for (const group of groups) {
    for (const finding of group) {
      counts.set(finding.type, (counts.get(finding.type) ?? 0) + finding.count);
    }
  }
  return [...counts.entries()]
    .map(([type, count]) => ({ type, count }))
    .sort((a, b) => a.type.localeCompare(b.type));
}

/** Replace argument keys that themselves look like secrets before they are stored. */
export function safeArgumentKeys(args: unknown): string[] {
  if (!isObject(args)) return [];
  return Object.keys(args)
    .map((key) => {
      const scanned = scanString(key, true);
      return scanned.changed ? scanned.text : key;
    })
    .sort();
}

function walk(
  value: unknown,
  redact: boolean,
  counts: Map<SecretType, number>,
): { value: unknown; changed: boolean } {
  if (typeof value === 'string') {
    const scanned = scanString(value, redact);
    for (const finding of scanned.findings) {
      counts.set(finding.type, (counts.get(finding.type) ?? 0) + finding.count);
    }
    return { value: scanned.text, changed: scanned.changed };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((entry) => {
      const walked = walk(entry, redact, counts);
      if (walked.changed) changed = true;
      return walked.value;
    });
    return { value: redact ? next : value, changed };
  }
  if (isObject(value)) {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const walked = walk(entry, redact, counts);
      if (walked.changed) changed = true;
      next[key] = walked.value;
    }
    return { value: redact ? next : value, changed };
  }
  return { value, changed: false };
}

function overlaps(spans: Span[], start: number, end: number): boolean {
  return spans.some((span) => start < span.end && end > span.start);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
