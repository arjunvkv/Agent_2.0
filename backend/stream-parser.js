import { WebSocketServer } from 'ws';
import { createHash } from 'crypto';

const BACKPRESSURE_THRESHOLD = 64 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const THINK_TOKEN = 0x02;
const CODE_TOKEN = 0x01;

export function encodeWsMessage(type, payload) {
  const encoded = encoder.encode(payload);
  const buf = Buffer.allocUnsafe(1 + encoded.length);
  buf[0] = type;
  buf.set(encoded, 1);
  return buf;
}

export function decodeWsMessage(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const type = buf[0];
  const payload = decoder.decode(buf.subarray(1));
  return { type, payload };
}

export function createStreamBridge(server) {
  const wss = new WebSocketServer({ noServer: true });

  wss.on('connection', (ws, req) => {
    const proxied = new WebSocket('ws://localhost:3210/ws');
    let paused = false;
    const pending = [];

    const checkBackpressure = () => {
      if (ws.bufferedAmount > BACKPRESSURE_THRESHOLD && !paused) {
        paused = true;
        proxied.pause();
      } else if (ws.bufferedAmount <= BACKPRESSURE_THRESHOLD && paused) {
        paused = false;
        proxied.resume();
        while (pending.length > 0) {
          const chunk = pending.shift();
          if (ws.bufferedAmount > BACKPRESSURE_THRESHOLD) {
            paused = true;
            pending.unshift(chunk);
            return;
          }
          ws.send(chunk);
        }
      }
    };

    proxied.on('message', (data) => {
      const text = typeof data === 'string' ? data : decoder.decode(data);
      const thinkMatch = text.match(/<thinking>([\s\S]*?)<\/thinking>/);
      let frames = [];

      if (thinkMatch) {
        const before = text.slice(0, thinkMatch.index);
        const think = thinkMatch[1];
        const after = text.slice(thinkMatch.index + thinkMatch[0].length);
        if (before) frames.push(encodeWsMessage(CODE_TOKEN, before));
        if (think) frames.push(encodeWsMessage(THINK_TOKEN, think));
        if (after) frames.push(encodeWsMessage(CODE_TOKEN, after));
      } else {
        frames.push(encodeWsMessage(CODE_TOKEN, text));
      }

      for (const frame of frames) {
        if (ws.bufferedAmount > BACKPRESSURE_THRESHOLD) {
          pending.push(frame);
          if (!paused) {
            paused = true;
            proxied.pause();
          }
        } else {
          ws.send(frame);
        }
      }
    });

    proxied.on('close', () => {
      ws.send(encodeWsMessage(0x07, ''));
      ws.close();
    });

    proxied.on('error', (err) => {
      try { ws.send(encodeWsMessage(0x05, JSON.stringify({ error: err.message }))); } catch {}
      ws.close();
    });

    ws.on('message', (data) => {
      if (proxied.readyState === WebSocket.OPEN) {
        proxied.send(data);
      }
    });

    ws.on('close', () => {
      if (proxied.readyState === WebSocket.OPEN) proxied.close();
    });

    const interval = setInterval(checkBackpressure, 100);
    ws.on('close', () => clearInterval(interval));
  });

  return wss;
}
