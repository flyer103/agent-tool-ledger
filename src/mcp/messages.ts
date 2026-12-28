import type { ConfirmResolution } from '../domain/records.js';

export type JsonRpcId = string | number;

export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: JsonRpcId | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

export function isJsonRpcMessage(value: unknown): value is JsonRpcMessage {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isRequestId(id: JsonRpcMessage['id']): id is JsonRpcId {
  return typeof id === 'string' || typeof id === 'number';
}

export function pendingKey(id: JsonRpcId): string {
  return `${typeof id}:${String(id)}`;
}

export function toolErrorResult(
  id: JsonRpcId,
  text: string,
): {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: { content: Array<{ type: 'text'; text: string }>; isError: true };
} {
  return {
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text }],
      isError: true,
    },
  };
}

export function readToolCall(params: unknown): { name: string; arguments: unknown } | null {
  if (!isObject(params) || typeof params.name !== 'string' || params.name.length === 0) {
    return null;
  }
  return { name: params.name, arguments: params.arguments };
}

export function formatBlockMessage(input: {
  server: string;
  tool: string;
  effect: 'deny' | 'confirm';
  ruleId?: string;
  reason?: string;
  via: string;
  timeoutMs: number;
  confirmResolution?: ConfirmResolution;
}): string {
  const lines = [
    'agent-tool-ledger blocked this tool call before it reached the upstream server.',
    '',
    `server: ${oneLine(input.server)}`,
    `tool: ${oneLine(input.tool)}`,
    `policy effect: ${input.effect}`,
    `rule: ${oneLine(input.ruleId ?? '(default)')}`,
    `matched by: ${oneLine(input.via)}`,
  ];
  if (input.reason) lines.push(`reason: ${oneLine(input.reason)}`);
  lines.push('');

  if (input.effect === 'deny') {
    lines.push('This rule denies the call. Approvals do not override a deny rule.');
    lines.push('Change or remove the rule in the policy file and restart the proxy to allow it.');
    return lines.join('\n');
  }

  lines.push(
    'Confirmation is required. stdin is the MCP transport, so this proxy cannot prompt there.',
  );
  if (input.confirmResolution === 'timeout') {
    lines.push(
      `A confirmation prompt was shown on the controlling terminal and timed out after ${input.timeoutMs}ms, so the call was denied.`,
    );
  } else if (input.confirmResolution === 'declined') {
    lines.push(
      'The confirmation prompt on the controlling terminal was declined, so the call was denied.',
    );
  } else if (input.confirmResolution === 'disabled') {
    lines.push(
      'Interactive confirmation is off. Pass --confirm-tty true to ask on the controlling terminal. The call was denied.',
    );
  } else {
    lines.push('No controlling terminal was available, so the call was denied.');
  }
  lines.push('');
  const approval = `${oneLine(input.server)}/${oneLine(input.tool)}`;
  lines.push(
    'To allow this process to pass future confirmations for this tool, restart the proxy with:',
  );
  lines.push(`  --approve ${approval}`);
  lines.push('or set:');
  lines.push(`  AGENT_TOOL_LEDGER_APPROVE=${approval}`);
  lines.push('');
  lines.push('To allow it across restarts, add this to the policy file and restart:');
  lines.push('');
  lines.push('approvals:');
  lines.push(`  - server: ${JSON.stringify(input.server)}`);
  lines.push(`    tool: ${JSON.stringify(input.tool)}`);
  lines.push('');
  lines.push('Approvals only satisfy confirm rules. They do not override deny.');
  return lines.join('\n');
}

function oneLine(value: string): string {
  return value.replace(/[\r\n]/g, ' ');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
