import assert from "node:assert/strict";
import { test } from "node:test";

import { analyzeTools, BLOAT_TOKEN_THRESHOLD } from "../src/catalog.js";

test("catalog sizes use serialized chars, utf8 bytes, and ceil(chars/4) tokens", () => {
  const tool = {
    name: "read_file",
    description: "Read a file 你好",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
  };
  const serialized = JSON.stringify(tool);
  const analysis = analyzeTools([tool]);
  assert.equal(analysis.tools.length, 1);
  assert.equal(analysis.tools[0]?.chars, serialized.length);
  assert.equal(analysis.tools[0]?.bytes, Buffer.byteLength(serialized, "utf8"));
  assert.ok((analysis.tools[0]?.bytes ?? 0) > (analysis.tools[0]?.chars ?? 0));
  assert.equal(analysis.tools[0]?.estTokens, Math.ceil(serialized.length / 4));
  assert.equal(analysis.totalEstTokens, analysis.tools[0]?.estTokens);
  assert.equal(analysis.totalBytes, analysis.tools[0]?.bytes);
});

test("detects duplicate names and descriptions", () => {
  const analysis = analyzeTools([
    { name: "alpha", description: "same job" },
    { name: "alpha", description: "other" },
    { name: "beta", description: "same job" },
    { name: "gamma", description: "" },
    { name: "delta" },
  ]);
  const nameDup = analysis.duplicates.find((group) => group.kind === "name");
  const descDup = analysis.duplicates.find((group) => group.kind === "description");
  assert.deepEqual(nameDup?.tools, ["alpha", "alpha"]);
  assert.equal(descDup?.value, "same job");
  assert.deepEqual(descDup?.tools, ["alpha", "beta"]);
});

test("bloated threshold is strictly greater than 500 estimated tokens", () => {
  const make = (description: string) => ({ name: "t", description, inputSchema: { type: "object" } });
  let description = "";
  while (analyzeTools([make(description)]).tools[0]!.estTokens <= BLOAT_TOKEN_THRESHOLD) {
    description += "abcd";
  }
  const bloated = analyzeTools([make(description)]).tools[0]!;
  assert.ok(bloated.estTokens > BLOAT_TOKEN_THRESHOLD);

  let atLimit = description;
  while (analyzeTools([make(atLimit)]).tools[0]!.estTokens > BLOAT_TOKEN_THRESHOLD) {
    atLimit = atLimit.slice(0, -1);
  }
  assert.equal(analyzeTools([make(atLimit)]).tools[0]!.estTokens, BLOAT_TOKEN_THRESHOLD);
});

test("skips tools without a name and masks secrets in duplicate previews", () => {
  const secret = `ghp_${"a".repeat(32)}9f2a`;
  const analysis = analyzeTools([
    { description: "no name" },
    { name: "one", description: `uses ${secret}` },
    { name: "two", description: `uses ${secret}` },
  ]);
  assert.deepEqual(
    analysis.tools.map((tool) => tool.name),
    ["one", "two"],
  );
  const dup = analysis.duplicates.find((group) => group.kind === "description");
  assert.ok(dup);
  assert.equal(dup.value.includes(secret), false);
  assert.match(dup.value, /REDACTED:github_token/);
});
