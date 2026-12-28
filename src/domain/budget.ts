export const VERBOSE_TOKEN_THRESHOLD = 800;
export const TOKEN_BYTES = 4;

/** Rough context-budget proxy: one token per 4 UTF-8 bytes. Not a model tokenizer. */
export function estimateTokens(byteLength: number): number {
  if (byteLength <= 0) return 0;
  return Math.ceil(byteLength / TOKEN_BYTES);
}

export interface ToolDefinition {
  name: string;
  description?: string;
  inputSchema?: unknown;
  [key: string]: unknown;
}

export interface MeasuredTool {
  name: string;
  descriptionBytes: number;
  schemaBytes: number;
  definitionBytes: number;
  estimatedTokens: number;
}

export function measureTool(tool: ToolDefinition): MeasuredTool {
  const description = typeof tool.description === 'string' ? tool.description : '';
  const schemaJson = tool.inputSchema === undefined ? '' : JSON.stringify(tool.inputSchema);
  const definitionJson = JSON.stringify(tool);
  const descriptionBytes = Buffer.byteLength(description, 'utf8');
  const schemaBytes = Buffer.byteLength(schemaJson, 'utf8');
  const definitionBytes = Buffer.byteLength(definitionJson, 'utf8');
  return {
    name: tool.name,
    descriptionBytes,
    schemaBytes,
    definitionBytes,
    estimatedTokens: estimateTokens(definitionBytes),
  };
}

export function readToolDefinitions(result: unknown): ToolDefinition[] {
  if (!isObject(result) || !Array.isArray(result.tools)) return [];
  const tools: ToolDefinition[] = [];
  for (const entry of result.tools) {
    if (!isObject(entry) || typeof entry.name !== 'string' || entry.name.length === 0) continue;
    const tool: ToolDefinition = { name: entry.name };
    for (const [key, value] of Object.entries(entry)) {
      tool[key] = value;
    }
    if (typeof entry.description === 'string') tool.description = entry.description;
    if ('inputSchema' in entry) tool.inputSchema = entry.inputSchema;
    tools.push(tool);
  }
  return tools;
}

export function readNextCursor(result: unknown): string | undefined {
  if (!isObject(result)) return undefined;
  return typeof result.nextCursor === 'string' && result.nextCursor.length > 0
    ? result.nextCursor
    : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
