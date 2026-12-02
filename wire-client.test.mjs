import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { NDJSONFramer, decodeWireSessions, collectWireOverLoopback, readWireStream } from './wire.mjs';
import { createServer, connect } from 'node:net';
import { once } from 'node:events';

const wireFixture = JSON.parse(await readFile(new URL('./fixtures/wire.json', import.meta.url), 'utf8'));

test('NDJSONFramer 能在任意字节分片边界重组消息（含切断 JSON 与多消息拼接）', () => {
  const framer = new NDJSONFramer();
  const allHex = wireFixture[0].join('');
  const bytes = Buffer.from(allHex, 'hex');
  const got = [];
  // 按 7 字节随机-ish 固定步长切分，刻意切断多字节/消息边界。
  for (let i = 0; i < bytes.length; i += 7) {
    got.push(...framer.push(bytes.subarray(i, i + 7)));
  }
  got.push(...framer.end());
  assert.equal(got.length, 3);
  assert.equal(got[0].channel, 'events');
  assert.equal(got[0].session, 'P');
  assert.equal(got[0].record.kind, 'queue');
  assert.equal(got[2].record.kind, 'cancel-ack');
});

test('decodeWireSessions 解出两次连接共 6 条信封且顺序与 records.events 对应', () => {
  const sessions = decodeWireSessions(wireFixture);
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0].envelopes.length, 3);
  assert.equal(sessions[1].envelopes.length, 3);
  const kinds = sessions.flatMap(s => s.envelopes.map(e => e.record.kind));
  assert.deepEqual(kinds, ['queue', 'feed', 'cancel-ack', 'cal-strip', 'cut', 'restart']);
  assert.deepEqual(sessions[1].envelopes[0].session, 'Q');
  assert.equal(sessions[1].envelopes[1].record.device, 'P'); // 第二路带来 P 的 cut
});

test('collectWireOverLoopback 经真实 TCP 重放并由分帧客户端收齐，字节逐会话一致', async () => {
  const collected = await collectWireOverLoopback(wireFixture);
  assert.equal(collected.length, 2);
  assert.equal(collected.every(s => s.bytes === s.expectedHex), true);
  const records = collected.flatMap(s => s.envelopes.map(e => e.record));
  assert.equal(records.length, 6);
  assert.equal(records[1].heat, 9);
  assert.deepEqual(records[4].rows, [0, 4]);
  assert.equal(records[4].received, 7);
});

test('readWireStream 可连接任意回环 NDJSON 服务并收报', async () => {
  const lines = [
    JSON.stringify({ channel: 'events', session: 'T', record: { kind: 'cal-strip', device: 'Q', printable: [7, 6] } }),
    JSON.stringify({ channel: 'events', session: 'T', record: { kind: 'restart', device: 'P', at: 9 } }),
  ].join('\n') + '\n';
  const server = createServer(socket => {
    // 故意拆成两半写入并延迟第二片，验证客户端分帧与半行缓冲。
    const buf = Buffer.from(lines, 'utf8');
    socket.write(buf.subarray(0, 20));
    setTimeout(() => {
      socket.write(buf.subarray(20));
      socket.end();
    }, 10);
  });
  server.listen({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  try {
    const { port } = server.address();
    const envelopes = await readWireStream({ host: '127.0.0.1', port });
    assert.equal(envelopes.length, 2);
    assert.equal(envelopes[0].record.printable[1], 6);
    assert.equal(envelopes[1].record.at, 9);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('裸 TCP 客户端对照：夹具 relay 的分片字节可被原样拼接', async () => {
  let index = 0;
  const relay = createServer(socket => {
    const chunks = wireFixture[index++];
    for (const chunk of chunks) socket.write(Buffer.from(chunk, 'hex'));
    socket.end();
  });
  relay.listen({ host: '127.0.0.1', port: 0 });
  await once(relay, 'listening');
  try {
    const { port } = relay.address();
    for (const chunks of wireFixture) {
      const observed = [];
      const client = connect({ host: '127.0.0.1', port });
      for await (const buffer of client) observed.push(buffer);
      assert.equal(Buffer.concat(observed).toString('hex'), chunks.join(''));
    }
    assert.equal(index, wireFixture.length);
  } finally {
    relay.close();
    await once(relay, 'close');
  }
});
