export interface WrapArgs {
  kind: "wrap";
  name?: string;
  policy?: string;
  ledger?: string;
  redactSecrets: boolean;
  command: string;
  args: string[];
}

export interface ReportArgs {
  kind: "report";
  ledger?: string;
  policy?: string;
  since?: string;
  server?: string;
  json: boolean;
}

export interface InitArgs {
  kind: "init";
  out?: string;
  force: boolean;
}

export interface SetupArgs {
  kind: "setup";
  host: "claude-code" | "codex";
}

export interface DoctorArgs {
  kind: "doctor";
  json: boolean;
  ledger?: string;
}

export type HookDialectFlag = "claude-code" | "codex";

export interface HookArgs {
  kind: "hook";
  dialect?: HookDialectFlag;
  host?: string;
  policy?: string;
  ledger?: string;
  redactSecrets: boolean;
}

export function isValidHookHost(value: string): boolean {
  return value.length > 0 && !/\s/.test(value);
}

export interface HelpArgs {
  kind: "help";
}

export interface VersionArgs {
  kind: "version";
}

export interface ErrorArgs {
  kind: "error";
  message: string;
}

export type ParsedArgs =
  | WrapArgs
  | ReportArgs
  | InitArgs
  | SetupArgs
  | DoctorArgs
  | HookArgs
  | HelpArgs
  | VersionArgs
  | ErrorArgs;

function takeValue(argv: string[], index: number, flag: string): { value: string; next: number } | ErrorArgs {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("-")) {
    return { kind: "error", message: `${flag} requires a value` };
  }
  return { value, next: index + 1 };
}

export function parseArgv(argv: string[]): ParsedArgs {
  if (argv.length === 0) return { kind: "help" };

  const head = argv[0];
  if (head === "--help" || head === "-h" || head === "help") return { kind: "help" };
  if (head === "--version" || head === "-v") return { kind: "version" };

  if (head === "wrap") return parseWrap(argv.slice(1));
  if (head === "report") return parseReport(argv.slice(1));
  if (head === "init") return parseInit(argv.slice(1));
  if (head === "setup") return parseSetup(argv.slice(1));
  if (head === "doctor") return parseDoctor(argv.slice(1));
  if (head === "hook") return parseHook(argv.slice(1));

  return { kind: "error", message: `unknown command ${JSON.stringify(head)}` };
}

function parseWrap(argv: string[]): ParsedArgs {
  let name: string | undefined;
  let policy: string | undefined;
  let ledger: string | undefined;
  let redactSecrets = false;
  let i = 0;

  while (i < argv.length) {
    const arg = argv[i]!;
    if (arg === "--") {
      const rest = argv.slice(i + 1);
      const command = rest[0];
      if (command === undefined) {
        return { kind: "error", message: "wrap requires a command after --" };
      }
      const parsed: WrapArgs = {
        kind: "wrap",
        redactSecrets,
        command,
        args: rest.slice(1),
      };
      if (name !== undefined) parsed.name = name;
      if (policy !== undefined) parsed.policy = policy;
      if (ledger !== undefined) parsed.ledger = ledger;
      return parsed;
    }
    if (arg === "--help" || arg === "-h") return { kind: "help" };
    if (arg === "--version" || arg === "-v") return { kind: "version" };
    if (arg === "--redact-secrets") {
      redactSecrets = true;
      i += 1;
      continue;
    }
    if (arg === "--name" || arg === "--policy" || arg === "--ledger") {
      const taken = takeValue(argv, i, arg);
      if ("kind" in taken) return taken;
      if (arg === "--name") name = taken.value;
      if (arg === "--policy") policy = taken.value;
      if (arg === "--ledger") ledger = taken.value;
      i = taken.next + 1;
      continue;
    }
    if (arg.startsWith("-")) {
      return { kind: "error", message: `unknown wrap flag ${arg}` };
    }
    return { kind: "error", message: "wrap requires -- before the upstream command" };
  }

  return { kind: "error", message: "wrap requires -- <command> [args...]" };
}

function parseReport(argv: string[]): ParsedArgs {
  let ledger: string | undefined;
  let policy: string | undefined;
  let since: string | undefined;
  let server: string | undefined;
  let json = false;
  let i = 0;

  while (i < argv.length) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") return { kind: "help" };
    if (arg === "--version" || arg === "-v") return { kind: "version" };
    if (arg === "--json") {
      json = true;
      i += 1;
      continue;
    }
    if (arg === "--ledger" || arg === "--policy" || arg === "--since" || arg === "--server") {
      const taken = takeValue(argv, i, arg);
      if ("kind" in taken) return taken;
      if (arg === "--ledger") ledger = taken.value;
      if (arg === "--policy") policy = taken.value;
      if (arg === "--since") since = taken.value;
      if (arg === "--server") server = taken.value;
      i = taken.next + 1;
      continue;
    }
    return { kind: "error", message: `unknown report argument ${arg}` };
  }

  const parsed: ReportArgs = { kind: "report", json };
  if (ledger !== undefined) parsed.ledger = ledger;
  if (policy !== undefined) parsed.policy = policy;
  if (since !== undefined) parsed.since = since;
  if (server !== undefined) parsed.server = server;
  return parsed;
}

function parseInit(argv: string[]): ParsedArgs {
  let out: string | undefined;
  let force = false;
  let i = 0;

  while (i < argv.length) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") return { kind: "help" };
    if (arg === "--version" || arg === "-v") return { kind: "version" };
    if (arg === "--force") {
      force = true;
      i += 1;
      continue;
    }
    if (arg === "--out") {
      const taken = takeValue(argv, i, arg);
      if ("kind" in taken) return taken;
      out = taken.value;
      i = taken.next + 1;
      continue;
    }
    return { kind: "error", message: `unknown init argument ${arg}` };
  }

  const parsed: InitArgs = { kind: "init", force };
  if (out !== undefined) parsed.out = out;
  return parsed;
}

function parseSetup(argv: string[]): ParsedArgs {
  if (argv.length === 0) {
    return { kind: "error", message: "setup requires claude-code or codex" };
  }
  const host = argv[0];
  if (host === "--help" || host === "-h") return { kind: "help" };
  if (host !== "claude-code" && host !== "codex") {
    return { kind: "error", message: `setup host must be claude-code or codex` };
  }
  if (argv.length > 1) {
    return { kind: "error", message: `unknown setup argument ${argv[1]}` };
  }
  return { kind: "setup", host };
}

function parseDoctor(argv: string[]): ParsedArgs {
  let json = false;
  let ledger: string | undefined;
  let i = 0;

  while (i < argv.length) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") return { kind: "help" };
    if (arg === "--version" || arg === "-v") return { kind: "version" };
    if (arg === "--json") {
      json = true;
      i += 1;
      continue;
    }
    if (arg === "--ledger") {
      const taken = takeValue(argv, i, arg);
      if ("kind" in taken) return taken;
      ledger = taken.value;
      i = taken.next + 1;
      continue;
    }
    return { kind: "error", message: `unknown doctor argument ${arg}` };
  }

  const parsed: DoctorArgs = { kind: "doctor", json };
  if (ledger !== undefined) parsed.ledger = ledger;
  return parsed;
}

function parseHook(argv: string[]): ParsedArgs {
  let dialect: HookDialectFlag | undefined;
  let host: string | undefined;
  let policy: string | undefined;
  let ledger: string | undefined;
  let redactSecrets = false;
  let i = 0;

  while (i < argv.length) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") return { kind: "help" };
    if (arg === "--version" || arg === "-v") return { kind: "version" };
    if (arg === "--redact-secrets") {
      redactSecrets = true;
      i += 1;
      continue;
    }
    if (arg === "--dialect" || arg === "--host" || arg === "--policy" || arg === "--ledger") {
      const taken = takeValue(argv, i, arg);
      if ("kind" in taken) return taken;
      if (arg === "--dialect") {
        if (taken.value !== "claude-code" && taken.value !== "codex") {
          return { kind: "error", message: `--dialect must be claude-code or codex` };
        }
        dialect = taken.value;
      }
      if (arg === "--host") {
        if (!isValidHookHost(taken.value)) {
          return { kind: "error", message: `--host must be a non-empty name with no whitespace` };
        }
        host = taken.value;
      }
      if (arg === "--policy") policy = taken.value;
      if (arg === "--ledger") ledger = taken.value;
      i = taken.next + 1;
      continue;
    }
    return { kind: "error", message: `unknown hook argument ${arg}` };
  }

  const parsed: HookArgs = { kind: "hook", redactSecrets };
  if (dialect !== undefined) parsed.dialect = dialect;
  if (host !== undefined) parsed.host = host;
  if (policy !== undefined) parsed.policy = policy;
  if (ledger !== undefined) parsed.ledger = ledger;
  return parsed;
}
