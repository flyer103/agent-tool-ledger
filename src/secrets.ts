export interface SecretHit {
  ruleId: string;
  preview: string;
  start: number;
  end: number;
  secret: string;
}

export interface PublicFinding {
  ruleId: string;
  preview: string;
}

interface SecretRule {
  id: string;
  source: string;
  flags?: string;
  /** Capture group that holds the sensitive value. 0 means the whole match. */
  valueGroup?: number;
  prefixLen?: number;
  validate?: (match: RegExpExecArray) => boolean;
  preview?: (secret: string) => string;
}

const PLACEHOLDER = /example|placeholder|changeme|your[_-]|xxxx|redacted|todo|dummy|sample|insert[_-]?key|none|null|undefined|test[_-]?key/i;

function hasLetterAndDigit(value: string): boolean {
  return /[A-Za-z]/.test(value) && /\d/.test(value);
}

function isPlaceholder(value: string): boolean {
  if (PLACEHOLDER.test(value)) return true;
  if (/^(.)\1+$/.test(value)) return true;
  return false;
}

function looksLikeKebabPhrase(value: string): boolean {
  const parts = value.split(/[-_]/).filter((part) => part.length > 0);
  if (parts.length < 3) return false;
  return parts.every((part) => part.length <= 12 && /^[A-Za-z]+$/.test(part));
}

function looksLikeToken(value: string, minLen: number): boolean {
  return value.length >= minLen && hasLetterAndDigit(value) && !isPlaceholder(value) && !looksLikeKebabPhrase(value);
}

const RULES: SecretRule[] = [
  {
    id: "pem_private_key",
    source: "-----BEGIN (?:[A-Z][A-Z0-9]* )?PRIVATE KEY-----[\\s\\S]{32,20000}?-----END (?:[A-Z][A-Z0-9]* )?PRIVATE KEY-----",
    preview: (secret) => {
      const header = /-----BEGIN [^-]+-----/.exec(secret)?.[0] ?? "-----BEGIN PRIVATE KEY-----";
      return `${header}…`;
    },
  },
  {
    id: "anthropic_api_key",
    source: "\\bsk-ant-(?:api\\d+-)?[A-Za-z0-9_-]{20,200}",
    prefixLen: 7,
    validate: (match) => looksLikeToken(match[0] ?? "", 27),
  },
  {
    id: "openai_api_key",
    source: "\\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,200}",
    prefixLen: 3,
    validate: (match) => looksLikeToken(match[0] ?? "", 23),
  },
  {
    id: "github_token",
    source: "\\b(?:github_pat_[A-Za-z0-9_]{22,255}|gh[pos]_[A-Za-z0-9]{36})\\b",
    validate: (match) => {
      const value = match[0] ?? "";
      return !isPlaceholder(value);
    },
  },
  {
    id: "aws_access_key_id",
    source: "\\bAKIA[0-9A-Z]{16}\\b",
    prefixLen: 4,
  },
  {
    id: "slack_token",
    source: "\\bxox[baprs]-(?:[0-9A-Za-z]{8,}-){1,3}[0-9A-Za-z]{8,}\\b",
    prefixLen: 5,
  },
  {
    id: "stripe_secret_key",
    source: "\\b(?:sk|rk)_live_[0-9a-zA-Z]{16,99}\\b",
    prefixLen: 8,
  },
  {
    id: "jwt",
    source: "eyJ[A-Za-z0-9_-]{10,2000}\\.eyJ[A-Za-z0-9_-]{10,2000}\\.[A-Za-z0-9_-]{10,2000}",
    prefixLen: 3,
  },
  {
    id: "bearer_token",
    source: "\\bBearer\\s+([A-Za-z0-9\\-._~+/]{20,200}={0,2})\\b",
    valueGroup: 1,
    validate: (match) => {
      const token = match[1] ?? "";
      if (token.startsWith("eyJ") && token.includes(".")) return false;
      return looksLikeToken(token, 20);
    },
    preview: (secret) => {
      const tail = secret.slice(-4);
      return `Bearer ****${tail}`;
    },
  },
  {
    id: "assigned_secret",
    source:
      "(?:^|[^A-Za-z0-9_])(?:api[_-]?key|api[_-]?secret|secret[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token)\\b[\"']?\\s*[:=]\\s*[\"']?([A-Za-z0-9+\\/_.=-]{16,200})",
    flags: "i",
    valueGroup: 1,
    validate: (match) => {
      const value = match[1] ?? "";
      return looksLikeToken(value, 16) && !isPlaceholder(value);
    },
  },
];

function overlaps(ranges: Array<{ start: number; end: number }>, start: number, end: number): boolean {
  return ranges.some((range) => start < range.end && end > range.start);
}

function prefixLength(rule: SecretRule, secret: string): number {
  if (rule.id === "github_token") {
    if (secret.startsWith("github_pat_")) return "github_pat_".length;
    return 4;
  }
  if (rule.id === "anthropic_api_key") {
    const marker = "sk-ant-";
    return secret.startsWith(marker) ? marker.length : 3;
  }
  if (rule.id === "stripe_secret_key") {
    return secret.startsWith("rk_live_") ? "rk_live_".length : "sk_live_".length;
  }
  if (rule.id === "openai_api_key") {
    if (secret.startsWith("sk-proj-")) return "sk-proj-".length;
    if (secret.startsWith("sk-svcacct-")) return "sk-svcacct-".length;
    return 3;
  }
  return rule.prefixLen ?? 4;
}

export function maskSecret(ruleId: string, secret: string): string {
  const rule = RULES.find((item) => item.id === ruleId);
  if (rule?.preview) return rule.preview(secret);
  const prefixLen = rule ? prefixLength(rule, secret) : Math.min(4, secret.length);
  const prefix = secret.slice(0, Math.min(prefixLen, secret.length));
  if (secret.length <= prefixLen + 4) {
    return `${prefix}****`;
  }
  return `${prefix}****${secret.slice(-4)}`;
}

function valueSpan(match: RegExpExecArray, group: number): { start: number; end: number; secret: string } | undefined {
  const full = match[0];
  if (full === undefined || match.index === undefined) return undefined;
  if (group === 0) {
    return { start: match.index, end: match.index + full.length, secret: full };
  }
  const captured = match[group];
  if (captured === undefined) return undefined;
  const rel = full.lastIndexOf(captured);
  if (rel < 0) return undefined;
  const start = match.index + rel;
  return { start, end: start + captured.length, secret: captured };
}

export function detectSecrets(text: string): SecretHit[] {
  if (text.length === 0) return [];
  const occupied: Array<{ start: number; end: number }> = [];
  const hits: SecretHit[] = [];

  for (const rule of RULES) {
    const flags = `g${rule.flags ?? ""}`;
    const re = new RegExp(rule.source, flags);
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      if (match[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      const span = valueSpan(match, rule.valueGroup ?? 0);
      if (!span) continue;
      if (overlaps(occupied, span.start, span.end)) continue;
      if (rule.validate && !rule.validate(match)) continue;
      occupied.push({ start: span.start, end: span.end });
      hits.push({
        ruleId: rule.id,
        preview: maskSecret(rule.id, span.secret),
        start: span.start,
        end: span.end,
        secret: span.secret,
      });
    }
  }

  hits.sort((a, b) => a.start - b.start);
  return hits;
}

export function publicFindings(hits: SecretHit[]): PublicFinding[] {
  return hits.map((hit) => ({ ruleId: hit.ruleId, preview: hit.preview }));
}

export function redactText(text: string): { text: string; findings: PublicFinding[]; changed: boolean } {
  const hits = detectSecrets(text);
  if (hits.length === 0) {
    return { text, findings: [], changed: false };
  }
  let out = text;
  const ordered = [...hits].sort((a, b) => b.start - a.start);
  for (const hit of ordered) {
    out = `${out.slice(0, hit.start)}[REDACTED:${hit.ruleId}]${out.slice(hit.end)}`;
  }
  return { text: out, findings: publicFindings(hits), changed: out !== text };
}

export function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
    return out;
  }
  if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) collectStrings(item, out);
  }
  return out;
}

export function inspectValue(value: unknown): PublicFinding[] {
  const findings: PublicFinding[] = [];
  const seen = new Set<string>();
  for (const text of collectStrings(value)) {
    for (const hit of detectSecrets(text)) {
      const key = `${hit.ruleId}\0${hit.preview}\0${hit.secret}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({ ruleId: hit.ruleId, preview: hit.preview });
    }
  }
  return findings;
}

export function redactValue(value: unknown): { value: unknown; findings: PublicFinding[]; changed: boolean } {
  const findings: PublicFinding[] = [];
  const seen = new Set<string>();
  let changed = false;

  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      const redacted = redactText(node);
      if (redacted.changed) changed = true;
      for (const finding of redacted.findings) {
        const key = `${finding.ruleId}\0${finding.preview}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push(finding);
      }
      return redacted.text;
    }
    if (Array.isArray(node)) {
      return node.map((item) => walk(item));
    }
    if (typeof node === "object" && node !== null) {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(node)) {
        out[key] = walk(item);
      }
      return out;
    }
    return node;
  };

  return { value: walk(value), findings, changed };
}

/** True when a string still contains a detectable raw secret. */
export function containsRawSecret(text: string): boolean {
  return detectSecrets(text).length > 0;
}

export const ARG_PREVIEW_MAX_CHARS = 160;

/**
 * JSON-serialize tool input, replace every secret-scanner match with its
 * masked preview, collapse whitespace, and truncate to 160 characters.
 */
export function matchedArgPreview(toolInput: unknown): string {
  const serialized = JSON.stringify(toolInput ?? null) ?? "null";
  const hits = detectSecrets(serialized);
  let masked = serialized;
  for (const hit of [...hits].sort((a, b) => b.start - a.start)) {
    masked = `${masked.slice(0, hit.start)}${hit.preview}${masked.slice(hit.end)}`;
  }
  const collapsed = masked.replace(/\s+/g, " ").trim();
  if (collapsed.length <= ARG_PREVIEW_MAX_CHARS) return collapsed;
  return `${collapsed.slice(0, ARG_PREVIEW_MAX_CHARS - 3)}...`;
}

export function shouldRecordArgPreview(
  enabled: boolean,
  decision: string,
  findings: ReadonlyArray<unknown>,
): boolean {
  if (!enabled) return false;
  return decision !== "allow" || findings.length > 0;
}
