// Quick test to see raw SSE output from Proxima streaming API
import http from 'http';

const body = JSON.stringify({
  model: 'all',
  messages: [{ role: 'user', content: 'Say hi in one word' }],
  stream: true,
});

const options = {
  hostname: '127.0.0.1',
  port: 3210,
  path: '/v1/chat/completions',
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  },
  timeout: 15000,
};

console.log('Testing Proxima streaming API...\n');

const req = http.request(options, (res) => {
  console.log(`Status: ${res.statusCode}`);
  console.log(`Headers: ${JSON.stringify(res.headers)}\n`);
  console.log('--- RAW SSE LINES ---');

  let lineCount = 0;
  let buffer = '';

  res.on('data', (chunk) => {
    buffer += chunk.toString();
    let newlineIdx;
    while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      if (line) {
        lineCount++;
        console.log(`[Line ${lineCount}]: ${line}`);
        if (line.startsWith('data: ') && line !== 'data: [DONE]') {
          try {
            const json = JSON.parse(line.slice(6));
            console.log(`  -> parsed choices: ${JSON.stringify(json.choices)}`);
          } catch (e) {
            console.log(`  -> parse error: ${e.message}`);
          }
        }
      }
    }
  });

  res.on('end', () => {
    console.log('\n--- STREAM ENDED ---');
    console.log(`Total lines: ${lineCount}`);
    process.exit(0);
  });
});

req.on('error', (err) => {
  console.error('Request error:', err.message);
  process.exit(1);
});

req.on('timeout', () => {
  console.error('Request timed out');
  req.destroy();
  process.exit(1);
});

req.write(body);
req.end();
