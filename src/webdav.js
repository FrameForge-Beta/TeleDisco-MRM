'use strict';
// Servidor WebDAV local (127.0.0.1) que expõe o índice + Telegram como sistema de arquivos.
// O rclone (com WinFsp) monta este servidor como letra de unidade no Windows.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { norm, parentOf, baseOf, tagParte: tagMsg } = require('./index-store');
const { novoMetaCripto, validarChave, criarTransformCripto, deveCriptografar, gerarTrailerCripto } = require('./cripto');

const PART_SIZE = 1900 * 1024 * 1024; // abaixo do limite de 2 GB por arquivo do Telegram
const FAKE_TOTAL = 1024 ** 5; // 1 PB: o Windows mostra a unidade como "infinita"

const esc = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
const hrefOf = (p, isDir) => {
  const enc = p.split('/').map((s) => encodeURIComponent(s)).join('/');
  return isDir && !enc.endsWith('/') ? enc + '/' : enc;
};

const MIME = { '.txt': 'text/plain', '.html': 'text/html', '.json': 'application/json', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.mp3': 'audio/mpeg', '.pdf': 'application/pdf', '.zip': 'application/zip' };

const tagParte = (x) => (x.chat ? `${x.chat.type[0]}${x.chat.id || ''}.${x.msgId}` : x.msgId);

class DriveServer {
  /**
   * @param {object} o
   * @param {import('./index-store').IndexStore} o.index
   * @param {object} o.storage  backend com uploadFile/readRange/deleteMessages
   * @param {string} o.tmpDir   pasta para receber arquivos antes de enviar
   * @param {string} [o.token]  token Bearer exigido (rclone envia)
   */
  constructor({ index, storage, tmpDir, getTmpDir, getTempMaxBytes, getRamUploadKB, getCryptoConfig, token, log, onActivity, ganchos, usarTemp }) {
    this.index = index;
    this.ganchos = ganchos || {}; // canalPara, aoCriarPasta, aoMover, antesDeApagar (pastas = canais)
    this.storage = storage;
    this.tmpDir = tmpDir;
    this.getTmpDir = typeof getTmpDir === 'function' ? getTmpDir : () => this.tmpDir;
    this.getTempMaxBytes = typeof getTempMaxBytes === 'function' ? getTempMaxBytes : () => 5 * 1024 ** 3;
    this.getRamUploadKB = typeof getRamUploadKB === 'function' ? getRamUploadKB : () => 131072;
    this.getCryptoConfig = typeof getCryptoConfig === 'function' ? getCryptoConfig : () => ({ modo: 'desligada' });
    this.token = token || null;
    this.requireAuth = true;
    this.usarTemp = typeof usarTemp === 'function' ? usarTemp : () => true;
    this.log = log || (() => {});
    this.onActivity = onActivity || (() => {});
    this.server = null;
    this.port = 0;
    this.active = new Map(); // id -> {type, name, done, total}
    fs.mkdirSync(this.getTmpDir(), { recursive: true });
  }

  listen(port = 0) {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this._handle(req, res).catch((e) => this._fail(res, e)));
      this.server.requestTimeout = 0;
      this.server.headersTimeout = 60000;
      this.server.keepAliveTimeout = 30000;
      this.server.on('error', reject);
      this.server.listen(port, '127.0.0.1', () => { this.port = this.server.address().port; resolve(this.port); });
    });
  }

  close() { return new Promise((r) => (this.server ? this.server.close(() => r()) : r())); }

  _fail(res, e) {
    const map = { ENOENT: 404, EEXIST: 412, EISDIR: 405, ENOTDIR: 409, EPERM: 403, EINVAL: 400 };
    const code = map[e.code] || 500;
    if (code === 500) this.log('Erro:', e.stack || e.message);
    if (!res.headersSent) { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' }); }
    res.end(String(e.message || e));
  }

  _track(type, name, total) {
    const id = crypto.randomBytes(4).toString('hex');
    const now = Date.now();
    const t = { id, type, name, done: 0, total, started: now, speed: 0, etaSec: null, _lastAt: now, _lastDone: 0 };
    this.active.set(id, t);
    this.onActivity();
    return t;
  }
  _progress(t, done) {
    t.done = done;
    const now = Date.now();
    const dt = (now - t._lastAt) / 1000;
    if (dt >= 0.5) {
      const inst = Math.max(0, (done - t._lastDone) / dt);
      t.speed = t.speed > 0 ? (t.speed * 0.6 + inst * 0.4) : inst;
      t._lastAt = now;
      t._lastDone = done;
      if (t.total > done && t.speed > 1024) {
        t.etaSec = Math.ceil((t.total - done) / t.speed);
      } else {
        t.etaSec = null;
      }
      this.onActivity();
    }
  }
  _untrack(t) { this.active.delete(t.id); this.onActivity(); }

  _pathOf(req) {
    const u = new URL(req.url, 'http://x');
    let p;
    try { p = decodeURIComponent(u.pathname); } catch { p = u.pathname; }
    return norm(p);
  }

  async _handle(req, res) {
    if (this.token && this.requireAuth) {
      const auth = req.headers.authorization || '';
      if (auth !== `Bearer ${this.token}`) { res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }); return res.end(); }
    }
    const p = this._pathOf(req);
    res.setHeader('DAV', '1,2');
    res.setHeader('MS-Author-Via', 'DAV');
    switch (req.method) {
      case 'OPTIONS':
        res.writeHead(200, { Allow: 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY, LOCK, UNLOCK' });
        return res.end();
      case 'PROPFIND': return this._propfind(req, res, p);
      case 'PROPPATCH': return this._proppatch(req, res, p);
      case 'GET': case 'HEAD': return this._get(req, res, p);
      case 'PUT': return this._put(req, res, p);
      case 'DELETE': return this._delete(req, res, p);
      case 'MKCOL': return this._mkcol(req, res, p);
      case 'MOVE': case 'COPY': return this._moveCopy(req, res, p);
      case 'LOCK': return this._lock(req, res, p);
      case 'UNLOCK': res.writeHead(204); return res.end();
      default: res.writeHead(405); return res.end();
    }
  }

  _readBody(req) {
    return new Promise((resolve) => { const ch = []; req.on('data', (c) => ch.push(c)); req.on('end', () => resolve(Buffer.concat(ch).toString('utf8'))); });
  }

  _propXml(node) {
    const isDir = node.type === 'dir';
    const mtime = new Date(node.mtime || Date.now()).toUTCString();
    const ctime = new Date(node.ctime || node.mtime || Date.now()).toISOString();
    const name = node.path === '/' ? 'TeleDisco' : baseOf(node.path);
    let props = `<D:displayname>${esc(name)}</D:displayname><D:getlastmodified>${mtime}</D:getlastmodified><D:creationdate>${ctime}</D:creationdate>`;
    if (isDir) {
      props += '<D:resourcetype><D:collection/></D:resourcetype>';
      if (node.path === '/') {
        const used = this.index.stats().bytes;
        props += `<D:quota-used-bytes>${used}</D:quota-used-bytes><D:quota-available-bytes>${FAKE_TOTAL - used}</D:quota-available-bytes>`;
      }
    } else {
      const ext = path.extname(node.path).toLowerCase();
      props += `<D:resourcetype/><D:getcontentlength>${node.size || 0}</D:getcontentlength><D:getcontenttype>${MIME[ext] || 'application/octet-stream'}</D:getcontenttype><D:getetag>"${(node.parts || []).map(tagParte).join('-')}-${node.size}"</D:getetag>`;
    }
    props += '<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>';
    return `<D:response><D:href>${esc(hrefOf(node.path, isDir))}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
  }

  async _propfind(req, res, p) {
    await this._readBody(req);
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    const depth = req.headers.depth === '0' ? 0 : 1;
    let xml = '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">';
    xml += this._propXml(node);
    if (depth > 0 && node.type === 'dir') {
      const filhos = this.index.list(p);
      for (const c of filhos) xml += this._propXml(c);
      if (this.ganchos.aoListar) { try { this.ganchos.aoListar(filhos.filter((c) => c.type === 'file')); } catch {} }
    }
    xml += '</D:multistatus>';
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(xml);
  }

  async _proppatch(req, res, p) {
    const body = await this._readBody(req);
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    // Aceita (e ignora) propriedades do Windows, respondendo OK para cada uma
    const names = [...body.matchAll(/<(?:[\w-]+:)?(Win32\w+|getlastmodified|[\w-]+)\s*(?:xmlns[^>]*)?>/g)].map((m) => m[1]).filter((n) => !['propertyupdate', 'set', 'prop', 'remove'].includes(n));
    const props = [...new Set(names)].map((n) => `<Z:${n} xmlns:Z="urn:schemas-microsoft-com:"/>`).join('');
    res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${esc(hrefOf(node.path, node.type === 'dir'))}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`);
  }

  async _get(req, res, p) {
    const node = this.index.get(p);
    if (!node) { res.writeHead(404); return res.end(); }
    if (node.type === 'dir') {
      const items = this.index.list(p).map((c) => `<li><a href="${esc(hrefOf(c.path, c.type === 'dir'))}">${esc(baseOf(c.path))}${c.type === 'dir' ? '/' : ''}</a></li>`).join('');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(req.method === 'HEAD' ? '' : `<!doctype html><meta charset="utf-8"><h3>${esc(node.path)}</h3><ul>${items}</ul>`);
    }
    const size = node.size || 0;
    let start = 0, end = size - 1, status = 200;
    const range = req.headers.range;
    if (range && size > 0) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      if (m) {
        if (m[1] === '') { start = Math.max(size - Number(m[2]), 0); }
        else { start = Number(m[1]); if (m[2] !== '') end = Math.min(Number(m[2]), size - 1); }
        if (start >= size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
        status = 206;
      }
    }
    let decipher = null;
    if (node.enc && size > 0 && req.method !== 'HEAD') {
      const cryptoCfg = this.getCryptoConfig();
      const key = validarChave(cryptoCfg.senha, node.enc);
      decipher = criarTransformCripto(key, node.enc, start);
    }
    const ext = path.extname(node.path).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': size === 0 ? 0 : end - start + 1,
      'Accept-Ranges': 'bytes',
      'Last-Modified': new Date(node.mtime).toUTCString(),
      ETag: `"${(node.parts || []).map(tagParte).join('-')}-${size}"`,
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || size === 0) return res.end();

    const t = this._track('baixando', baseOf(node.path), end - start + 1);
    let aborted = false;
    res.on('close', () => { aborted = true; });
    try {
      let partStart = 0;
      for (const part of node.parts) {
        const partEnd = partStart + part.size - 1;
        if (partEnd >= start && partStart <= end) {
          const s = Math.max(start, partStart) - partStart;
          const e = Math.min(end, partEnd) - partStart;
          for await (const rawBuf of this.storage.readRange(part, s, e)) {
            if (aborted) break;
            const buf = decipher ? decipher.update(rawBuf) : rawBuf;
            this._progress(t, t.done + buf.length);
            if (!res.write(buf)) await new Promise((r) => { res.once('drain', r); res.once('close', r); });
          }
        }
        if (aborted) break;
        partStart += part.size;
      }
      res.end();
    } catch (e) {
      if (!aborted) {
        this.log('Falha ao ler', node.path, e.message);
        res.destroy(e);
      }
    } finally { this._untrack(t); }
  }

  async _put(req, res, p) {
    if (p === '/') { res.writeHead(405); return res.end(); }
    const parent = this.index.get(parentOf(p));
    if (!parent || parent.type !== 'dir') { await this._readBody(req); res.writeHead(409); return res.end('Pasta pai não existe'); }
    const existing = this.index.get(p);
    if (existing && existing.type === 'dir') { await this._readBody(req); res.writeHead(405); return res.end(); }

    const contentLength = req.headers['content-length'] !== undefined ? Number(req.headers['content-length']) : NaN;
    const cryptoCfg = this.getCryptoConfig();
    const encCtx = deveCriptografar(p, cryptoCfg) ? novoMetaCripto(cryptoCfg.senha, cryptoCfg.alg) : null;
    const maxTemp = this.getTempMaxBytes();
    const excedeTemp = Number.isFinite(contentLength) && maxTemp > 0 && contentLength > maxTemp;
    if (!this.usarTemp() || excedeTemp) {
      if (contentLength === 0) {
        await this._readBody(req);
        const old = this.index.putFile(p, { size: 0, parts: [] });
        await this._deleteOrphans(old);
        res.writeHead(existing ? 204 : 201);
        return res.end();
      }
      if (Number.isFinite(contentLength) && contentLength > 0 && typeof this.storage.uploadStreamPart === 'function') {
        if (excedeTemp && this.usarTemp()) this.log(`Arquivo maior que o limite de temporários (${(maxTemp / 1024 ** 3).toFixed(1)} GB): enviando direto sem gravar em temp.`);
        return this._putDireto(req, res, p, existing, contentLength, encCtx);
      }
      this.log('Tamanho desconhecido no envio sem temporários; usando arquivo temporário para', baseOf(p));
    }

    // 1) recebe o conteúdo em arquivos temporários, já dividido em partes < 2 GB
    const tmpDirAtual = this.getTmpDir();
    fs.mkdirSync(tmpDirAtual, { recursive: true });
    const name = baseOf(p);
    const id = crypto.randomBytes(6).toString('hex');
    const files = [];
    const plainSizes = [];
    let total = 0, cur = null, curSize = 0, curIdx = -1;
    const ends = [];
    const cipher = encCtx ? criarTransformCripto(encCtx.key, encCtx.meta, 0) : null;
    const estTotalParts = Number.isFinite(contentLength) && contentLength > 0 ? Math.ceil(contentLength / PART_SIZE) : 1;
    const openPart = () => {
      curIdx = files.length;
      const f = path.join(tmpDirAtual, `${id}.${curIdx}.part`);
      files.push(f);
      plainSizes.push(0);
      cur = fs.createWriteStream(f);
      curSize = 0;
    };
    const finalizeStream = (w, idx, pSize) => new Promise((r) => {
      if (encCtx && pSize > 0) {
        let pOff = 0;
        for (let k = 0; k < idx; k++) pOff += plainSizes[k] || 0;
        const tr = gerarTrailerCripto(encCtx.meta, encCtx.key, { origName: name, partIdx: idx, totalParts: Math.max(estTotalParts, files.length), partOffset: pOff });
        w.write(tr);
      }
      w.end(r);
    });
    const closePart = () => Promise.all([...ends, cur ? (() => { const w = cur, idx = curIdx, ps = curSize; cur = null; return finalizeStream(w, idx, ps); })() : Promise.resolve()]);
    const tRecv = this._track('recebendo', baseOf(p), Number(req.headers['content-length']) || 0);
    try {
      await new Promise((resolve, reject) => {
        let paused = false;
        req.on('error', reject);
        req.on('aborted', () => reject(new Error('Envio cancelado')));
        req.on('data', (rawChunk) => {
          const chunk = cipher ? cipher.update(rawChunk) : rawChunk;
          let off = 0;
          while (off < chunk.length) {
            if (!cur) openPart();
            const take = Math.min(chunk.length - off, PART_SIZE - curSize);
            const slice = chunk.subarray(off, off + take);
            const w = cur;
            const ok = w.write(slice);
            curSize += take; plainSizes[curIdx] = curSize; total += take; off += take; this._progress(tRecv, total);
            if (curSize >= PART_SIZE) { const idx = curIdx, ps = curSize; cur = null; ends.push(finalizeStream(w, idx, ps)); }
            if (!ok && !paused) { paused = true; req.pause(); w.once('drain', () => { paused = false; req.resume(); }); }
          }
        });
        req.on('end', resolve);
      });
      await closePart();
    } catch (e) {
      await closePart();
      files.forEach((f) => fs.rm(f, { force: true }, () => {}));
      this._untrack(tRecv);
      throw e;
    }
    this._untrack(tRecv);

    // 2) envia as partes para o canal
    const parts = [];
    const tUp = this._track('enviando', name, total);
    let ref = null;
    try {
      ref = this.ganchos.canalPara ? await this.ganchos.canalPara(p) : null;
      let sent = 0;
      for (let i = 0; i < files.length; i++) {
        const st = fs.statSync(files[i]);
        const pSize = plainSizes[i] || 0;
        if (st.size === 0 || pSize === 0) continue;
        const partName = encCtx
          ? `${id}.p${String(i + 1).padStart(3, '0')}.enc`
          : (files.length > 1 ? `${name}.parte${String(i + 1).padStart(3, '0')}` : name);
        const caption = encCtx
          ? `🔒 TeleDisco (criptografado)${files.length > 1 ? ` (${i + 1}/${files.length})` : ''}`
          : `📁 ${p}${files.length > 1 ? ` (parte ${i + 1}/${files.length})` : ''}`;
        const r = await this.storage.uploadFile(files[i], partName, caption, (frac) => { this._progress(tUp, sent + Math.round(frac * pSize)); }, ref);
        sent += pSize;
        parts.push(ref ? { msgId: r.msgId, size: pSize, chat: ref, dono: true } : { msgId: r.msgId, size: pSize });
      }
    } catch (e) {
      // desfaz o que já subiu
      if (parts.length) this.storage.deleteMessages(parts.map((x) => x.msgId), ref).catch(() => {});
      throw e;
    } finally {
      this._untrack(tUp);
      files.forEach((f) => fs.rm(f, { force: true }, () => {}));
    }

    // 3) grava no índice e apaga a versão antiga (se ninguém mais usa)
    const old = this.index.putFile(p, { size: total, parts, enc: encCtx ? encCtx.meta : undefined });
    await this._deleteOrphans(old);
    res.writeHead(existing ? 204 : 201);
    res.end();
  }

  /** Envio direto do stream HTTP para o Telegram, sem criar arquivos temporários .part em disco. */
  async _putDireto(req, res, p, existing, total, encCtx) {
    const name = baseOf(p);
    const id = crypto.randomBytes(6).toString('hex');
    const parts = [];
    const tUp = this._track('enviando', name, total);
    let ref = null;
    const cipher = encCtx ? criarTransformCripto(encCtx.key, encCtx.meta, 0) : null;
    const it = req[Symbol.asyncIterator]();
    let pending = Buffer.alloc(0);
    const readExact = async (n) => {
      const chunks = [];
      let got = 0;
      if (pending.length) {
        if (pending.length >= n) {
          const out = pending.subarray(0, n);
          pending = pending.subarray(n);
          return cipher ? cipher.update(out) : out;
        }
        chunks.push(pending);
        got += pending.length;
        pending = Buffer.alloc(0);
      }
      while (got < n) {
        const { value, done } = await it.next();
        if (done) throw new Error('Envio cancelado antes do fim');
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        const need = n - got;
        if (buf.length > need) {
          chunks.push(buf.subarray(0, need));
          pending = buf.subarray(need);
          got += need;
        } else {
          chunks.push(buf);
          got += buf.length;
        }
      }
      const raw = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, n);
      return cipher ? cipher.update(raw) : raw;
    };
    try {
      ref = this.ganchos.canalPara ? await this.ganchos.canalPara(p) : null;
      const numParts = Math.ceil(total / PART_SIZE);
      let sent = 0;
      for (let i = 0; i < numParts; i++) {
        const partLen = Math.min(PART_SIZE, total - sent);
        const partName = encCtx
          ? `${id}.p${String(i + 1).padStart(3, '0')}.enc`
          : (numParts > 1 ? `${name}.parte${String(i + 1).padStart(3, '0')}` : name);
        const caption = encCtx
          ? `🔒 TeleDisco (criptografado)${numParts > 1 ? ` (${i + 1}/${numParts})` : ''}`
          : `📁 ${p}${numParts > 1 ? ` (parte ${i + 1}/${numParts})` : ''}`;
        let uploadLen = partLen;
        let readerFn = readExact;
        if (encCtx) {
          const trailer = gerarTrailerCripto(encCtx.meta, encCtx.key, { origName: name, partIdx: i, totalParts: numParts, partOffset: sent });
          uploadLen = partLen + trailer.length;
          let bodyLeft = partLen, trOff = 0;
          readerFn = async (n) => {
            if (bodyLeft >= n) { bodyLeft -= n; return readExact(n); }
            const partsBuf = [];
            if (bodyLeft > 0) { const b = await readExact(bodyLeft); partsBuf.push(b); n -= bodyLeft; bodyLeft = 0; }
            if (n > 0) { partsBuf.push(trailer.subarray(trOff, trOff + n)); trOff += n; }
            return partsBuf.length === 1 ? partsBuf[0] : Buffer.concat(partsBuf);
          };
        }
        const r = await this.storage.uploadStreamPart(readerFn, uploadLen, partName, caption, (frac) => {
          this._progress(tUp, sent + Math.round(frac * partLen));
        }, ref, this.getRamUploadKB());
        sent += partLen;
        parts.push(ref ? { msgId: r.msgId, size: partLen, chat: ref, dono: true } : { msgId: r.msgId, size: partLen });
      }
    } catch (e) {
      if (parts.length) this.storage.deleteMessages(parts.map((x) => x.msgId), ref).catch(() => {});
      throw e;
    } finally {
      this._untrack(tUp);
    }
    const old = this.index.putFile(p, { size: total, parts, enc: encCtx ? encCtx.meta : undefined });
    await this._deleteOrphans(old);
    res.writeHead(existing ? 204 : 201);
    res.end();
  }

  async _deleteOrphans(parts) {
    if (!parts || !parts.length) return;
    const used = this.index.usedTags();
    const extraUsed = this.ganchos.usedTagsExtra ? this.ganchos.usedTagsExtra() : null;
    // apaga só mensagens dos canais do TeleDisco (principal e pastas); conversas importadas nunca são apagadas
    const grupos = new Map();
    for (const x of parts) {
      if (x.chat && !x.dono) continue;
      const t = tagMsg(x);
      if (used.has(t) || (extraUsed && extraUsed.has(t))) continue;
      const k = x.chat ? JSON.stringify(x.chat) : '';
      if (!grupos.has(k)) grupos.set(k, new Set());
      grupos.get(k).add(x.msgId);
    }
    for (const [k, ids] of grupos) {
      try { await this.storage.deleteMessages([...ids], k ? JSON.parse(k) : null); } catch (e) { this.log('Não consegui apagar mensagens antigas', e.message); }
    }
  }

  async _delete(req, res, p) {
    const manter = this.ganchos.antesDeApagar ? this.ganchos.antesDeApagar(p) : false;
    const removed = this.index.remove(p);
    if (!manter) await this._deleteOrphans(removed);
    res.writeHead(204);
    res.end();
  }

  async _mkcol(req, res, p) {
    await this._readBody(req);
    if (this.index.get(p)) { res.writeHead(405); return res.end(); }
    const parent = this.index.get(parentOf(p));
    if (!parent) { res.writeHead(409); return res.end(); }
    this.index.mkdir(p);
    if (this.ganchos.aoCriarPasta) this.ganchos.aoCriarPasta(p);
    res.writeHead(201);
    res.end();
  }

  async _moveCopy(req, res, p) {
    const destHeader = req.headers.destination;
    if (!destHeader) { res.writeHead(400); return res.end('Sem Destination'); }
    let dest;
    try { dest = norm(decodeURIComponent(new URL(destHeader, 'http://x').pathname)); } catch { res.writeHead(400); return res.end(); }
    const overwrite = (req.headers.overwrite || 'T').toUpperCase() !== 'F';
    const existed = !!this.index.get(dest);
    const removed = req.method === 'MOVE' ? this.index.move(p, dest, overwrite) : this.index.copy(p, dest, overwrite);
    await this._deleteOrphans(removed);
    if (this.ganchos.aoMover) this.ganchos.aoMover(p, dest, req.method === 'COPY');
    res.writeHead(existed ? 204 : 201);
    res.end();
  }

  async _lock(req, res, p) {
    await this._readBody(req);
    const token = 'opaquelocktoken:' + crypto.randomUUID();
    if (!this.index.get(p)) {
      // Windows cria arquivo vazio com LOCK antes do PUT
      const parent = this.index.get(parentOf(p));
      if (parent && parent.type === 'dir') this.index.putFile(p, { size: 0, parts: [] });
    }
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Lock-Token': `<${token}>` });
    res.end(`<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>0</D:depth><D:timeout>Second-3600</D:timeout><D:locktoken><D:href>${token}</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>`);
  }
}

module.exports = { DriveServer, PART_SIZE };
