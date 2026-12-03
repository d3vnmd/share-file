'use strict';
// End-to-end API test: node test/e2e.js  (starts its own server on a temp dir)
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');

const PORT = 3999;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ilgee-'));
const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
  env: { ...process.env, PORT, HOST: '127.0.0.1', DATA_DIR: dataDir, CHUNK_SIZE: String(256 * 1024) },
  stdio: 'inherit',
});

const j = async (method, url, body, headers = {}) => {
  const r = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
  return { status: r.status, data: await r.json().catch(() => null) };
};

async function upload(files, opts = {}) {
  const init = await j('POST', '/api/transfers', { files: files.map((f) => ({ name: f.name, size: f.buf.length })), ...opts });
  assert.equal(init.status, 201, JSON.stringify(init.data));
  const { id, key, chunkSize } = init.data;
  const jobs = [];
  files.forEach((f, fi) => {
    for (let ci = 0; ci * chunkSize < f.buf.length; ci++) jobs.push({ fi, ci, body: f.buf.subarray(ci * chunkSize, (ci + 1) * chunkSize) });
  });
  jobs.reverse(); // out of order on purpose
  await Promise.all(jobs.map(async (c) => {
    const r = await fetch(`${BASE}/api/transfers/${id}/files/${c.fi}/chunks/${c.ci}`, { method: 'PUT', headers: { 'X-Upload-Key': key }, body: c.body });
    assert.equal(r.status, 204);
  }));
  const done = await j('POST', `/api/transfers/${id}/complete`, {}, { 'X-Upload-Key': key });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  return { id, key };
}

(async () => {
  for (let i = 0; i < 50; i++) {
    try { await fetch(BASE + '/healthz'); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }

  const files = [
    { name: 'Монгол зураг.jpg', buf: crypto.randomBytes(1_000_003) },
    { name: 'docs/readme.txt', buf: Buffer.from('hello ilgee\n') },
    { name: 'empty.bin', buf: Buffer.alloc(0) },
    { name: 'docs/readme.txt', buf: Buffer.from('duplicate name\n') },
  ];
  const { id, key } = await upload(files, { title: 'Тест', message: 'Сайн уу', expiresIn: 24 });

  // incomplete upload must be rejected
  const bad = await j('POST', '/api/transfers', { files: [{ name: 'a', size: 10 }] });
  const inc = await j('POST', `/api/transfers/${bad.data.id}/complete`, {}, { 'X-Upload-Key': bad.data.key });
  assert.equal(inc.status, 409);
  // wrong key
  const wk = await fetch(`${BASE}/api/transfers/${bad.data.id}/files/0/chunks/0`, { method: 'PUT', headers: { 'X-Upload-Key': 'nope' }, body: 'x'.repeat(10) });
  assert.equal(wk.status, 403);
  // oversized chunk
  const big = await fetch(`${BASE}/api/transfers/${bad.data.id}/files/0/chunks/0`, { method: 'PUT', headers: { 'X-Upload-Key': bad.data.key }, body: 'x'.repeat(11) });
  assert.equal(big.status, 400);

  const meta = await j('GET', '/api/transfers/' + id);
  assert.equal(meta.data.files.length, 4);
  assert.equal(meta.data.title, 'Тест');

  // single download + range
  const d0 = await fetch(`${BASE}/dl/${id}/0`);
  assert.equal(d0.status, 200);
  assert.ok(Buffer.from(await d0.arrayBuffer()).equals(files[0].buf));
  assert.match(d0.headers.get('content-disposition'), /filename\*=UTF-8''%D0%9C/);
  const rr = await fetch(`${BASE}/dl/${id}/0`, { headers: { Range: 'bytes=100-199' } });
  assert.equal(rr.status, 206);
  assert.ok(Buffer.from(await rr.arrayBuffer()).equals(files[0].buf.subarray(100, 200)));

  // zip
  const z = await fetch(`${BASE}/dl/${id}/zip`);
  const zbuf = Buffer.from(await z.arrayBuffer());
  assert.equal(Number(z.headers.get('content-length')), zbuf.length);
  const zpath = path.join(dataDir, 'out.zip');
  fs.writeFileSync(zpath, zbuf);
  const py = `
import zipfile,sys,hashlib
z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None
print("|".join(f"{i.filename}:{i.file_size}:{hashlib.sha1(z.read(i)).hexdigest()}" for i in z.infolist()))`;
  const out = execFileSync('python3', ['-I', '-c', py, zpath]).toString().trim().split('|');
  const expect = ['Монгол зураг.jpg', 'docs/readme.txt', 'empty.bin', 'docs/readme (2).txt'].map(
    (n, i) => `${n}:${files[i].buf.length}:${crypto.createHash('sha1').update(files[i].buf).digest('hex')}`
  );
  assert.deepEqual(out, expect);

  // password flow
  const p = await upload([{ name: 'secret.txt', buf: Buffer.from('top secret') }], { password: 'hunter2' });
  assert.equal((await j('GET', '/api/transfers/' + p.id)).data.locked, true);
  assert.equal((await fetch(`${BASE}/dl/${p.id}/0`)).status, 403);
  assert.equal((await j('POST', `/api/transfers/${p.id}/unlock`, { password: 'wrong' })).status, 401);
  const tok = (await j('POST', `/api/transfers/${p.id}/unlock`, { password: 'hunter2' })).data.token;
  assert.equal(await (await fetch(`${BASE}/dl/${p.id}/0?k=${tok}`)).text(), 'top secret');

  // delete
  assert.equal((await fetch(`${BASE}/api/transfers/${id}`, { method: 'DELETE', headers: { 'X-Upload-Key': key } })).status, 204);
  assert.equal((await j('GET', '/api/transfers/' + id)).status, 404);

  // static + SPA route + compression
  const idx = await fetch(`${BASE}/t/abcdef123`, { headers: { 'Accept-Encoding': 'br' } });
  assert.equal(idx.status, 200);
  assert.match(await idx.text(), /Ilgee/);

  console.log('✓ all e2e tests passed');
})()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => { srv.kill(); fs.rmSync(dataDir, { recursive: true, force: true }); });
