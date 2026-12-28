import { appendFileSync } from 'node:fs';

const framing = process.env.MOCK_FRAMING === 'content-length' ? 'content-length' : 'ndjson';
const seenFile = process.env.MOCK_SEEN_FILE;

const leakText = [
  'aws AKIAIOSFODNN7EXAMPLE',
  'github ghp_abcdefghijklmnopqrstuvwxyz0123456789',
  'openai sk-proj-abcdefghijklmnopqrstuvwxyz123456',
  'anthropic sk-ant-abcdefghijklmnopqrstuvwxyz',
  'xai xai-abcdefghijklmnopqrstuvwxyz123456',
  'aws_secret_access_key=abcdefghijklmnopqrstuvwxyz0123456789ABCD',
  'api_key=correcthorsebatterystaple',
  'Authorization: Bearer abcdefghijklmnop',
  'jwt eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
  '-----BEGIN PRIVATE KEY-----\nMIIEsecret\n-----END PRIVATE KEY-----',
].join('\n');

const tools = [
  {
    name: 'echo',
    description: 'Echo text',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  },
  {
    name: 'danger',
    description: 'Dangerous',
    inputSchema: { type: 'object', properties: { note: { type: 'string' } } },
  },
  {
    name: 'leak',
    description: 'Returns secret-looking text',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'ship_it',
    description: 'Needs confirmation',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'verbose_unused',
    description: 'V'.repeat(4000),
    inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
  },
  {
    name: 'quiet_unused',
    description: 'Short and unused',
    inputSchema: { type: 'object', properties: {} },
  },
];

let buffer = Buffer.alloc(0);

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  try {
    for (const json of takeMessages()) handle(JSON.parse(json));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`mock error: ${message}\n`);
  }
});

process.stdin.on('end', () => {
  process.exit(0);
});

function takeMessages() {
  const messages = [];
  while (true) {
    if (framing === 'ndjson') {
      const newline = buffer.indexOf(0x0a);
      if (newline === -1) break;
      let line = buffer.subarray(0, newline).toString('utf8');
      buffer = buffer.subarray(newline + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.trim() === '') continue;
      messages.push(line);
      continue;
    }
    const crlf = buffer.indexOf('\r\n\r\n');
    const lf = buffer.indexOf('\n\n');
    let headerEnd = -1;
    let separator = 0;
    if (crlf !== -1 && (lf === -1 || crlf < lf)) {
      headerEnd = crlf;
      separator = 4;
    } else if (lf !== -1) {
      headerEnd = lf;
      separator = 2;
    } else {
      break;
    }
    const header = buffer.subarray(0, headerEnd).toString('utf8');
    const match = /content-length:\s*(\d+)/i.exec(header);
    if (!match) throw new Error('missing Content-Length');
    const length = Number(match[1]);
    const start = headerEnd + separator;
    if (buffer.length < start + length) break;
    messages.push(buffer.subarray(start, start + length).toString('utf8'));
    buffer = buffer.subarray(start + length);
  }
  return messages;
}

function handle(message) {
  if (!message || typeof message !== 'object') return;
  if (typeof message.method === 'string' && (message.id === undefined || message.id === null))
    return;
  if (message.method === 'initialize') {
    reply(message.id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'mock', version: '0.0.1' },
    });
    return;
  }
  if (message.method === 'tools/list') {
    reply(message.id, { tools });
    return;
  }
  if (message.method === 'tools/call') {
    const name = message.params?.name;
    if (seenFile && typeof name === 'string') appendFileSync(seenFile, `${name}\n`);
    if (name === 'echo') {
      const text = message.params?.arguments?.text;
      reply(message.id, {
        content: [{ type: 'text', text: typeof text === 'string' ? text : '' }],
      });
      return;
    }
    if (name === 'leak') {
      reply(message.id, { content: [{ type: 'text', text: leakText }] });
      return;
    }
    if (name === 'ship_it') {
      reply(message.id, { content: [{ type: 'text', text: 'shipped' }] });
      return;
    }
    if (name === 'danger') {
      reply(message.id, { content: [{ type: 'text', text: 'should-not-run' }] });
      return;
    }
    replyError(message.id, -32602, `unknown tool ${String(name)}`);
    return;
  }
  if (typeof message.method === 'string') {
    replyError(message.id, -32601, `method not found: ${message.method}`);
  }
}

function reply(id, result) {
  write({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
  write({ jsonrpc: '2.0', id, error: { code, message } });
}

function write(message) {
  const json = JSON.stringify(message);
  if (framing === 'ndjson') {
    process.stdout.write(`${json}\n`);
    return;
  }
  const body = Buffer.from(json, 'utf8');
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}
