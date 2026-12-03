'use strict';
/*
 * Ilgee — fast file sharing server.
 * Zero dependencies: only Node.js built-ins (Node >= 18).
 *
 * Upload flow (parallel, resumable per-chunk):
 *   POST   /api/transfers                         -> create transfer, returns {id, key, chunkSize}
 *   PUT    /api/transfers/:id/files/:fi/chunks/:ci  (X-Upload-Key) raw chunk bytes
 *   POST   /api/transfers/:id/complete            (X-Upload-Key)
 *   DELETE /api/transfers/:id                     (X-Upload-Key)
 * Download:
 *   GET    /api/transfers/:id                     -> public metadata (or {locked:true})
 *   POST   /api/transfers/:id/unlock              -> {token}
 *   GET    /dl/:id/:fi                            -> single file (Range supported)
 *   GET    /dl/:id/zip                            -> all files as streamed ZIP (zip64 aware)
 */

const http = require('node:http');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');

const scrypt = promisify(crypto.scrypt);

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

const CONFIG = {
  port: Number(process.env.PORT) || 3000,
  host: process.env.HOST || '0.0.0.0',
  dataDir: path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data')),
  maxTotalBytes: Number(process.env.MAX_TOTAL_BYTES) || 20 * GiB,
  maxFiles: Number(process.env.MAX_FILES) || 2000,
  chunkSize: Number(process.env.CHUNK_SIZE) || 8 * MiB,
  expiryOptions: [24, 72, 168, 336], // hours
  defaultExpiry: 168,
  incompleteTtlMs: 24 * 3600 * 1000,
  minFreeBytes: Number(process.env.MIN_FREE_BYTES) || 1 * GiB,
};

const PUBLIC_DIR = path.join(__dirname, 'public');
const ID_RE = /^[A-Za-z0-9]{6,32}$/;
const ALPHABET = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

fs.mkdirSync(CONFIG.dataDir, { recursive: true });

/* ------------------------------------------------------------------ utils */

function randomId(len) {
  // rejection sampling -> no modulo bias
  const max = 256 - (256 % ALPHABET.length);
  let out = '';
  while (out.length < len) {
    for (const b of crypto.randomBytes(len * 2)) {
      if (b < max) out += ALPHABET[b % ALPHABET.length];
      if (out.length === len) break;
    }
  }
  return out;
}

const SECRET = (() => {
  const file = path.join(CONFIG.dataDir, '.secret');
  try {
    return fs.readFileSync(file);
  } catch {
    const s = crypto.randomBytes(32);
    fs.writeFileSync(file, s, { mode: 0o600 });
    return s;
  }
})();

const sha256 = (s) => crypto.createHash('sha256').update(s).digest();

function safeEqual(a, b) {
  const ab = Buffer.isBuffer(a) ? a : Buffer.from(String(a));
  const bb = Buffer.isBuffer(b) ? b : Buffer.from(String(b));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function accessToken(id) {
  return crypto.createHmac('sha256', SECRET).update('access:' + id).digest('base64url').slice(0, 32);
}

const crc32 =
  typeof zlib.crc32 === 'function'
    ? zlib.crc32
    : (() => {
        const T = new Uint32Array(256);
        for (let n = 0; n < 256; n++) {
          let c = n;
          for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
          T[n] = c >>> 0;
        }
        return (buf, prev = 0) => {
          let c = (prev ^ 0xffffffff) >>> 0;
          for (let i = 0; i < buf.length; i++) c = T[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
          return (c ^ 0xffffffff) >>> 0;
        };
      })();

function sanitizePath(name) {
  const parts = String(name || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .split(/[\\/]+/)
    .map((s) => s.trim())
    .filter((s) => s && s !== '.' && s !== '..')
    .map((s) => s.slice(0, 200));
  const out = parts.join('/').slice(0, 1000);
  return out || 'file';
}

const baseName = (p) => p.split('/').pop();

function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const enc = encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${ascii}"; filename*=UTF-8''${enc}`;
}

function sendJson(res, status, obj, extra = {}) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extra,
  });
  res.end(body);
}

const fail = (res, status, error) => sendJson(res, status, { error });

async function readJson(req, limit = 2 * MiB) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('Body too large'), { status: 413 });
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw Object.assign(new Error('Invalid JSON'), { status: 400 });
  }
}

/* --------------------------------------------------------- transfer store */

const metaCache = new Map(); // id -> meta
const uploads = new Map(); // id -> { chunks: Uint8Array[], remaining, touched }
const unlockAttempts = new Map(); // id -> { count, reset }

const dirOf = (id) => path.join(CONFIG.dataDir, id);
const filePath = (id, i) => path.join(dirOf(id), 'f' + i);

async function loadMeta(id) {
  if (!ID_RE.test(id)) return null;
  if (metaCache.has(id)) return metaCache.get(id);
  try {
    const m = JSON.parse(await fsp.readFile(path.join(dirOf(id), 'meta.json'), 'utf8'));
    metaCache.set(id, m);
    return m;
  } catch {
    return null;
  }
}

async function saveMeta(m) {
  const tmp = path.join(dirOf(m.id), 'meta.json.' + process.pid + '.tmp');
  await fsp.writeFile(tmp, JSON.stringify(m));
  await fsp.rename(tmp, path.join(dirOf(m.id), 'meta.json'));
  metaCache.set(m.id, m);
}

async function removeTransfer(id) {
  metaCache.delete(id);
  uploads.delete(id);
  await fsp.rm(dirOf(id), { recursive: true, force: true });
}

const isLive = (m) => m && m.complete && Date.now() < m.expires;

function checkKey(m, req) {
  const key = req.headers['x-upload-key'];
  return !!key && safeEqual(sha256(String(key)), Buffer.from(m.keyHash, 'hex'));
}

function hasAccess(m, req, url) {
  if (!m.password) return true;
  const t = req.headers['x-access-token'] || url.searchParams.get('k') || '';
  return safeEqual(t, accessToken(m.id));
}

/* ------------------------------------------------------------- API routes */

async function createTransfer(req, res) {
  const body = await readJson(req);
  const files = Array.isArray(body.files) ? body.files : [];
  if (!files.length) return fail(res, 400, 'Файл алга');
  if (files.length > CONFIG.maxFiles) return fail(res, 400, `Хамгийн ихдээ ${CONFIG.maxFiles} файл`);

  let total = 0;
  const clean = [];
  for (const f of files) {
    const size = Number(f && f.size);
    if (!Number.isSafeInteger(size) || size < 0) return fail(res, 400, 'Файлын хэмжээ буруу');
    total += size;
    clean.push({ name: sanitizePath(f.name), size, type: String(f.type || '').slice(0, 100) });
  }
  if (total > CONFIG.maxTotalBytes) return fail(res, 413, 'Нийт хэмжээ хэтэрсэн');

  try {
    const st = await fsp.statfs(CONFIG.dataDir);
    if (st.bavail * st.bsize < total + CONFIG.minFreeBytes) return fail(res, 507, 'Серверт зай хүрэлцэхгүй байна');
  } catch {
    /* statfs unsupported -> skip */
  }

  const hours = CONFIG.expiryOptions.includes(Number(body.expiresIn)) ? Number(body.expiresIn) : CONFIG.defaultExpiry;
  let password = null;
  if (typeof body.password === 'string' && body.password.length) {
    if (body.password.length > 200) return fail(res, 400, 'Нууц үг хэт урт');
    const salt = crypto.randomBytes(16);
    const hash = await scrypt(body.password, salt, 32);
    password = { salt: salt.toString('hex'), hash: hash.toString('hex') };
  }

  const id = randomId(10);
  const key = randomId(32);
  await fsp.mkdir(dirOf(id), { recursive: true });
  await Promise.all(clean.map((_, i) => fsp.writeFile(filePath(id, i), '')));

  const meta = {
    id,
    keyHash: sha256(key).toString('hex'),
    created: Date.now(),
    expiresIn: hours,
    expires: Date.now() + hours * 3600e3,
    complete: false,
    title: String(body.title || '').trim().slice(0, 120),
    message: String(body.message || '').trim().slice(0, 1000),
    password,
    files: clean,
    totalSize: total,
    chunkSize: CONFIG.chunkSize,
    downloads: 0,
  };
  await saveMeta(meta);

  const chunks = clean.map((f) => new Uint8Array(Math.ceil(f.size / CONFIG.chunkSize)));
  uploads.set(id, { chunks, remaining: chunks.reduce((a, c) => a + c.length, 0), touched: Date.now() });

  sendJson(res, 201, { id, key, chunkSize: CONFIG.chunkSize });
}

async function putChunk(req, res, id, fi, ci) {
  const m = await loadMeta(id);
  if (!m || m.complete) return fail(res, 404, 'Олдсонгүй');
  if (!checkKey(m, req)) return fail(res, 403, 'Эрхгүй');
  const st = uploads.get(id);
  if (!st) return fail(res, 409, 'Upload сесс дууссан');
  const file = m.files[fi];
  if (!file || !(ci < st.chunks[fi].length)) return fail(res, 400, 'Буруу chunk');

  const start = ci * m.chunkSize;
  const len = Math.min(m.chunkSize, file.size - start);
  const cl = req.headers['content-length'];
  if (cl !== undefined && Number(cl) !== len) return fail(res, 400, 'Chunk хэмжээ буруу');

  let received = 0;
  const limiter = new Transform({
    transform(chunk, _enc, cb) {
      received += chunk.length;
      if (received > len) return cb(new Error('too large'));
      cb(null, chunk);
    },
  });
  try {
    await pipeline(req, limiter, fs.createWriteStream(filePath(id, fi), { flags: 'r+', start, highWaterMark: MiB }));
  } catch {
    if (!res.headersSent && !req.destroyed) fail(res, 400, 'Chunk алдаа');
    return;
  }
  if (received !== len) return fail(res, 400, 'Chunk дутуу');

  if (!st.chunks[fi][ci]) {
    st.chunks[fi][ci] = 1;
    st.remaining--;
  }
  st.touched = Date.now();
  res.writeHead(204, { 'Cache-Control': 'no-store' });
  res.end();
}

async function completeTransfer(req, res, id) {
  const m = await loadMeta(id);
  if (!m) return fail(res, 404, 'Олдсонгүй');
  if (!checkKey(m, req)) return fail(res, 403, 'Эрхгүй');
  if (m.complete) return sendJson(res, 200, { id, expires: m.expires });
  const st = uploads.get(id);
  if (!st || st.remaining !== 0) return fail(res, 409, 'Upload дутуу байна');
  for (let i = 0; i < m.files.length; i++) {
    const s = await fsp.stat(filePath(id, i));
    if (s.size !== m.files[i].size) return fail(res, 409, 'Файлын хэмжээ таарахгүй');
  }
  m.complete = true;
  m.completedAt = Date.now();
  m.expires = m.completedAt + m.expiresIn * 3600e3;
  await saveMeta(m);
  uploads.delete(id);
  sendJson(res, 200, { id, expires: m.expires });
}

async function deleteTransfer(req, res, id) {
  const m = await loadMeta(id);
  if (!m) return fail(res, 404, 'Олдсонгүй');
  if (!checkKey(m, req)) return fail(res, 403, 'Эрхгүй');
  await removeTransfer(id);
  res.writeHead(204);
  res.end();
}

async function getTransfer(req, res, url, id) {
  const m = await loadMeta(id);
  if (!isLive(m)) return fail(res, 404, 'Олдсонгүй');
  if (!hasAccess(m, req, url)) return sendJson(res, 200, { id, locked: true });
  sendJson(res, 200, {
    id,
    title: m.title,
    message: m.message,
    files: m.files.map((f) => ({ name: f.name, size: f.size, type: f.type })),
    totalSize: m.totalSize,
    created: m.completedAt || m.created,
    expires: m.expires,
    downloads: m.downloads,
    hasPassword: !!m.password,
  });
}

async function unlockTransfer(req, res, id) {
  const m = await loadMeta(id);
  if (!isLive(m)) return fail(res, 404, 'Олдсонгүй');
  if (!m.password) return sendJson(res, 200, { token: '' });

  const now = Date.now();
  let a = unlockAttempts.get(id);
  if (!a || a.reset < now) unlockAttempts.set(id, (a = { count: 0, reset: now + 60e3 }));
  if (++a.count > 10) return fail(res, 429, 'Хэт олон оролдлого. Түр хүлээнэ үү.');

  const body = await readJson(req, 4096);
  const hash = await scrypt(String(body.password || ''), Buffer.from(m.password.salt, 'hex'), 32);
  if (!safeEqual(hash, Buffer.from(m.password.hash, 'hex'))) return fail(res, 401, 'Нууц үг буруу байна');
  sendJson(res, 200, { token: accessToken(id) });
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const M = req.method;
  let m;

  if (p === '/api/config' && M === 'GET') {
    return sendJson(res, 200, {
      maxTotalBytes: CONFIG.maxTotalBytes,
      maxFiles: CONFIG.maxFiles,
      chunkSize: CONFIG.chunkSize,
      expiryOptions: CONFIG.expiryOptions,
      defaultExpiry: CONFIG.defaultExpiry,
    });
  }
  if (p === '/api/transfers' && M === 'POST') return createTransfer(req, res);
  if ((m = p.match(/^\/api\/transfers\/([A-Za-z0-9]+)\/files\/(\d+)\/chunks\/(\d+)$/)) && M === 'PUT') {
    return putChunk(req, res, m[1], Number(m[2]), Number(m[3]));
  }
  if ((m = p.match(/^\/api\/transfers\/([A-Za-z0-9]+)\/complete$/)) && M === 'POST') return completeTransfer(req, res, m[1]);
  if ((m = p.match(/^\/api\/transfers\/([A-Za-z0-9]+)\/unlock$/)) && M === 'POST') return unlockTransfer(req, res, m[1]);
  if ((m = p.match(/^\/api\/transfers\/([A-Za-z0-9]+)$/))) {
    if (M === 'GET') return getTransfer(req, res, url, m[1]);
    if (M === 'DELETE') return deleteTransfer(req, res, m[1]);
  }
  fail(res, 404, 'Not found');
}

/* -------------------------------------------------------------- downloads */

async function handleDownload(req, res, url) {
  const m0 = url.pathname.match(/^\/dl\/([A-Za-z0-9]+)\/(zip|\d+)$/);
  if (!m0 || (req.method !== 'GET' && req.method !== 'HEAD')) return fail(res, 404, 'Not found');
  const m = await loadMeta(m0[1]);
  if (!isLive(m)) return fail(res, 404, 'Олдсонгүй');
  if (!hasAccess(m, req, url)) return fail(res, 403, 'Нууц үг шаардлагатай');

  if (m0[2] === 'zip') return sendZip(req, res, m);

  const fi = Number(m0[2]);
  const f = m.files[fi];
  if (!f) return fail(res, 404, 'Олдсонгүй');

  let start = 0;
  let end = f.size - 1;
  let status = 200;
  const range = req.headers.range;
  if (range && f.size > 0) {
    const r = range.match(/^bytes=(\d*)-(\d*)$/);
    if (r && (r[1] || r[2])) {
      if (r[1]) {
        start = Number(r[1]);
        if (r[2]) end = Math.min(Number(r[2]), f.size - 1);
      } else {
        start = Math.max(0, f.size - Number(r[2]));
      }
      if (start > end || start >= f.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${f.size}` });
        return res.end();
      }
      status = 206;
    }
  }

  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': contentDisposition(baseName(f.name)),
    'Content-Length': f.size === 0 ? 0 : end - start + 1,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
  };
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${f.size}`;
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || f.size === 0) return res.end();

  if (start === 0) bumpDownloads(m);
  await pipeline(fs.createReadStream(filePath(m.id, fi), { start, end, highWaterMark: MiB }), res).catch(() => {});
}

function bumpDownloads(m) {
  m.downloads = (m.downloads || 0) + 1;
  saveMeta(m).catch(() => {});
}

function uniqueNames(names) {
  const seen = new Set();
  return names.map((n) => {
    let name = n;
    let i = 2;
    while (seen.has(name.toLowerCase())) {
      const dot = n.lastIndexOf('.');
      const slash = n.lastIndexOf('/');
      name = dot > slash + 1 ? `${n.slice(0, dot)} (${i})${n.slice(dot)}` : `${n} (${i})`;
      i++;
    }
    seen.add(name.toLowerCase());
    return name;
  });
}

const U32 = 0xffffffff;

function zipPlan(m) {
  const names = uniqueNames(m.files.map((f) => f.name));
  let offset = 0;
  const entries = m.files.map((f, i) => {
    const nameBuf = Buffer.from(names[i], 'utf8');
    const z64 = f.size >= U32;
    const e = { i, nameBuf, size: f.size, offset, z64, crc: 0 };
    offset += 30 + nameBuf.length + (z64 ? 20 : 0) + f.size + (z64 ? 24 : 16);
    return e;
  });
  const cdStart = offset;
  let cdLen = 0;
  for (const e of entries) {
    let extra = (e.z64 ? 16 : 0) + (e.offset >= U32 ? 8 : 0);
    e.cdExtra = extra ? extra + 4 : 0;
    cdLen += 46 + e.nameBuf.length + e.cdExtra;
  }
  const z64End = entries.length >= 0xffff || cdStart >= U32 || cdLen >= U32;
  return { entries, cdStart, cdLen, z64End, total: cdStart + cdLen + (z64End ? 76 : 0) + 22 };
}

async function sendZip(req, res, m) {
  const plan = zipPlan(m);
  const d = new Date(m.completedAt || m.created);
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const dosDate = (Math.max(0, d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const zipName = (m.title ? sanitizePath(m.title).replace(/\//g, '_') : 'ilgee-' + m.id) + '.zip';

  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': contentDisposition(zipName),
    'Content-Length': plan.total,
    'Cache-Control': 'private, no-store',
  });
  if (req.method === 'HEAD') return res.end();
  bumpDownloads(m);

  async function* generate() {
    for (const e of plan.entries) {
      const extraLen = e.z64 ? 20 : 0;
      const h = Buffer.alloc(30 + e.nameBuf.length + extraLen);
      h.writeUInt32LE(0x04034b50, 0);
      h.writeUInt16LE(e.z64 ? 45 : 20, 4);
      h.writeUInt16LE(0x0808, 6); // data descriptor + UTF-8 names
      h.writeUInt16LE(0, 8); // stored
      h.writeUInt16LE(dosTime, 10);
      h.writeUInt16LE(dosDate, 12);
      h.writeUInt32LE(0, 14);
      h.writeUInt32LE(e.z64 ? U32 : 0, 18);
      h.writeUInt32LE(e.z64 ? U32 : 0, 22);
      h.writeUInt16LE(e.nameBuf.length, 26);
      h.writeUInt16LE(extraLen, 28);
      e.nameBuf.copy(h, 30);
      if (e.z64) {
        const o = 30 + e.nameBuf.length;
        h.writeUInt16LE(1, o);
        h.writeUInt16LE(16, o + 2);
      }
      yield h;

      let crc = 0;
      if (e.size > 0) {
        for await (const chunk of fs.createReadStream(filePath(m.id, e.i), { highWaterMark: MiB })) {
          crc = crc32(chunk, crc);
          yield chunk;
        }
      }
      e.crc = crc >>> 0;

      const dd = Buffer.alloc(e.z64 ? 24 : 16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(e.crc, 4);
      if (e.z64) {
        dd.writeBigUInt64LE(BigInt(e.size), 8);
        dd.writeBigUInt64LE(BigInt(e.size), 16);
      } else {
        dd.writeUInt32LE(e.size, 8);
        dd.writeUInt32LE(e.size, 12);
      }
      yield dd;
    }

    const cd = [];
    for (const e of plan.entries) {
      const c = Buffer.alloc(46 + e.nameBuf.length + e.cdExtra);
      const bigOff = e.offset >= U32;
      c.writeUInt32LE(0x02014b50, 0);
      c.writeUInt16LE((3 << 8) | 45, 4);
      c.writeUInt16LE(e.z64 || bigOff ? 45 : 20, 6);
      c.writeUInt16LE(0x0808, 8);
      c.writeUInt16LE(0, 10);
      c.writeUInt16LE(dosTime, 12);
      c.writeUInt16LE(dosDate, 14);
      c.writeUInt32LE(e.crc, 16);
      c.writeUInt32LE(e.z64 ? U32 : e.size, 20);
      c.writeUInt32LE(e.z64 ? U32 : e.size, 24);
      c.writeUInt16LE(e.nameBuf.length, 28);
      c.writeUInt16LE(e.cdExtra, 30);
      c.writeUInt16LE(0, 32);
      c.writeUInt16LE(0, 34);
      c.writeUInt16LE(0, 36);
      c.writeUInt32LE((0o100644 << 16) >>> 0, 38);
      c.writeUInt32LE(bigOff ? U32 : e.offset, 42);
      e.nameBuf.copy(c, 46);
      if (e.cdExtra) {
        let o = 46 + e.nameBuf.length;
        c.writeUInt16LE(1, o);
        c.writeUInt16LE(e.cdExtra - 4, o + 2);
        o += 4;
        if (e.z64) {
          c.writeBigUInt64LE(BigInt(e.size), o);
          c.writeBigUInt64LE(BigInt(e.size), o + 8);
          o += 16;
        }
        if (bigOff) c.writeBigUInt64LE(BigInt(e.offset), o);
      }
      cd.push(c);
    }
    yield Buffer.concat(cd);

    const n = plan.entries.length;
    if (plan.z64End) {
      const z = Buffer.alloc(76);
      z.writeUInt32LE(0x06064b50, 0);
      z.writeBigUInt64LE(44n, 4);
      z.writeUInt16LE((3 << 8) | 45, 12);
      z.writeUInt16LE(45, 14);
      z.writeUInt32LE(0, 16);
      z.writeUInt32LE(0, 20);
      z.writeBigUInt64LE(BigInt(n), 24);
      z.writeBigUInt64LE(BigInt(n), 32);
      z.writeBigUInt64LE(BigInt(plan.cdLen), 40);
      z.writeBigUInt64LE(BigInt(plan.cdStart), 48);
      z.writeUInt32LE(0x07064b50, 56);
      z.writeUInt32LE(0, 60);
      z.writeBigUInt64LE(BigInt(plan.cdStart + plan.cdLen), 64);
      z.writeUInt32LE(1, 72);
      yield z;
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(Math.min(n, 0xffff), 8);
    end.writeUInt16LE(Math.min(n, 0xffff), 10);
    end.writeUInt32LE(Math.min(plan.cdLen, U32), 12);
    end.writeUInt32LE(Math.min(plan.cdStart, U32), 16);
    yield end;
  }

  await pipeline(Readable.from(generate(), { objectMode: false }), res).catch(() => {});
}

/* ----------------------------------------------------------------- static */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/manifest+json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const assets = new Map();

function loadAssets() {
  const files = fs.readdirSync(PUBLIC_DIR).filter((f) => fs.statSync(path.join(PUBLIC_DIR, f)).isFile());
  const raw = new Map(files.map((f) => [f, fs.readFileSync(path.join(PUBLIC_DIR, f))]));
  const version = crypto
    .createHash('sha1')
    .update(Buffer.concat([...raw.values()]))
    .digest('hex')
    .slice(0, 10);
  for (const [name, buf0] of raw) {
    let buf = buf0;
    if (name === 'index.html') buf = Buffer.from(buf.toString('utf8').replaceAll('__V__', version));
    const type = MIME[path.extname(name)] || 'application/octet-stream';
    const compressible = /text|javascript|json|svg/.test(type) && buf.length > 512;
    assets.set('/' + name, {
      buf,
      type,
      etag: '"' + crypto.createHash('sha1').update(buf).digest('base64url').slice(0, 16) + '"',
      br: compressible ? zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }) : null,
      gz: compressible ? zlib.gzipSync(buf, { level: 9 }) : null,
      immutable: name !== 'index.html' && name !== 'manifest.webmanifest',
    });
  }
}
loadAssets();

function serveStatic(req, res, url) {
  let p = url.pathname;
  if (p === '/' || /^\/t\/[A-Za-z0-9]+\/?$/.test(p)) p = '/index.html';
  const a = assets.get(p);
  if (!a) return fail(res, 404, 'Not found');

  const headers = {
    'Content-Type': a.type,
    ETag: a.etag,
    Vary: 'Accept-Encoding',
    'Cache-Control': a.immutable && url.search ? 'public, max-age=31536000, immutable' : 'no-cache',
  };
  if (req.headers['if-none-match'] === a.etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  const ae = String(req.headers['accept-encoding'] || '');
  let body = a.buf;
  if (a.br && /\bbr\b/.test(ae)) {
    body = a.br;
    headers['Content-Encoding'] = 'br';
  } else if (a.gz && /\bgzip\b/.test(ae)) {
    body = a.gz;
    headers['Content-Encoding'] = 'gzip';
  }
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

/* ----------------------------------------------------------------- server */

function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
  );
}

const server = http.createServer(async (req, res) => {
  securityHeaders(res);
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return fail(res, 400, 'Bad URL');
  }
  try {
    if (url.pathname === '/healthz') return sendJson(res, 200, { ok: true });
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (url.pathname.startsWith('/dl/')) return await handleDownload(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'Method not allowed');
    return serveStatic(req, res, url);
  } catch (err) {
    if (!res.headersSent) fail(res, err.status || 500, err.status ? err.message : 'Серверийн алдаа');
    else res.destroy();
    if (!err.status) console.error(err);
  }
});

server.requestTimeout = 15 * 60 * 1000;
server.headersTimeout = 60 * 1000;
server.keepAliveTimeout = 65 * 1000;
server.timeout = 2 * 60 * 1000; // socket inactivity

/* ---------------------------------------------------------------- cleanup */

async function cleanup() {
  let dirs = [];
  try {
    dirs = await fsp.readdir(CONFIG.dataDir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const id of dirs) {
    if (!ID_RE.test(id)) continue;
    const m = await loadMeta(id);
    const up = uploads.get(id);
    const stale =
      !m ||
      (m.complete && now >= m.expires) ||
      (!m.complete && now - (up ? up.touched : m.created) > CONFIG.incompleteTtlMs);
    if (stale) await removeTransfer(id).catch(() => {});
  }
  for (const [id, a] of unlockAttempts) if (a.reset < now) unlockAttempts.delete(id);
}
setInterval(cleanup, 10 * 60 * 1000).unref();
cleanup();

server.listen(CONFIG.port, CONFIG.host, () => {
  console.log(`Ilgee → http://${CONFIG.host === '0.0.0.0' ? 'localhost' : CONFIG.host}:${CONFIG.port}`);
});

module.exports = { server, zipPlan, sanitizePath };
