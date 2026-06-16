#!/usr/bin/env node
// Proxies Claude Desktop's stdio MCP connection to the running HTTP server.
// Claude Desktop spawns this; it forwards JSON-RPC over stdin/stdout to localhost:3456.

import { createConnection } from 'net';
import http from 'http';

const PORT = 3456;
const SESSION_ID = Math.random().toString(36).slice(2);

// Send a request to the HTTP server and return the response body
async function postMessage(body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      hostname: 'localhost',
      port: PORT,
      path: '/mcp',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        'mcp-session-id': SESSION_ID,
      },
    }, (res) => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => {
        try { resolve(JSON.parse(buf)); } catch { resolve(null); }
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

// Open SSE stream for server-to-client messages
function openStream() {
  const req = http.request({
    hostname: 'localhost',
    port: PORT,
    path: '/mcp',
    method: 'GET',
    headers: { 'Accept': 'text/event-stream', 'mcp-session-id': SESSION_ID },
  }, (res) => {
    let buf = '';
    res.on('data', chunk => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (line.startsWith('data: ')) {
          try {
            const msg = JSON.parse(line.slice(6));
            process.stdout.write(JSON.stringify(msg) + '\n');
          } catch {}
        }
      }
    });
    res.on('end', () => setTimeout(openStream, 1000));
    res.on('error', () => setTimeout(openStream, 1000));
  });
  req.on('error', () => setTimeout(openStream, 1000));
  req.end();
}

openStream();

// Forward stdin JSON-RPC messages to HTTP server
let stdinBuf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', async chunk => {
  stdinBuf += chunk;
  const lines = stdinBuf.split('\n');
  stdinBuf = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const msg = JSON.parse(line);
      const resp = await postMessage(msg);
      if (resp) process.stdout.write(JSON.stringify(resp) + '\n');
    } catch {}
  }
});
