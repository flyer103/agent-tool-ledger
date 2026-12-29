import assert from "node:assert/strict";
import { test } from "node:test";

import { evaluatePolicy, globMatch, parsePolicy } from "../src/policy.js";

test("glob matches exact names and star patterns", () => {
  assert.equal(globMatch("read_file", "read_file"), true);
  assert.equal(globMatch("read_file", "read_files"), false);
  assert.equal(globMatch("fs_*", "fs_read"), true);
  assert.equal(globMatch("fs_*", "fs"), false);
  assert.equal(globMatch("*_delete", "file_delete"), true);
  assert.equal(globMatch("*_delete", "delete_file"), false);
  assert.equal(globMatch("a+b", "a+b"), true);
  assert.equal(globMatch("a+b", "aaab"), false);
  assert.equal(globMatch("tool?", "tool1"), true);
  assert.equal(globMatch("tool?", "tool12"), false);
});

test("policy matches exact, glob, argPatterns, and defaultAction", () => {
  const policy = parsePolicy({
    defaultAction: "allow",
    rules: [
      {
        id: "deny-fs-delete",
        server: "fs",
        tool: "*_delete",
        action: "deny",
        reason: "no deletes",
      },
      {
        id: "warn-env-path",
        tool: "read_file",
        argPatterns: ["\\.env"],
        action: "warn",
        reason: "env file",
      },
      {
        id: "deny-shell",
        server: "sh*",
        tool: "shell",
        argPatterns: ["rm -rf", "mkfs"],
        action: "deny",
        reason: "destructive",
      },
    ],
  });

  assert.deepEqual(
    evaluatePolicy(policy, { server: "fs", tool: "file_delete", arguments: { path: "/tmp/a" } }),
    { action: "deny", matchedRule: "deny-fs-delete", reason: "no deletes" },
  );
  assert.deepEqual(evaluatePolicy(policy, { server: "other", tool: "file_delete", arguments: {} }), {
    action: "allow",
  });
  assert.deepEqual(
    evaluatePolicy(policy, { server: "fs", tool: "read_file", arguments: { path: "/app/.env" } }),
    { action: "warn", matchedRule: "warn-env-path", reason: "env file" },
  );
  assert.deepEqual(evaluatePolicy(policy, { server: "fs", tool: "read_file", arguments: { path: "/app/readme" } }), {
    action: "allow",
  });
  assert.deepEqual(
    evaluatePolicy(policy, { server: "shell", tool: "shell", arguments: { cmd: "rm -rf /tmp/x" } }),
    { action: "deny", matchedRule: "deny-shell", reason: "destructive" },
  );
  assert.deepEqual(evaluatePolicy(policy, { server: "shell", tool: "shell", arguments: { cmd: "ls" } }), {
    action: "allow",
  });
});

test("first matching rule wins", () => {
  const policy = parsePolicy({
    defaultAction: "deny",
    rules: [
      { id: "allow-read", tool: "read_*", action: "allow", reason: "reads are fine" },
      { id: "deny-all", action: "deny", reason: "everything else" },
    ],
  });
  assert.equal(evaluatePolicy(policy, { server: "fs", tool: "read_file", arguments: {} }).matchedRule, "allow-read");
  assert.equal(evaluatePolicy(policy, { server: "fs", tool: "write_file", arguments: {} }).matchedRule, "deny-all");
});

test("default deny applies when no rule matches", () => {
  const policy = parsePolicy({ defaultAction: "deny", rules: [] });
  assert.deepEqual(evaluatePolicy(policy, { server: "fs", tool: "read_file", arguments: {} }), {
    action: "deny",
    matchedRule: "default",
    reason: "default policy is deny",
  });
});

test("unnamed rules get stable ids and invalid regexes fail at load", () => {
  const policy = parsePolicy({
    rules: [{ tool: "ping", action: "warn" }],
  });
  assert.equal(policy.rules[0]?.id, "rule[0]");
  assert.throws(() => parsePolicy({ rules: [{ tool: "x", action: "deny", argPatterns: ["("] }] }), /invalid argPattern/);
  assert.throws(() => parsePolicy({ defaultAction: "block" }), /defaultAction/);
});

test("ask, secretAction, and failClosed parse", () => {
  const policy = parsePolicy({
    defaultAction: "allow",
    secretAction: "deny",
    failClosed: true,
    rules: [{ id: "confirm", tool: "Write", action: "ask", reason: "confirm writes" }],
  });
  assert.equal(policy.secretAction, "deny");
  assert.equal(policy.failClosed, true);
  assert.equal(policy.recordMatchedArgs, false);
  assert.equal(evaluatePolicy(policy, { server: "claude-code", tool: "Write", arguments: {} }).action, "ask");
});

test("recordMatchedArgs parses as a boolean and defaults to false", () => {
  assert.equal(parsePolicy({ rules: [] }).recordMatchedArgs, false);
  assert.equal(parsePolicy({ recordMatchedArgs: true, rules: [] }).recordMatchedArgs, true);
  assert.throws(() => parsePolicy({ recordMatchedArgs: "yes", rules: [] }), /recordMatchedArgs must be a boolean/);
});
