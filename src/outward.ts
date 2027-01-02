import { collectStrings, detectSecrets, matchedArgPreview } from "./secrets.js";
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

/** Whether a git push names the default branch. */
export type DefaultBranchState = "yes" | "no" | "unknown";

export interface OutwardMatch {
  kind: OutwardKind;
  force: boolean;
  defaultBranch: DefaultBranchState;
  /** Actual default-branch name when `defaultBranch` is `yes`. */
  defaultBranchName?: string;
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

const LEADING_KEYWORDS = new Set(["then", "do", "else", "!", "eval"]);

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

const PREVIEW_MAX_CHARS = 160;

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

function maybeThrowClassifier(): void {
  if (process.env.AGENT_TOOL_LEDGER_TEST_THROW_CLASSIFIER === "1") {
    throw new Error("injected classifier failure");
  }
}

function stripGroupChars(value: string): string {
  let text = value.trim();
  while (text.startsWith("(") || text.startsWith("{")) text = text.slice(1).trim();
  while (text.endsWith(")") || text.endsWith("}")) text = text.slice(0, -1).trim();
  return text;
}

function cleanToken(token: string): string {
  return token.replace(/^[({]+/, "").replace(/[)}]+$/, "");
}

/** Pull `$(...)` and backtick bodies out of a shell string. */
function extractSubstitutions(input: string): string[] {
  const found: string[] = [];
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i] ?? "";
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "'" && quote === null) {
      quote = "'";
      continue;
    }
    if (ch === '"') {
      quote = quote === '"' ? null : quote === null ? '"' : quote;
      continue;
    }
    if (ch === "`") {
      const end = input.indexOf("`", i + 1);
      if (end === -1) break;
      const body = input.slice(i + 1, end).trim();
      if (body.length > 0) found.push(body);
      i = end;
      continue;
    }
    if (ch === "$" && input[i + 1] === "(") {
      let depth = 1;
      let j = i + 2;
      while (j < input.length && depth > 0) {
        if (input[j] === "(") depth += 1;
        else if (input[j] === ")") depth -= 1;
        j += 1;
      }
      if (depth === 0) {
        const body = input.slice(i + 2, j - 1).trim();
        if (body.length > 0) found.push(body);
        i = j - 1;
      }
    }
  }
  return found;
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
    const cleaned = cleanToken(current);
    if (cleaned.length > 0) tokens.push(cleaned);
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

function isShortFlagCluster(arg: string): boolean {
  return arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1;
}

function shortFlagsContain(arg: string, letter: string): boolean {
  return isShortFlagCluster(arg) && arg.slice(1).includes(letter);
}

function dryRunState(args: readonly string[]): "yes" | "no" | "unset" {
  let state: "yes" | "no" | "unset" = "unset";
  for (const arg of args) {
    if (arg === "--dry-run" || arg === "--dry-run=true" || arg === "-n" || shortFlagsContain(arg, "n")) {
      state = "yes";
      continue;
    }
    if (arg === "--dry-run=false") state = "no";
  }
  return state;
}

function stripLeadingKeywords(tokens: string[]): { tokens: string[]; evalScript?: string } {
  let i = 0;
  while (i < tokens.length && LEADING_KEYWORDS.has(tokens[i] ?? "")) {
    const keyword = tokens[i] ?? "";
    i += 1;
    if (keyword === "eval" && i < tokens.length) {
      return { tokens: [], evalScript: tokens.slice(i).join(" ") };
    }
  }
  return { tokens: tokens.slice(i) };
}

function stripWrappers(tokens: string[]): { tokens: string[]; nested?: string } {
  const keyed = stripLeadingKeywords(tokens);
  if (keyed.evalScript !== undefined) return { tokens: [], nested: keyed.evalScript };
  let i = 0;
  const current = keyed.tokens;
  while (i < current.length) {
    const raw = current[i] ?? "";
    if (isEnvAssignment(raw)) {
      i += 1;
      continue;
    }
    const bin = basename(raw);
    if (bin === "timeout") {
      i += 1;
      if (i < current.length && !current[i]?.startsWith("-")) i += 1;
      continue;
    }
    if (WRAPPERS.has(bin)) {
      i += 1;
      if (bin === "env") {
        while (i < current.length && (isEnvAssignment(current[i] ?? "") || (current[i] ?? "").startsWith("-"))) {
          const flag = current[i] ?? "";
          i += 1;
          if (flag === "-u" || flag === "--unset") i += 1;
        }
      } else if (bin === "sudo" || bin === "doas") {
        while (i < current.length && (current[i] ?? "").startsWith("-")) {
          const flag = current[i] ?? "";
          i += 1;
          if (flag === "-u" || flag === "-g" || flag === "-C" || flag === "--user" || flag === "--group") i += 1;
        }
      } else if (bin === "npx" || bin === "bunx") {
        while (i < current.length && (current[i] ?? "").startsWith("-")) {
          const flag = current[i] ?? "";
          i += 1;
          if (flag === "-p" || flag === "--package" || flag === "-c" || flag === "--call") i += 1;
        }
      } else if (bin === "nice" || bin === "ionice" || bin === "stdbuf") {
        while (i < current.length && (current[i] ?? "").startsWith("-")) i += 1;
      }
      continue;
    }
    if (bin === "pnpm" || bin === "yarn") {
      const next = current[i + 1] ?? "";
      if (next === "exec" || next === "dlx") {
        i += 2;
        while (i < current.length && (current[i] ?? "").startsWith("-")) i += 1;
        continue;
      }
    }
    if (SHELL_BINS.has(bin)) {
      let j = i + 1;
      let script: string | undefined;
      while (j < current.length) {
        const flag = current[j] ?? "";
        if (flag === "-c" || flag === "-lc" || flag === "-ic") {
          script = current[j + 1];
          break;
        }
        if (flag.startsWith("-") && flag.includes("c") && !flag.startsWith("--")) {
          script = current[j + 1];
          break;
        }
        if (!flag.startsWith("-")) break;
        j += 1;
      }
      if (script !== undefined) return { tokens: [], nested: script };
    }
    break;
  }
  return { tokens: current.slice(i) };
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

function defaultBranchOf(refspecs: string[]): { state: DefaultBranchState; name?: string } {
  if (refspecs.length === 0) return { state: "unknown" };
  let sawUnknown = false;
  let sawOther = false;
  for (const spec of refspecs) {
    const dest = destRef(spec);
    if (dest.length === 0 || dest === "HEAD") {
      sawUnknown = true;
      continue;
    }
    if (dest === "main" || dest === "master") return { state: "yes", name: dest };
    sawOther = true;
  }
  if (sawUnknown && !sawOther) return { state: "unknown" };
  if (sawOther) return { state: "no" };
  return { state: "unknown" };
}

function classifyGitPush(args: string[], taggedEarlier: boolean): OutwardMatch | undefined {
  if (dryRunState(args) === "yes") return undefined;
  let force = false;
  let tags = taggedEarlier || args.includes("--tags") || args.includes("--follow-tags");
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (
      arg === "--force" ||
      arg === "-f" ||
      shortFlagsContain(arg, "f") ||
      arg === "--force-with-lease" ||
      arg.startsWith("--force-with-lease=") ||
      arg === "--force-if-includes"
    ) {
      force = true;
      continue;
    }
    if (arg.startsWith("-")) continue;
    positionals.push(arg);
  }
  const refspecs = positionals.length <= 1 ? [] : positionals.slice(1);
  if (positionals.length === 1 && (looksLikeTag(positionals[0] ?? "") || destRef(positionals[0] ?? "") === "main" || destRef(positionals[0] ?? "") === "master")) {
    const only = positionals[0] ?? "";
    if (only !== "origin" && only !== "upstream") {
      refspecs.push(only);
    }
  }
  for (const spec of refspecs) {
    if (spec.startsWith("+")) force = true;
    if (looksLikeTag(spec) || spec.startsWith("refs/tags/") || spec.includes(":refs/tags/")) tags = true;
  }
  const branch = defaultBranchOf(refspecs);
  const match: OutwardMatch = {
    kind: tags ? "git-tag" : "git-push",
    force,
    defaultBranch: branch.state,
    command: ["git", "push", ...args].join(" "),
  };
  if (branch.name !== undefined) match.defaultBranchName = branch.name;
  return match;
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

function npmPublishMatch(tokens: string[], publishArgs: string[]): OutwardMatch | undefined {
  if (dryRunState([...tokens, ...publishArgs]) === "yes") return undefined;
  return { kind: "npm-publish", force: false, defaultBranch: "no", command: tokens.join(" ") };
}

function classifyNpmLike(bin: string, tokens: string[]): OutwardMatch | undefined {
  if (bin === "yarn") {
    const parsed = firstSubcommand(tokens, 1, NPM_GLOBAL_WITH_ARG);
    if (parsed?.sub === "publish") return npmPublishMatch(tokens, parsed.rest);
    if (parsed?.sub === "npm" && parsed.rest[0] === "publish") return npmPublishMatch(tokens, parsed.rest.slice(1));
    return undefined;
  }
  if (bin !== "npm" && bin !== "pnpm") return undefined;
  const parsed = firstSubcommand(tokens, 1, NPM_GLOBAL_WITH_ARG);
  if (parsed?.sub === "publish") return npmPublishMatch(tokens, parsed.rest);
  return undefined;
}

function classifyDocker(tokens: string[]): OutwardMatch | undefined {
  const bin = basename(tokens[0] ?? "");
  if (bin !== "docker") return undefined;
  const parsed = firstSubcommand(tokens, 1, DOCKER_GLOBAL_WITH_ARG);
  if (parsed === undefined) return undefined;
  if (parsed.sub === "push") {
    return { kind: "docker-push", force: false, defaultBranch: "no", command: tokens.join(" ") };
  }
  if (parsed.sub === "image" && parsed.rest[0] === "push") {
    return { kind: "docker-push", force: false, defaultBranch: "no", command: tokens.join(" ") };
  }
  return undefined;
}

function classifyGh(tokens: string[]): OutwardMatch | undefined {
  if (basename(tokens[0] ?? "") !== "gh") return undefined;
  const parsed = firstSubcommand(tokens, 1, GH_GLOBAL_WITH_ARG);
  if (parsed === undefined) return undefined;
  if (parsed.sub === "release" && parsed.rest[0] === "create") {
    return { kind: "gh-release-create", force: false, defaultBranch: "no", command: tokens.join(" ") };
  }
  if (parsed.sub === "pr" && parsed.rest[0] === "merge") {
    return { kind: "gh-pr-merge", force: false, defaultBranch: "no", command: tokens.join(" ") };
  }
  return undefined;
}

function classifySimple(command: string, taggedEarlier: boolean, depth: number): OutwardMatch | undefined {
  if (depth > 4) return undefined;
  const strippedSegment = stripGroupChars(command);
  const tokens = tokenizeCommand(strippedSegment);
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
  return { ...match, command: strippedSegment };
}

function commandHasGitTag(command: string, depth = 0): boolean {
  if (depth > 4) return false;
  const tokens = tokenizeCommand(stripGroupChars(command));
  const stripped = stripWrappers(tokens);
  if (stripped.nested !== undefined) {
    return splitShellCommands(stripped.nested).some((part) => commandHasGitTag(part, depth + 1));
  }
  const parsed = gitSubcommand(stripped.tokens);
  return parsed?.sub === "tag";
}

/** Classify every outward action in a shell command string, in order. */
export function classifyCommandText(input: string, depth = 0): OutwardMatch[] {
  if (depth > 4) return [];
  const matches: OutwardMatch[] = [];
  let taggedEarlier = false;
  const segments = [...splitShellCommands(input), ...extractSubstitutions(input)];
  const seen = new Set<string>();
  for (const command of segments) {
    if (commandHasGitTag(command)) taggedEarlier = true;
    const match = classifySimple(command, taggedEarlier, depth);
    if (match === undefined) continue;
    const key = `${match.kind}\0${match.command}`;
    if (seen.has(key)) continue;
    seen.add(key);
    matches.push(match);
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

function allCommandTexts(tool: string, args: unknown): string[] {
  const texts = commandTextsFromArgs(args);
  if (texts.length === 0 && isShellTool(tool)) {
    for (const text of collectStrings(args)) texts.push(text);
  }
  return texts;
}

/**
 * Classify a tool call. Looks at `command` / `cmd` / `script` (and a bare
 * string). Shell tools are the usual source; other tools match only when
 * those argument fields are present, so a Write of a file named in prose
 * is not treated as a push.
 */
export function classifyOutward(tool: string, args: unknown): OutwardMatch | undefined {
  maybeThrowClassifier();
  for (const text of allCommandTexts(tool, args)) {
    const match = classifyCommandText(text)[0];
    if (match !== undefined) return match;
  }
  return undefined;
}

export function classifyOutwardAll(tool: string, args: unknown): OutwardMatch[] {
  maybeThrowClassifier();
  const matches: OutwardMatch[] = [];
  for (const text of allCommandTexts(tool, args)) matches.push(...classifyCommandText(text));
  return matches;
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

export function commandFromArgs(args: unknown): string | undefined {
  return commandTextsFromArgs(args)[0];
}

export function redactCommandPreview(command: string): string {
  const hits = detectSecrets(command);
  let masked = command;
  for (const hit of [...hits].sort((a, b) => b.start - a.start)) {
    masked = `${masked.slice(0, hit.start)}${hit.preview}${masked.slice(hit.end)}`;
  }
  const collapsed = masked.replace(/\s+/g, " ").trim();
  if (collapsed.length <= PREVIEW_MAX_CHARS) return collapsed;
  return `${collapsed.slice(0, PREVIEW_MAX_CHARS - 3)}...`;
}

export function classifyLedgerCall(call: ToolCallRecord): OutwardMatch | undefined {
  return classifyLedgerCalls(call)[0];
}

export function classifyLedgerCalls(call: ToolCallRecord): OutwardMatch[] {
  if (call.argPreview !== undefined && call.argPreview.length > 0) {
    const args = argsFromPreview(call.argPreview);
    const matches = classifyOutwardAll(call.tool, args);
    if (matches.length > 0) return matches;
    const command = commandFromArgs(args);
    if (command !== undefined) {
      const fromCommand = classifyCommandText(command);
      if (fromCommand.length > 0) return fromCommand;
    }
  }
  if (call.outwardKind !== undefined) {
    const stored: OutwardMatch = {
      kind: call.outwardKind,
      force: call.outwardForce === true,
      defaultBranch: call.outwardDefaultBranch ?? "unknown",
      command: call.argPreview ?? call.outwardKind,
    };
    if (call.outwardDefaultBranchName !== undefined) stored.defaultBranchName = call.outwardDefaultBranchName;
    return [stored];
  }
  return [];
}

export function outwardPreview(toolInput: unknown): string {
  return matchedArgPreview(toolInput);
}

/** Fields to persist on a `tool_call` when the classifier matches. */
export function outwardRecordFields(
  tool: string,
  toolInput: unknown,
):
  | Pick<
      ToolCallRecord,
      "outwardKind" | "outwardForce" | "outwardDefaultBranch" | "outwardDefaultBranchName" | "argPreview"
    >
  | undefined {
  const match = classifyOutward(tool, toolInput);
  if (match === undefined) return undefined;
  const command = commandFromArgs(toolInput);
  const fields: Pick<
    ToolCallRecord,
    "outwardKind" | "outwardForce" | "outwardDefaultBranch" | "outwardDefaultBranchName" | "argPreview"
  > = {
    outwardKind: match.kind,
    outwardDefaultBranch: match.defaultBranch,
    argPreview: command !== undefined ? redactCommandPreview(command) : matchedArgPreview(toolInput),
  };
  if (match.force) fields.outwardForce = true;
  if (match.defaultBranchName !== undefined) fields.outwardDefaultBranchName = match.defaultBranchName;
  return fields;
}

export function formatOutwardKind(
  match: Pick<OutwardMatch, "kind" | "force" | "defaultBranch" | "defaultBranchName">,
): string {
  const flags: string[] = [];
  if (match.force) flags.push("force");
  if (match.kind === "git-push" && match.defaultBranch === "yes") {
    flags.push(match.defaultBranchName ?? "main");
  }
  if (match.kind === "git-push" && match.defaultBranch === "unknown") {
    flags.push("default branch?");
  }
  if (flags.length === 0) return match.kind;
  return `${match.kind} (${flags.join(", ")})`;
}
