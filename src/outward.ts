import { collectStrings, matchedArgPreview } from "./secrets.js";
import type { ToolCallRecord } from "./types.js";

/**
 * Hard-to-reverse actions that leave the machine: publish, push, merge, release.
 * Detection is deterministic. Report and policy both call `classifyOutward`.
 */
export type OutwardKind =
  | "git-push"
  | "git-tag"
  | "gh-release-create"
  | "npm-publish"
  | "docker-push"
  | "gh-pr-merge";

export interface OutwardMatch {
  kind: OutwardKind;
  force: boolean;
  defaultBranch: boolean;
  /** Unquoted simple command that matched, after wrapper stripping. */
  command: string;
}

const SHELL_TOOLS = new Set([
  "shell",
  "Bash",
  "bash",
  "exec_command",
  "local_shell",
  "shell_command",
  "Shell",
  "run_terminal_cmd",
  "PowerShell",
  "Monitor",
]);

const WRAPPERS = new Set([
  "sudo",
  "doas",
  "env",
  "command",
  "builtin",
  "exec",
  "nice",
  "nohup",
  "time",
  "stdbuf",
  "ionice",
  "chrt",
  "unbuffer",
  "noglob",
  "npx",
  "bunx",
]);

const SHELL_BINS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

const GIT_GLOBAL_WITH_ARG = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--attr-source",
  "--exec-path",
]);

const NPM_GLOBAL_WITH_ARG = new Set(["--prefix", "-C", "--userconfig", "--cache", "--registry"]);

const GH_GLOBAL_WITH_ARG = new Set(["-R", "--repo", "--hostname"]);

const DOCKER_GLOBAL_WITH_ARG = new Set([
  "-H",
  "--host",
  "--config",
  "--context",
  "-c",
  "--log-level",
  "-l",
  "--tlscacert",
  "--tlscert",
  "--tlskey",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function basename(bin: string): string {
  const trimmed = bin.replace(/\\/g, "/");
  const slash = trimmed.lastIndexOf("/");
  return slash === -1 ? trimmed : trimmed.slice(slash + 1);
}

function isEnvAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

/** Split a shell string into simple commands on unquoted `&&`, `||`, `;`, `|`, `&`, and newlines. */
function splitShellCommands(input: string): string[] {
  const commands: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i] ?? "";
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    const next = input[i + 1] ?? "";
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      if (current.trim().length > 0) commands.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "\n") {
      if (current.trim().length > 0) commands.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) commands.push(current.trim());
  return commands;
}

/** Tokenize one simple command, stripping quotes. */
function tokenizeCommand(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let started = false;
  const push = (): void => {
    if (!started) return;
    tokens.push(current);
    current = "";
    started = false;
  };
  for (let i = 0; i < input.length; i++) {
    const ch = input[i] ?? "";
    if (escaped) {
      current += ch;
      started = true;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      started = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
        started = true;
        continue;
      }
      current += ch;
      started = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      push();
      continue;
    }
    current += ch;
    started = true;
  }
  push();
  return tokens;
}

function skipFlagArgs(tokens: string[], index: number, withArg: Set<string>): number {
  let i = index;
  while (i < tokens.length) {
    const token = tokens[i] ?? "";
    if (token === "--") return i + 1;
    if (!token.startsWith("-") || token === "-") return i;
    const eq = token.indexOf("=");
    const flag = eq === -1 ? token : token.slice(0, eq);
    if (eq === -1 && withArg.has(flag) && i + 1 < tokens.length) {
      i += 2;
      continue;
    }
    i += 1;
  }
  return i;
}

function stripWrappers(tokens: string[]): { tokens: string[]; nested?: string } {
  let i = 0;
  while (i < tokens.length) {
    const raw = tokens[i] ?? "";
    if (isEnvAssignment(raw)) {
      i += 1;
      continue;
    }
    const bin = basename(raw);
    if (bin === "timeout") {
      i += 1;
      if (i < tokens.length && !tokens[i]?.startsWith("-")) i += 1;
      continue;
    }
    if (WRAPPERS.has(bin)) {
      i += 1;
      if (bin === "env") {
        while (i < tokens.length && (isEnvAssignment(tokens[i] ?? "") || (tokens[i] ?? "").startsWith("-"))) {
          const flag = tokens[i] ?? "";
          i += 1;
          if (flag === "-u" || flag === "--unset") i += 1;
        }
      } else if (bin === "sudo" || bin === "doas") {
        while (i < tokens.length && (tokens[i] ?? "").startsWith("-")) {
          const flag = tokens[i] ?? "";
          i += 1;
          if (flag === "-u" || flag === "-g" || flag === "-C" || flag === "--user" || flag === "--group") i += 1;
        }
      } else if (bin === "npx" || bin === "bunx") {
        while (i < tokens.length && (tokens[i] ?? "").startsWith("-")) {
          const flag = tokens[i] ?? "";
          i += 1;
          if (flag === "-p" || flag === "--package" || flag === "-c" || flag === "--call") i += 1;
        }
      } else if (bin === "nice" || bin === "ionice" || bin === "stdbuf") {
        while (i < tokens.length && (tokens[i] ?? "").startsWith("-")) i += 1;
      }
      continue;
    }
    if (bin === "pnpm" || bin === "yarn") {
      const next = tokens[i + 1] ?? "";
      if (next === "exec" || next === "dlx") {
        i += 2;
        while (i < tokens.length && (tokens[i] ?? "").startsWith("-")) i += 1;
        continue;
      }
    }
    if (SHELL_BINS.has(bin)) {
      let j = i + 1;
      let script: string | undefined;
      while (j < tokens.length) {
        const flag = tokens[j] ?? "";
        if (flag === "-c" || flag === "-lc" || flag === "-ic") {
          script = tokens[j + 1];
          break;
        }
        if (flag.startsWith("-") && flag.includes("c") && !flag.startsWith("--")) {
          script = tokens[j + 1];
          break;
        }
        if (!flag.startsWith("-")) break;
        j += 1;
      }
      if (script !== undefined) return { tokens: [], nested: script };
    }
    break;
  }
  return { tokens: tokens.slice(i) };
}

function gitSubcommand(tokens: string[]): { sub: string; args: string[] } | undefined {
  if (tokens.length === 0 || basename(tokens[0] ?? "") !== "git") return undefined;
  const i = skipFlagArgs(tokens, 1, GIT_GLOBAL_WITH_ARG);
  const sub = tokens[i];
  if (sub === undefined) return undefined;
  return { sub, args: tokens.slice(i + 1) };
}

function looksLikeTag(ref: string): boolean {
  const cleaned = ref.replace(/^\+/, "").replace(/^refs\/tags\//, "");
  if (cleaned.startsWith("refs/heads/")) return false;
  if (/^v?\d+\.\d+/.test(cleaned)) return true;
  if (ref.includes("refs/tags/")) return true;
  return false;
}

function destRef(refspec: string): string {
  const cleaned = refspec.replace(/^\+/, "");
  const colon = cleaned.lastIndexOf(":");
  const dest = colon === -1 ? cleaned : cleaned.slice(colon + 1);
  return dest.replace(/^refs\/heads\//, "").replace(/^refs\/tags\//, "");
}

function isDefaultBranchRef(refspec: string): boolean {
  const dest = destRef(refspec);
  return dest === "main" || dest === "master";
}

function classifyGitPush(args: string[], taggedEarlier: boolean): OutwardMatch | undefined {
  if (args.includes("--dry-run") || args.includes("-n")) return undefined;
  let force = false;
  let defaultBranch = false;
  let tags = taggedEarlier || args.includes("--tags") || args.includes("--follow-tags");
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg === "--force" || arg === "-f" || arg === "--force-with-lease" || arg.startsWith("--force-with-lease=") || arg === "--force-if-includes") {
      force = true;
      continue;
    }
    if (arg.startsWith("-")) continue;
    positionals.push(arg);
  }
  // First positional is usually the remote. Remaining are refspecs.
  const refspecs = positionals.length <= 1 ? [] : positionals.slice(1);
  if (positionals.length === 1 && (looksLikeTag(positionals[0] ?? "") || isDefaultBranchRef(positionals[0] ?? ""))) {
    // `git push origin` has one positional; `git push v1.0.0` is unusual. Treat a lone tag-like or branch-like token as a refspec only when it is not a typical remote name.
    const only = positionals[0] ?? "";
    if (only !== "origin" && only !== "upstream") {
      refspecs.push(only);
    }
  }
  for (const spec of refspecs) {
    if (spec.startsWith("+")) force = true;
    if (isDefaultBranchRef(spec)) defaultBranch = true;
    if (looksLikeTag(spec) || spec.startsWith("refs/tags/") || spec.includes(":refs/tags/")) tags = true;
  }
  return {
    kind: tags ? "git-tag" : "git-push",
    force,
    defaultBranch,
    command: ["git", "push", ...args].join(" "),
  };
}

function classifyGit(tokens: string[], taggedEarlier: boolean): OutwardMatch | undefined {
  const parsed = gitSubcommand(tokens);
  if (parsed === undefined) return undefined;
  if (parsed.sub === "push") return classifyGitPush(parsed.args, taggedEarlier);
  return undefined;
}

function firstSubcommand(tokens: string[], start: number, withArg: Set<string>): { sub: string; rest: string[] } | undefined {
  const i = skipFlagArgs(tokens, start, withArg);
  const sub = tokens[i];
  if (sub === undefined) return undefined;
  return { sub, rest: tokens.slice(i + 1) };
}

function classifyNpmLike(bin: string, tokens: string[]): OutwardMatch | undefined {
  if (bin === "yarn") {
    const parsed = firstSubcommand(tokens, 1, NPM_GLOBAL_WITH_ARG);
    if (parsed?.sub === "publish") {
      return { kind: "npm-publish", force: false, defaultBranch: false, command: tokens.join(" ") };
    }
    if (parsed?.sub === "npm" && parsed.rest[0] === "publish") {
      return { kind: "npm-publish", force: false, defaultBranch: false, command: tokens.join(" ") };
    }
    return undefined;
  }
  if (bin !== "npm" && bin !== "pnpm") return undefined;
  const parsed = firstSubcommand(tokens, 1, NPM_GLOBAL_WITH_ARG);
  if (parsed?.sub === "publish") {
    return { kind: "npm-publish", force: false, defaultBranch: false, command: tokens.join(" ") };
  }
  return undefined;
}

function classifyDocker(tokens: string[]): OutwardMatch | undefined {
  const bin = basename(tokens[0] ?? "");
  if (bin !== "docker") return undefined;
  const parsed = firstSubcommand(tokens, 1, DOCKER_GLOBAL_WITH_ARG);
  if (parsed === undefined) return undefined;
  if (parsed.sub === "push") {
    return { kind: "docker-push", force: false, defaultBranch: false, command: tokens.join(" ") };
  }
  if (parsed.sub === "image" && parsed.rest[0] === "push") {
    return { kind: "docker-push", force: false, defaultBranch: false, command: tokens.join(" ") };
  }
  return undefined;
}

function classifyGh(tokens: string[]): OutwardMatch | undefined {
  if (basename(tokens[0] ?? "") !== "gh") return undefined;
  const parsed = firstSubcommand(tokens, 1, GH_GLOBAL_WITH_ARG);
  if (parsed === undefined) return undefined;
  if (parsed.sub === "release" && parsed.rest[0] === "create") {
    return { kind: "gh-release-create", force: false, defaultBranch: false, command: tokens.join(" ") };
  }
  if (parsed.sub === "pr" && parsed.rest[0] === "merge") {
    return { kind: "gh-pr-merge", force: false, defaultBranch: false, command: tokens.join(" ") };
  }
  return undefined;
}

function classifySimple(command: string, taggedEarlier: boolean, depth: number): OutwardMatch | undefined {
  if (depth > 4) return undefined;
  const tokens = tokenizeCommand(command);
  if (tokens.length === 0) return undefined;
  const stripped = stripWrappers(tokens);
  if (stripped.nested !== undefined) {
    return classifyCommandText(stripped.nested, depth + 1)[0];
  }
  const next = stripped.tokens;
  if (next.length === 0) return undefined;
  const bin = basename(next[0] ?? "");
  const match =
    classifyGit(next, taggedEarlier) ??
    classifyNpmLike(bin, next) ??
    classifyDocker(next) ??
    classifyGh(next);
  if (match === undefined) return undefined;
  return { ...match, command };
}

function commandHasGitTag(command: string, depth = 0): boolean {
  if (depth > 4) return false;
  const tokens = tokenizeCommand(command);
  const stripped = stripWrappers(tokens);
  if (stripped.nested !== undefined) {
    return splitShellCommands(stripped.nested).some((part) => commandHasGitTag(part, depth + 1));
  }
  const parsed = gitSubcommand(stripped.tokens);
  return parsed?.sub === "tag";
}

/** Classify every outward action in a shell command string, in order. */
export function classifyCommandText(input: string, depth = 0): OutwardMatch[] {
  const matches: OutwardMatch[] = [];
  let taggedEarlier = false;
  for (const command of splitShellCommands(input)) {
    if (commandHasGitTag(command)) taggedEarlier = true;
    const match = classifySimple(command, taggedEarlier, depth);
    if (match !== undefined) matches.push(match);
  }
  return matches;
}

function commandTextsFromArgs(args: unknown): string[] {
  if (typeof args === "string") return [args];
  if (!isRecord(args)) return [];
  const texts: string[] = [];
  for (const key of ["command", "cmd", "script"]) {
    const value = args[key];
    if (typeof value === "string" && value.length > 0) texts.push(value);
  }
  return texts;
}

export function isShellTool(tool: string): boolean {
  return SHELL_TOOLS.has(tool) || tool.toLowerCase().includes("shell");
}

/**
 * Classify a tool call. Looks at `command` / `cmd` / `script` (and a bare
 * string). Shell tools are the usual source; other tools match only when
 * those argument fields are present, so a Write of a file named in prose
 * is not treated as a push.
 */
export function classifyOutward(tool: string, args: unknown): OutwardMatch | undefined {
  const texts = commandTextsFromArgs(args);
  if (texts.length === 0 && isShellTool(tool)) {
    for (const text of collectStrings(args)) texts.push(text);
  }
  for (const text of texts) {
    const match = classifyCommandText(text)[0];
    if (match !== undefined) return match;
  }
  return undefined;
}

/** Parse a stored `argPreview` JSON blob, or treat the preview as a command. */
export function argsFromPreview(preview: string): unknown {
  const trimmed = preview.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return { command: preview };
    }
  }
  return { command: preview };
}

export function classifyLedgerCall(call: ToolCallRecord): OutwardMatch | undefined {
  if (call.outwardKind !== undefined) {
    return {
      kind: call.outwardKind,
      force: call.outwardForce === true,
      defaultBranch: call.outwardDefaultBranch === true,
      command: call.argPreview ?? call.outwardKind,
    };
  }
  if (call.argPreview === undefined || call.argPreview.length === 0) return undefined;
  return classifyOutward(call.tool, argsFromPreview(call.argPreview));
}

export function outwardPreview(toolInput: unknown): string {
  return matchedArgPreview(toolInput);
}

/** Fields to persist on a `tool_call` when the classifier matches. */
export function outwardRecordFields(
  tool: string,
  toolInput: unknown,
): Pick<ToolCallRecord, "outwardKind" | "outwardForce" | "outwardDefaultBranch" | "argPreview"> | undefined {
  const match = classifyOutward(tool, toolInput);
  if (match === undefined) return undefined;
  const fields: Pick<ToolCallRecord, "outwardKind" | "outwardForce" | "outwardDefaultBranch" | "argPreview"> = {
    outwardKind: match.kind,
    argPreview: matchedArgPreview(toolInput),
  };
  if (match.force) fields.outwardForce = true;
  if (match.defaultBranch) fields.outwardDefaultBranch = true;
  return fields;
}

export function formatOutwardKind(match: Pick<OutwardMatch, "kind" | "force" | "defaultBranch">): string {
  const flags: string[] = [];
  if (match.force) flags.push("force");
  if (match.defaultBranch) flags.push("main");
  if (flags.length === 0) return match.kind;
  return `${match.kind} (${flags.join(", ")})`;
}
