export type Decision = "allow" | "deny" | "warn" | "ask";

export type SecretDirection = "arg" | "result";

export interface SecretFinding {
  ruleId: string;
  direction: SecretDirection;
  preview: string;
  redacted?: boolean;
}

export interface CatalogTool {
  name: string;
  bytes: number;
  chars: number;
  estTokens: number;
}

export interface DuplicateGroup {
  kind: "name" | "description";
  value: string;
  tools: string[];
}

export interface SessionStartRecord {
  v: 1;
  type: "session_start";
  ts: string;
  sessionId: string;
  server: string;
  command: string;
  redactSecrets: boolean;
  policy?: string;
  source?: string;
  /** Client that produced the hook event (`claude-code`, `codex`, `dsh`, …). */
  host?: string;
}

export interface ToolsCatalogRecord {
  v: 1;
  type: "tools_catalog";
  ts: string;
  sessionId: string;
  server: string;
  tools: CatalogTool[];
  duplicates: DuplicateGroup[];
  totalEstTokens: number;
  totalBytes: number;
  source?: string;
  host?: string;
}

export interface ToolCallRecord {
  v: 1;
  type: "tool_call";
  ts: string;
  sessionId: string;
  server: string;
  tool: string;
  decision: Decision;
  matchedRule?: string;
  durationMs: number;
  argBytes: number;
  resultBytes: number;
  isError: boolean;
  secretFindings: SecretFinding[];
  source?: string;
  host?: string;
  /** Host tool-call id (`tool_use_id`) when the hook payload includes one. */
  toolUseId?: string;
  /**
   * Masked, truncated JSON of the tool input. Present when policy
   * `recordMatchedArgs` is true and the call was not a plain allow.
   * Outward actions store a redacted command preview so `report` can list them.
   */
  argPreview?: string;
  /** Outward action kind from `classifyOutward`, stored so report does not need raw args. */
  outwardKind?: "git-push" | "git-tag" | "gh-release-create" | "npm-publish" | "docker-push" | "gh-pr-merge";
  outwardForce?: boolean;
  /** `yes` when the push names `main` or `master`; `unknown` when the refspec is missing or `HEAD`. */
  outwardDefaultBranch?: "yes" | "no" | "unknown";
  outwardDefaultBranchName?: string;
  /** Set at report time when a PreToolUse `ask` was later completed with `allow`. */
  askApproved?: boolean;
}

export interface SessionEndRecord {
  v: 1;
  type: "session_end";
  ts: string;
  sessionId: string;
  server: string;
  exitCode: number | null;
  signal?: string;
  source?: string;
  host?: string;
}

/** Written when a hook could not load or validate the policy. Message only; no secrets. */
export interface PolicyErrorRecord {
  v: 1;
  type: "policy_error";
  ts: string;
  sessionId: string;
  server: string;
  message: string;
  source?: string;
  host?: string;
}

export type LedgerRecord =
  | SessionStartRecord
  | ToolsCatalogRecord
  | ToolCallRecord
  | SessionEndRecord
  | PolicyErrorRecord;

export interface LedgerWriter {
  append(record: LedgerRecord): Promise<void>;
}
