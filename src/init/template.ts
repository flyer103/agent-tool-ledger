export const EXAMPLE_RULES = `  - id: deny-destructive-shell
    effect: deny
    server: "*"
    tool: shell
    arguments:
      command:
        regex: "(?:^|\\\\s)rm\\\\s+-rf(?:\\\\s|$)"
    reason: Recursive delete is denied at the MCP boundary.

  - id: confirm-writes
    effect: confirm
    tool: "write_*"
    reason: File writes wait for an explicit approval.

  - id: allow-reads
    effect: allow
    tool: "regex:^(read|list|search)_"
    reason: Read-only tools may proceed.`;

export function renderStarterPolicy(): string {
  const commentedExamples = EXAMPLE_RULES.split('\n')
    .map((line) => (line.trim() === '' ? '#' : `# ${line}`))
    .join('\n');

  return `# agent-tool-ledger policy
# First matching rule wins. Put specific deny rules above broad allow rules.
# Restart the proxy after editing this file. v0.1 does not hot-reload.
#
# Patterns:
#   exact:  read_file
#   glob:   write_*   or   *
#   regex:  regex:^get_
# Globs match the whole string. regex: is an unanchored search; add ^ and $ for a full match.
#
# Headless confirm (the default, and the usual case under Claude Code, Cursor, and Codex):
# stdin is the MCP stream, so the proxy cannot prompt there.
# confirm denies the call and returns approval instructions.
# Opt in with --confirm-tty true to ask on /dev/tty; timeout and "no" still deny.
# Pre-approve with:
#   --approve <server>/<tool>
#   AGENT_TOOL_LEDGER_APPROVE=<server>/<tool>[,<server>/<tool>...]
#   or an approvals entry. Approvals satisfy confirm only. They never override deny.

version: 1

# Used when no rule matches: allow | deny | confirm
default: allow

# Uncomment and edit the examples below, or add your own rules.
rules: []

# Examples (commented):
${commentedExamples}

# Approvals satisfy confirm rules only. server and tool are exact matches.
# approvals:
#   - server: filesystem
#     tool: write_file
#     # expires: 2026-12-31T00:00:00Z
`;
}
