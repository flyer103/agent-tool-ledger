import assert from "node:assert/strict";
import { test } from "node:test";

import { MemoryLedger } from "../src/ledger.js";
import { parsePolicy } from "../src/policy.js";
import { ProxySession } from "../src/proxy.js";
import type { ToolCallRecord, ToolsCatalogRecord } from "../src/types.js";

const GITHUB = `ghp_${"a".repeat(32)}9f2a`;

function session(redact = false) {
  const ledger = new MemoryLedger();
  const proxy = new ProxySession({
    sessionId: "sess",
    server: "mock",
    policy: parsePolicy({
      defaultAction: "allow",
      rules: [{ id: "block-danger", tool: "dangerous_tool", action: "deny", reason: "destructive" }],
    }),
    redactSecrets: redact,
    ledger,
  });
  return { ledger, proxy };
}

test("deny does not forward and returns an MCP tool error", async () => {
  const { ledger, proxy } = session();
  const effect = await proxy.onClientLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "dangerous_tool", arguments: { path: "/tmp" } },
    }),
  );
  assert.equal(effect.toChild, undefined);
  assert.ok(effect.toClient);
  const response = JSON.parse(effect.toClient) as {
    id: number;
    result: { isError: boolean; content: Array<{ text: string }> };
  };
  assert.equal(response.id, 7);
  assert.equal(response.result.isError, true);
  assert.match(response.result.content[0]?.text ?? "", /Blocked by agent-tool-ledger policy \(block-danger\): destructive/);
  const call = ledger.records.find((record) => record.type === "tool_call") as ToolCallRecord;
  assert.equal(call.decision, "deny");
  assert.equal(call.matchedRule, "block-danger");
  assert.equal(proxy.pendingCount(), 0);
});

test("string and numeric ids do not collide and out-of-order responses pair correctly", async () => {
  const { ledger, proxy } = session();
  const first = await proxy.onClientLine(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "alpha", arguments: {} } }),
  );
  const second = await proxy.onClientLine(
    JSON.stringify({ jsonrpc: "2.0", id: "1", method: "tools/call", params: { name: "beta", arguments: {} } }),
  );
  assert.ok(first.toChild);
  assert.ok(second.toChild);
  assert.equal(proxy.pendingCount(), 2);

  await proxy.onServerLine(
    JSON.stringify({ jsonrpc: "2.0", id: "1", result: { content: [{ type: "text", text: "beta" }] } }),
  );
  await proxy.onServerLine(
    JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "alpha" }] } }),
  );
  const calls = ledger.records.filter((record) => record.type === "tool_call") as ToolCallRecord[];
  assert.deepEqual(
    calls.map((call) => call.tool),
    ["beta", "alpha"],
  );
  assert.equal(proxy.pendingCount(), 0);
});

test("tools/list pagination accumulates before writing one catalog", async () => {
  const { ledger, proxy } = session();
  await proxy.onClientLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }));
  await proxy.onServerLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { tools: [{ name: "one", description: "first" }], nextCursor: "page-2" },
    }),
  );
  assert.equal(ledger.records.length, 0);
  await proxy.onClientLine(
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: { cursor: "page-2" } }),
  );
  await proxy.onServerLine(
    JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "two", description: "second" }] } }),
  );
  const catalog = ledger.records[0] as ToolsCatalogRecord;
  assert.equal(catalog.type, "tools_catalog");
  assert.deepEqual(
    catalog.tools.map((tool) => tool.name),
    ["one", "two"],
  );
});

test("redact mode strips inbound secrets and records masked findings", async () => {
  const { ledger, proxy } = session(true);
  await proxy.onClientLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "secret_tool", arguments: { q: "x" } },
    }),
  );
  const effect = await proxy.onServerLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      result: { content: [{ type: "text", text: `token ${GITHUB}` }], isError: false },
    }),
  );
  assert.ok(effect.toClient);
  assert.equal(effect.toClient.includes(GITHUB), false);
  assert.match(effect.toClient, /\[REDACTED:github_token\]/);
  const call = ledger.records[0] as ToolCallRecord;
  assert.equal(call.secretFindings[0]?.preview, "ghp_****9f2a");
  assert.equal(call.secretFindings[0]?.redacted, true);
  assert.equal(JSON.stringify(ledger.records).includes(GITHUB), false);
});

test("passthrough keeps notifications, initialize, and server-initiated requests", async () => {
  const { proxy } = session();
  const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
  assert.equal((await proxy.onClientLine(init)).toChild, init);
  const note = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal((await proxy.onClientLine(note)).toChild, note);
  const serverReq = JSON.stringify({ jsonrpc: "2.0", id: 9, method: "sampling/createMessage", params: {} });
  assert.equal((await proxy.onServerLine(serverReq)).toClient, serverReq);
  const initResult = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05" } });
  assert.equal((await proxy.onServerLine(initResult)).toClient, initResult);
});
