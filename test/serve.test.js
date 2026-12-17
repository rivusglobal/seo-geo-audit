import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

test('local server survives requests it cannot turn into a Request', async (t) => {
  const port = 8000 + (process.pid % 1000);
  const server = spawn(process.execPath, ['serve.js'], { env: { ...process.env, PORT: String(port) } });
  t.after(() => server.kill());
  await once(server.stdout, 'data');
  const status = (method, path) => new Promise((resolve, reject) => {
    http.request({ port, host: '127.0.0.1', method, path }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject).end();
  });
  assert.equal(await status('TRACE', '/'), 405);
  await status('GET', '//[');
  assert.equal(await status('GET', '/'), 200);
});
