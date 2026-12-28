import { redactText } from "./secrets.js";
import type { CatalogTool, DuplicateGroup } from "./types.js";

export const BLOAT_TOKEN_THRESHOLD = 500;

export interface CatalogAnalysis {
  tools: CatalogTool[];
  duplicates: DuplicateGroup[];
  totalEstTokens: number;
  totalBytes: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function descriptionPreview(description: string): string {
  const masked = redactText(description).text.replace(/\s+/g, " ").trim();
  if (masked.length <= 60) return masked;
  return `${masked.slice(0, 57)}...`;
}

export function analyzeTools(rawTools: unknown[]): CatalogAnalysis {
  const tools: CatalogTool[] = [];
  const names = new Map<string, string[]>();
  const descriptions = new Map<string, string[]>();

  for (const raw of rawTools) {
    if (!isRecord(raw) || typeof raw.name !== "string" || raw.name.length === 0) continue;
    const serialized = JSON.stringify(raw);
    const chars = serialized.length;
    const bytes = Buffer.byteLength(serialized, "utf8");
    const estTokens = Math.ceil(chars / 4);
    tools.push({ name: raw.name, bytes, chars, estTokens });

    const nameList = names.get(raw.name) ?? [];
    nameList.push(raw.name);
    names.set(raw.name, nameList);

    if (typeof raw.description === "string") {
      const desc = raw.description.trim();
      if (desc.length > 0) {
        const list = descriptions.get(desc) ?? [];
        list.push(raw.name);
        descriptions.set(desc, list);
      }
    }
  }

  const duplicates: DuplicateGroup[] = [];
  for (const [name, list] of names) {
    if (list.length > 1) {
      duplicates.push({ kind: "name", value: name, tools: [...list] });
    }
  }
  for (const [description, list] of descriptions) {
    if (list.length > 1) {
      duplicates.push({ kind: "description", value: descriptionPreview(description), tools: [...list] });
    }
  }

  const totalEstTokens = tools.reduce((sum, tool) => sum + tool.estTokens, 0);
  const totalBytes = tools.reduce((sum, tool) => sum + tool.bytes, 0);
  return { tools, duplicates, totalEstTokens, totalBytes };
}
