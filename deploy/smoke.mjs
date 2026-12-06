#!/usr/bin/env node
// 零依赖 WebSocket 冒烟：连上 relay，发 room.create，收到 room.created 即成功。
// 用法: node deploy/smoke.mjs ws(s)://host[:port][/path] --origin https://host
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
const url = args[0];
const originIndex = args.indexOf('--origin');
const origin = originIndex >= 0 ? args[originIndex + 1] : '';
if (!url || !/^wss?:\/\//.test(url)) {
  console.error('usage: node deploy/smoke.mjs ws(s)://host[:port][/path] --origin https://host');
  process.exit(2);
}

const target = new URL(url);
const key = crypto.randomBytes(16).toString('base64');
const expectedAccept = crypto
  .createHash('sha1')
  .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
  .digest('base64');

const headers = {
  Connection: 'Upgrade',
  Upgrade: 'websocket',
  'Sec-WebSocket-Version': '13',
  'Sec-WebSocket-Key': key,
};
if (origin) headers.Origin = origin;

let socket;
let finished = false;
const timer = setTimeout(() => finish(1, 'smoke: timeout'), 10_000);

function finish(code, message) {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  if (message) console.error(message);
  try { socket?.destroy(); } catch { /* ignore */ }
  process.exit(code);
}

function sendFrame(opcode, payload) {
  if (!socket) return;
  const mask = crypto.randomBytes(4);
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  const masked = Buffer.alloc(length);
  for (let i = 0; i < length; i++) masked[i] = payload[i] ^ mask[i & 3];
  socket.write(Buffer.concat([header, mask, masked]));
}

function sendText(text) {
  sendFrame(0x1, Buffer.from(text));
}

function consume(buffer) {
  while (buffer.length >= 2) {
    const opcode = buffer[0] & 0x0f;
    const masked = (buffer[1] & 0x80) !== 0;
    let length = buffer[1] & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buffer.length < 4) return buffer;
      length = buffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (buffer.length < 10) return buffer;
      length = Number(buffer.readBigUInt64BE(2));
      offset = 10;
    }
    if (masked) offset += 4;
    if (buffer.length < offset + length) return buffer;
    const payload = buffer.subarray(offset, offset + length);
    buffer = buffer.subarray(offset + length);

    if (opcode === 0x1) {
      const text = payload.toString('utf8');
      if (text.includes('"room.created"')) {
        finish(0);
        return Buffer.alloc(0);
      }
      if (text.includes('"type":"error"')) {
        finish(1, `smoke: relay error: ${text.slice(0, 200)}`);
        return Buffer.alloc(0);
      }
    } else if (opcode === 0x8) {
      finish(1, 'smoke: relay closed before room.created');
      return Buffer.alloc(0);
    } else if (opcode === 0x9) {
      sendFrame(0xa, payload);
    }
  }
  return buffer;
}

const request = (target.protocol === 'wss:' ? https : http).request({
  hostname: target.hostname,
  port: target.port || (target.protocol === 'wss:' ? 443 : 80),
  path: `${target.pathname}${target.search}`,
  method: 'GET',
  headers,
});

request.on('upgrade', (res, upgradedSocket, head) => {
  socket = upgradedSocket;
  if (res.headers['sec-websocket-accept'] !== expectedAccept) {
    finish(1, 'smoke: bad Sec-WebSocket-Accept');
    return;
  }
  let buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
  socket.on('data', (chunk) => { buffer = consume(Buffer.concat([buffer, chunk])); });
  socket.on('error', (error) => finish(1, `smoke: socket error: ${error.message}`));
  socket.on('close', () => finish(1, 'smoke: closed before room.created'));
  // 服务器协议已升到 v2；建房必须带席位名单（空房间也合法）。
  sendText(JSON.stringify({ v: 2, type: 'room.create', requestId: 'smoke', payload: { seats: [] } }));
  if (buffer.length) buffer = consume(buffer);
});

request.on('response', (res) => {
  res.resume();
  finish(1, `smoke: handshake rejected (HTTP ${res.statusCode})`);
});
request.on('error', (error) => finish(1, `smoke: request error: ${error.message}`));
request.end();
