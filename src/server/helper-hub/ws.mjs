// Minimal RFC 6455 WebSocket server side, no dependencies (Relay uses none either).
// Text frames only. Client frames must be masked. Fragmented messages are joined up to maxMessage.

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export function acceptUpgrade(req, socket, head, { maxMessage = 256 * 1024 } = {}) {
  const key = req.headers['sec-websocket-key'];
  if (req.headers.upgrade?.toLowerCase() !== 'websocket' || !key || req.headers['sec-websocket-version'] !== '13') {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return null;
  }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  return new ServerSocket(socket, head, maxMessage);
}

export class ServerSocket extends EventEmitter {
  constructor(socket, head, maxMessage) {
    super();
    this.socket = socket;
    this.maxMessage = maxMessage;
    this.buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    this.parts = [];
    this.partsLen = 0;
    this.maxBuffered = maxMessage + 16;   // unparsed input never exceeds one frame
    this.maxFragments = 64;
    this.maxOutgoing = 4 * 1024 * 1024;
    this.closed = false;
    this.remoteAddress = socket.remoteAddress;
    socket.on('data', (d) => {
      this.buf = Buffer.concat([this.buf, d]);
      this._parse();
      if (!this.closed && this.buf.length > this.maxBuffered) this.close(1009, 'too big');
    });
    socket.on('close', () => this._closed('socket closed'));
    socket.on('error', () => this._closed('socket error'));
    if (this.buf.length) setImmediate(() => this._parse());
  }

  _parse() {
    while (!this.closed && this.buf.length >= 2) {
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0, op = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
      if (b0 & 0x70) return this.close(1002, 'rsv');
      if (!masked) return this.close(1002, 'unmasked');
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(this.maxMessage)) return this.close(1009, 'too big');
        len = Number(big); off = 10;
      }
      if (len > this.maxMessage) return this.close(1009, 'too big');
      if (this.buf.length < off + 4 + len) return;
      const mask = this.buf.subarray(off, off + 4);
      const payload = Buffer.from(this.buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buf = this.buf.subarray(off + 4 + len);
      if (op >= 0x8) {
        if (!fin || len > 125) return this.close(1002, 'bad control');
        if (op === 0x8) return this.close(1000, 'bye');
        if (op === 0x9) this._send(0xA, payload);
        if (op === 0xA) this.emit('pong');
        continue;
      }
      if (op === 0x2) return this.close(1003, 'binary');
      if (op === 0x1) { if (this.parts.length) return this.close(1002, 'interleaved'); }
      else if (op === 0x0) { if (!this.parts.length) return this.close(1002, 'stray continuation'); }
      else return this.close(1002, 'opcode');
      this.parts.push(payload);
      this.partsLen += payload.length;
      if (this.parts.length > this.maxFragments) return this.close(1009, 'too many fragments');
      if (this.partsLen > this.maxMessage) return this.close(1009, 'too big');
      if (fin) {
        const msg = Buffer.concat(this.parts);
        this.parts = []; this.partsLen = 0;
        let text;
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(msg); } catch { return this.close(1007, 'utf8'); }
        this.emit('message', text);
      }
    }
  }

  _send(op, payload) {
    if (this.closed) return;
    const len = payload.length;
    let header;
    if (len < 126) header = Buffer.from([0x80 | op, len]);
    else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | op; header[1] = 126; header.writeUInt16BE(len, 2); }
    else { header = Buffer.alloc(10); header[0] = 0x80 | op; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
    // A peer that does not read its answers is dropped before Relay's memory fills.
    if (this.socket.writableLength + header.length + payload.length > this.maxOutgoing) { this.closed = true; this.socket.destroy(); this.emit('close', 'slow reader'); return; }
    this.socket.write(Buffer.concat([header, payload]));
  }

  send(text) { this._send(0x1, Buffer.from(text, 'utf8')); }
  ping() { this._send(0x9, Buffer.alloc(0)); }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const r = Buffer.from(reason.slice(0, 120), 'utf8');
    const p = Buffer.alloc(2 + r.length); p.writeUInt16BE(code, 0); r.copy(p, 2);
    this._send(0x8, p);
    this.socket.end();
    this._closed(reason);
  }

  _closed(why) {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    this.emit('close', why);
  }
}
