import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { safeArgumentKeys, scanString, scanValue } from '../src/domain/secrets.js';

const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE';
const AWS_TEMP = 'ASIAIOSFODNN7EXAMPLE';
const GITHUB = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
const GITHUB_PAT = `github_pat_${'a'.repeat(22)}`;
const OPENAI = 'sk-proj-abcdefghijklmnopqrstuvwxyz123456';
const ANTHROPIC = 'sk-ant-abcdefghijklmnopqrstuvwxyz';
const XAI = 'xai-abcdefghijklmnopqrstuvwxyz123456';
const JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
const AWS_SECRET = 'abcdefghijklmnopqrstuvwxyz0123456789ABCD';
const PEM = '-----BEGIN PRIVATE KEY-----\nMIIEsecret\n-----END PRIVATE KEY-----';

describe('secret detection and redaction', () => {
  it('classifies common credential patterns', () => {
    const samples: Array<{ text: string; type: string }> = [
      { text: `key ${AWS_KEY}`, type: 'aws_access_key_id' },
      { text: `tmp ${AWS_TEMP}`, type: 'aws_access_key_id' },
      { text: `gh ${GITHUB}`, type: 'github_token' },
      { text: GITHUB_PAT, type: 'github_token' },
      { text: OPENAI, type: 'openai_api_key' },
      { text: ANTHROPIC, type: 'anthropic_api_key' },
      { text: XAI, type: 'xai_api_key' },
      { text: `Authorization: Bearer abcdefghijklmnop`, type: 'bearer_token' },
      { text: JWT, type: 'jwt' },
      { text: `aws_secret_access_key=${AWS_SECRET}`, type: 'aws_secret_access_key' },
      { text: 'api_key=correcthorsebatterystaple', type: 'generic_secret' },
      { text: PEM, type: 'private_key' },
    ];
    for (const sample of samples) {
      const scanned = scanString(sample.text, true);
      assert.equal(
        scanned.findings.some((finding) => finding.type === sample.type),
        true,
        sample.type,
      );
      assert.equal(scanned.text.includes(sample.text), false);
      assert.match(scanned.text, new RegExp(`\\[REDACTED:${sample.type}\\]`));
      assert.equal(scanString(scanned.text, false).findings.length, 0);
    }
  });

  it('counts repeated secrets and ignores ordinary prose', () => {
    const scanned = scanString(`${AWS_KEY} and ${AWS_KEY}`, false);
    assert.equal(
      scanned.findings.find((finding) => finding.type === 'aws_access_key_id')?.count,
      2,
    );
    assert.equal(scanned.changed, false);
    assert.equal(scanned.text, `${AWS_KEY} and ${AWS_KEY}`);
    assert.deepEqual(scanString('the token is not a secret', false).findings, []);
    assert.deepEqual(scanString('token=short', false).findings, []);
    assert.deepEqual(scanString('enter your password to continue', false).findings, []);
  });

  it('prefers the anthropic prefix over the openai prefix and counts one private key', () => {
    const anthropic = scanString(ANTHROPIC, true);
    assert.deepEqual(
      anthropic.findings.map((finding) => finding.type),
      ['anthropic_api_key'],
    );
    const pem = scanString(PEM, true);
    assert.equal(pem.findings.length, 1);
    assert.equal(pem.findings[0]?.count, 1);
    assert.equal(
      scanString('-----BEGIN RSA PRIVATE KEY-----', false).findings[0]?.type,
      'private_key',
    );
  });

  it('redacts nested values and secret-looking argument keys', () => {
    const scanned = scanValue({ outer: { note: `see ${GITHUB}` } }, true);
    assert.equal(JSON.stringify(scanned.value).includes(GITHUB), false);
    assert.equal(scanned.findings.find((finding) => finding.type === 'github_token')?.count, 1);
    const keys = safeArgumentKeys({ [AWS_KEY]: 'value', path: '/tmp' });
    assert.deepEqual(keys, ['[REDACTED:aws_access_key_id]', 'path']);
    assert.equal(JSON.stringify(keys).includes(AWS_KEY), false);
  });
});
