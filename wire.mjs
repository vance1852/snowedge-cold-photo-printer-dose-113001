// 合成报文接入：fixtures/wire.json 是两次 TCP 连接的分片（十六进制），
// 拼接后为 UTF-8 换行分隔 JSON（NDJSON），分片边界没有消息含义。
//
// 本模块提供：
//   * NDJSONFramer：跨 chunk 的行帧重组（分片可切断任意字节/消息）；
//   * parseWireFixture：把 wire.json 解码为按连接分组的信封；
//   * collectWireOverLoopback：按 wire.test 的回环方式用真实 TCP 重放，
//     客户端用 framer 收齐全部信封，证明读取入口接的是实流而非仅读文件。

import { createServer, connect } from 'node:net';
import { once } from 'node:events';

/**
 * 增量 NDJSON 分帧器。push(chunk) 返回本次完整解析出的消息数组；
 * 残留半行留在缓冲区，等下一个 chunk。
 */
export class NDJSONFramer {
  constructor() {
    this.buffer = '';
    this._decoder = new TextDecoder('utf-8');
  }

  push(chunk) {
    const text = typeof chunk === 'string' ? chunk : this._decoder.decode(chunk, { stream: true });
    this.buffer += text;
    const messages = [];
    let nl;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line) messages.push(JSON.parse(line));
    }
    return messages;
  }

  /** 流结束时调用，处理没有结尾换行的最后一条消息。 */
  end() {
    const rest = this.buffer.trim();
    this.buffer = '';
    return rest ? [JSON.parse(rest)] : [];
  }
}

/** 把 wire.json（hex 分片二维数组）解码为每个连接的原始 NDJSON 文本。 */
export function decodeWireSessions(wireFixture) {
  return wireFixture.map((chunks, sessionIndex) => {
    const hex = chunks.join('');
    const raw = Buffer.from(hex, 'hex').toString('utf8');
    const lines = raw.split('\n').map(l => l.trim()).filter(Boolean);
    const envelopes = lines.map(line => JSON.parse(line));
    return { sessionIndex, raw, envelopes };
  });
}

/** 从 wire 信封中取出业务记录（envelope.record），保持跨连接顺序。 */
export function wireRecords(wireFixture) {
  return decodeWireSessions(wireFixture).flatMap(s => s.envelopes.map(e => e.record));
}

/**
 * 在回环地址上按 fixtures/wire.json 的分片重放两次连接，
 * 并用 NDJSONFramer 作为真实 TCP 客户端收齐信封。
 *
 * @returns {Promise<Array<{sessionIndex:number, envelopes:Array, bytes:string}>>}
 */
export async function collectWireOverLoopback(wireFixture, { host = '127.0.0.1' } = {}) {
  const sessions = decodeWireSessions(wireFixture);
  let sessionIndex = 0;
  const server = createServer(socket => {
    const chunks = wireFixture[sessionIndex++];
    for (const chunk of chunks) socket.write(Buffer.from(chunk, 'hex'));
    socket.end();
  });
  server.listen({ host, port: 0 });
  await once(server, 'listening');

  const collected = [];
  try {
    const { port } = server.address();
    for (const session of sessions) {
      const framer = new NDJSONFramer();
      const envelopes = [];
      const observed = [];
      await new Promise((resolve, reject) => {
        const client = connect({ host, port });
        client.on('data', chunk => {
          observed.push(chunk);
          envelopes.push(...framer.push(chunk));
        });
        client.on('end', () => {
          envelopes.push(...framer.end());
          resolve();
        });
        client.on('error', reject);
      });
      const bytes = Buffer.concat(observed).toString('hex');
      collected.push({
        sessionIndex: session.sessionIndex,
        envelopes,
        bytes,
        expectedHex: wireFixture[session.sessionIndex].join(''),
      });
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
  }

  if (sessionIndex !== sessions.length) {
    throw new Error(`回环重放连接数不符：实际 ${sessionIndex}，期望 ${sessions.length}`);
  }
  for (const got of collected) {
    if (got.bytes !== got.expectedHex) {
      throw new Error(`会话 ${got.sessionIndex} 回环字节与 wire.json 不一致`);
    }
  }
  return collected;
}

/**
 * 通用 TCP NDJSON 读取：连接 host/port，逐 chunk 分帧，
 * 返回所有信封（适用于真实打印终端代理，而不只是夹具重放）。
 */
export async function readWireStream({ host, port, signal } = {}) {
  const framer = new NDJSONFramer();
  const envelopes = [];
  const socket = connect({ host, port });
  if (signal) signal.addEventListener('abort', () => socket.destroy(), { once: true });
  try {
    for await (const chunk of socket) {
      envelopes.push(...framer.push(chunk));
    }
    envelopes.push(...framer.end());
  } finally {
    socket.destroy();
  }
  return envelopes;
}
