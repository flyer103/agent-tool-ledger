import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ARG_PREVIEW_MAX_CHARS,
  detectSecrets,
  inspectValue,
  matchedArgPreview,
  redactText,
  redactValue,
} from "../src/secrets.js";

// Assemble credential-shaped fixtures at runtime so the repository never stores a contiguous secret.
const GITHUB = `ghp_${"a".repeat(32)}9f2a`;
const AWS = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
const OPENAI = `sk-proj-${"b".repeat(12)}9${"c".repeat(20)}`;
const ANTHROPIC = `sk-ant-api03-${"d".repeat(12)}8${"e".repeat(24)}`;
const SLACK = ["xoxb", "123456789012", "123456789012", "abcdefghijklmnopqrstuvwx"].join("-");
const STRIPE = `sk_live_${"f".repeat(24)}`;
const STRIPE_RK = `rk_live_${"g".repeat(24)}`;
const PEM = [
  ["-----BEGIN", "PRIVATE KEY-----"].join(" "),
  "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7",
  ["-----END", "PRIVATE KEY-----"].join(" "),
].join("\n");
const JWT = [
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
  "eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ",
  "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
].join(".");
const BEARER = ["Bearer", "abcdefghijklmnopqrstuvwx1234"].join(" ");
const ASSIGNED = ["api_key=", '"', "zk9f2aQQlmno7788pqrst", '"'].join("");

function ids(text: string): string[] {
  return detectSecrets(text).map((hit) => hit.ruleId);
}

test("detects common credential formats and masks previews", () => {
  assert.deepEqual(ids(GITHUB), ["github_token"]);
  assert.equal(detectSecrets(GITHUB)[0]?.preview, "ghp_****9f2a");

  assert.deepEqual(ids(AWS), ["aws_access_key_id"]);
  assert.equal(detectSecrets(AWS)[0]?.preview, "AKIA****MPLE");

  assert.deepEqual(ids(OPENAI), ["openai_api_key"]);
  assert.ok(detectSecrets(OPENAI)[0]?.preview.startsWith("sk-proj-****"));

  assert.deepEqual(ids(ANTHROPIC), ["anthropic_api_key"]);
  assert.ok(detectSecrets(ANTHROPIC)[0]?.preview.startsWith("sk-ant-****"));

  assert.deepEqual(ids(SLACK), ["slack_token"]);
  assert.deepEqual(ids(STRIPE), ["stripe_secret_key"]);
  assert.deepEqual(ids(STRIPE_RK), ["stripe_secret_key"]);
  assert.deepEqual(ids(PEM), ["pem_private_key"]);
  assert.equal(detectSecrets(PEM)[0]?.preview, `${["-----BEGIN", "PRIVATE KEY-----"].join(" ")}…`);
  assert.deepEqual(ids(JWT), ["jwt"]);
  assert.deepEqual(ids(BEARER), ["bearer_token"]);
  assert.deepEqual(ids(ASSIGNED), ["assigned_secret"]);
  assert.equal(detectSecrets(ASSIGNED)[0]?.secret, "zk9f2aQQlmno7788pqrst");
});

test("github pat, gho, and ghs tokens are detected", () => {
  const pat = `github_pat_${"A".repeat(22)}_${"B".repeat(20)}`;
  const gho = `gho_${"c".repeat(36)}`;
  const ghs = `ghs_${"d".repeat(36)}`;
  assert.deepEqual(ids(pat), ["github_token"]);
  assert.ok(detectSecrets(pat)[0]?.preview.startsWith("github_pat_****"));
  assert.deepEqual(ids(gho), ["github_token"]);
  assert.deepEqual(ids(ghs), ["github_token"]);
});

test("low false positives on ordinary text and placeholders", () => {
  const benign = [
    "The AWS docs mention the AKIA prefix but this sentence has no key.",
    "export const prefix = 'ghp_'",
    "sk-ant is only a prefix",
    "sk-test",
    "sk-this-is-a-long-phrase-without-a-token",
    "api_key=example",
    "api_key=your_api_key_here",
    "api_key=changeme",
    "password=hunter2",
    "xox is not a token",
    ["-----BEGIN", "PUBLIC KEY-----"].join(" "),
    "the description of a normal tool that reads files from disk",
    "AKIA1234",
    "sk_live_short",
    "Bearer token",
    "ghp_too_short",
  ];
  for (const text of benign) {
    assert.deepEqual(ids(text), [], text);
  }
});

test("redaction replaces secrets and masked previews are not themselves secrets", () => {
  const redacted = redactText(`token=${GITHUB} and ${AWS}`);
  assert.equal(redacted.changed, true);
  assert.equal(redacted.text.includes(GITHUB), false);
  assert.equal(redacted.text.includes(AWS), false);
  assert.match(redacted.text, /\[REDACTED:github_token\]/);
  assert.match(redacted.text, /\[REDACTED:aws_access_key_id\]/);
  for (const hit of detectSecrets(GITHUB)) {
    assert.deepEqual(detectSecrets(hit.preview), []);
  }
  assert.deepEqual(detectSecrets(`${["-----BEGIN", "PRIVATE KEY-----"].join(" ")}…`), []);
});

test("matchedArgPreview masks secrets, collapses whitespace, and truncates", () => {
  const preview = matchedArgPreview({ command: `echo   ${GITHUB}\nnext` });
  assert.equal(preview.includes(GITHUB), false);
  assert.match(preview, /ghp_\*\*\*\*9f2a/);
  assert.equal(preview.includes("\n"), false);
  assert.equal(preview.includes("   "), false);
  assert.match(preview, /echo ghp_\*\*\*\*9f2a\\nnext/);

  const long = matchedArgPreview({ command: "x".repeat(400) });
  assert.equal(long.length, ARG_PREVIEW_MAX_CHARS);
  assert.equal(long.endsWith("..."), true);
});

test("inspectValue walks nested tool arguments and results", () => {
  const findings = inspectValue({
    content: [{ type: "text", text: `leaked ${GITHUB}` }],
    nested: { key: AWS },
  });
  assert.deepEqual(
    findings.map((finding) => finding.ruleId).sort(),
    ["aws_access_key_id", "github_token"],
  );
  const redacted = redactValue({ text: `leaked ${GITHUB}` });
  assert.equal(redacted.changed, true);
  assert.equal(JSON.stringify(redacted.value).includes(GITHUB), false);
});
