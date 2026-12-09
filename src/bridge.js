'use strict';
// Ponte HTTP local (127.0.0.1) para integração TeleDisco MRM <-> SteamToolkitMRM.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { norm, keyOf, baseOf, parentOf } = require('./index-store');
const { PART_SIZE } = require('./webdav');
const { novoMetaCripto, criarTransformCripto, deveCriptografar, gerarTrailerCripto } = require('./cripto');

const STEAM_TOOLKIT_GITHUB = 'https://github.com/FrameForge-Beta/SteamToolkitMRM';
const TELEDISCO_GITHUB = 'https://github.com/FrameForge-Beta/TeleDisco-MRM';

function bridgeFilePath() {
  const localApp = process.env.LOCALAPPDATA || process.env.APPDATA || '';
  return path.join(localApp, 'TeleDisco MRM', 'bridge.json');
}

function encontrarSteamToolkit() {
  const localApp = process.env.LOCALAPPDATA || '';
  const appData = process.env.APPDATA || '';
  const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const candidatosSettings = [
    path.join(localApp, 'SteamToolkitMRM', 'settings.json'),
    path.join(appData, 'SteamToolkitMRM', 'settings.json'),
    'F:\\TeraBoxDownload\\Backup SteamMRM V5\\settings.json',
  ];
  const candidatosExe = [
    path.join(localApp, 'Programs', 'SteamToolkitMRM', 'SteamToolkitMRM.exe'),
    path.join(localApp, 'SteamToolkitMRM', 'SteamToolkitMRM.exe'),
    path.join(progFiles, 'SteamToolkitMRM', 'SteamToolkitMRM.exe'),
    'F:\\TeraBoxDownload\\Backup SteamMRM V5\\WindowsApp\\SteamToolkitMRM.exe',
    'F:\\TeraBoxDownload\\Backup SteamMRM V5\\WindowsApp\\Portatil\\SteamToolkitMRM.exe',
  ];
  const exePath = candidatosExe.find((p) => p && fs.existsSync(p)) || null;
  const settingsPath = candidatosSettings.find((p) => p && fs.existsSync(p)) || null;
  return {
    installed: !!(exePath || settingsPath),
    exePath,
    settingsPath,
    githubUrl: STEAM_TOOLKIT_GITHUB,
  };
}

class BridgeServer {
  constructor({ engine }) {
    this.engine = engine;
    this.token = crypto.randomBytes(24).toString('hex');
    this.server = null;
    this.port = 0;
    this._queue = Promise.resolve();
  }

  _pinnedSet() {
    if (!Array.isArray(this.engine.config.steamPinned)) {
      this.engine.config.steamPinned = [];
    }
    return new Set(this.engine.config.steamPinned.map((x) => keyOf(norm(x))));
  }

  _savePinned(set) {
    this.engine.config.steamPinned = [...set];
    this.engine.saveConfig(this.engine.config);
  }

  isPinned(remotePath) {
    const k = keyOf(norm(remotePath));
    const set = this._pinnedSet();
    if (set.has(k)) return true;
    for (const p of set) {
      if (k.startsWith(p + '/') || p.startsWith(k + '/')) return true;
    }
    return false;
  }

  _writeDiscovery(running) {
    try {
      const f = bridgeFilePath();
      fs.mkdirSync(path.dirname(f), { recursive: true });
      const data = {
        app: 'TeleDisco MRM',
        version: 1,
        installed: true,
        running: !!running,
        port: running ? this.port : 0,
        token: running ? this.token : '',
        githubUrl: TELEDISCO_GITHUB,
        updatedAt: Date.now(),
      };
      const tmp = f + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
      fs.renameSync(tmp, f);
    } catch {}
  }

  info() {
    const st = encontrarSteamToolkit();
    return {
      running: !!(this.server && this.port),
      port: this.port,
      steamToolkit: st,
      conectado: !!this.engine.config.steamToolkitConectado,
      remoteDir: this.engine.config.steamToolkitRemoteDir || '/SteamBackups',
      pinnedCount: this._pinnedSet().size,
    };
  }

  async start() {
    if (this.server) {
      this._writeDiscovery(true);
      return;
    }
    this.server = http.createServer((req, res) => {
      this._handle(req, res).catch((e) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e?.errorMessage || e?.message || String(e) }));
      });
    });
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.port = this.server.address().port;
        resolve();
      });
    });
    this._writeDiscovery(true);
    this.engine.log(`Ponte local SteamToolkitMRM pronta na porta ${this.port}.`);
  }

  async stop() {
    this._writeDiscovery(false);
    if (!this.server) return;
    await new Promise((r) => this.server.close(r));
    this.server = null;
    this.port = 0;
  }

  _authOk(req) {
    const h = String(req.headers.authorization || '');
    const m = h.match(/^Bearer\s+(.+)$/i);
    if (!m) return false;
    const a = Buffer.from(m[1]);
    const b = Buffer.from(this.token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  _readJson(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on('data', (c) => {
        total += c.length;
        if (total > 2 * 1024 * 1024) { req.destroy(); reject(new Error('Payload muito grande')); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
        catch { reject(new Error('JSON inválido')); }
      });
      req.on('error', reject);
    });
  }

  _json(res, code, obj) {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  }

  async _handle(req, res) {
    if (!this._authOk(req)) return this._json(res, 401, { ok: false, error: 'Não autorizado' });
    const url = (req.url || '').split('?')[0];

    if (req.method === 'GET' && url === '/api/bridge/status') {
      return this._json(res, 200, {
        ok: true,
        connected: !!(this.engine.tg && this.engine.tg.peer),
        user: this.engine.user?.name || '',
        dirs: this.engine.listarPastasTeleDisco(),
        pinnedCount: this._pinnedSet().size,
      });
    }

    if (req.method === 'GET' && url === '/api/bridge/list') {
      const qs = new URLSearchParams((req.url || '').split('?')[1] || '');
      let base = String(qs.get('remoteDir') || '/SteamBackups').trim().replace(/\\/g, '/');
      if (!base.startsWith('/')) base = '/' + base;
      const cleanBase = norm(base);
      const children = this.engine.index.children.get(keyOf(cleanBase));
      const items = [];
      if (children) {
        for (const ck of children) {
          const nd = this.engine.index.nodes.get(ck);
          if (nd && nd.path) items.push(baseOf(nd.path));
        }
      }
      return this._json(res, 200, { ok: true, remoteDir: cleanBase, items });
    }

    if (req.method === 'POST' && url === '/api/bridge/upload') {
      const body = await this._readJson(req);
      const r = await this._enqueue(() => this._uploadBackup(body));
      return this._json(res, 200, { ok: true, ...r });
    }

    if (req.method === 'POST' && url === '/api/bridge/pin') {
      const body = await this._readJson(req);
      const remotePath = this._resolverRemoteBackup(body.remoteDir, body.backupName);
      const set = this._pinnedSet();
      const k = keyOf(remotePath);
      if (body.pinned) set.add(k);
      else set.delete(k);
      this._savePinned(set);
      this.engine.log(`SteamToolkitMRM: backup "${remotePath}" ${body.pinned ? 'fixado (protegido)' : 'desfixado'}.`);
      return this._json(res, 200, { ok: true, remotePath, pinned: !!body.pinned });
    }

    if (req.method === 'POST' && url === '/api/bridge/cleanup') {
      const body = await this._readJson(req);
      const remotePath = this._resolverRemoteBackup(body.remoteDir, body.backupName);
      if (this.isPinned(remotePath)) {
        this.engine.log(`SteamToolkitMRM: cleanup ignorado para "${remotePath}" (backup fixado/protegido).`);
        return this._json(res, 200, { ok: true, skipped: true, reason: 'pinned', remotePath });
      }
      const r = await this._enqueue(() => this._cleanupBackup(remotePath));
      return this._json(res, 200, { ok: true, ...r });
    }

    return this._json(res, 404, { ok: false, error: 'Rota não encontrada' });
  }

  _enqueue(fn) {
    const p = this._queue.then(fn, fn);
    this._queue = p.catch(() => {});
    return p;
  }

  _resolverRemoteBackup(remoteDir, backupName) {
    let base = String(remoteDir || '/SteamBackups').trim().replace(/\\/g, '/');
    if (!base.startsWith('/')) base = '/' + base;
    const cleanBase = norm(base);
    const name = String(backupName || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').trim();
    if (!name) throw new Error('backupName obrigatório.');
    return norm((cleanBase === '/' ? '' : cleanBase) + '/' + name);
  }

  async _uploadUmArquivo(localPath, destPath) {
    const fsp = fs.promises;
    const st = await fsp.stat(localPath);
    const destDir = parentOf(destPath);
    const name = baseOf(destPath);

    if (destDir !== '/') {
      let cur = '';
      for (const seg of destDir.split('/').filter(Boolean)) {
        cur += '/' + seg;
        if (!this.engine.index.get(cur)) {
          this.engine.index.mkdirp(cur, true);
          this.engine.index.changed();
          if (this.engine.pastas) this.engine.pastas.aoCriarPasta(cur);
        }
      }
    }

    const cryptoCfg = {
      modo: this.engine.config.cryptoModo || 'desligada',
      alg: this.engine.config.cryptoAlg || 'aes-256-ctr',
      pastas: this.engine.config.cryptoPastas || '/Cofre',
      senha: this.engine.config.cryptoSenha || '',
    };
    const encCtx = deveCriptografar(destPath, cryptoCfg) && st.size > 0
      ? novoMetaCripto(cryptoCfg.senha, cryptoCfg.alg)
      : null;
    const cipher = encCtx ? criarTransformCripto(encCtx.key, encCtx.meta, 0) : null;
    const id = encCtx ? crypto.randomBytes(6).toString('hex') : null;
    const ramKB = Math.max(512, Math.min(2097152, Number(this.engine.config.ramUploadKB) || 131072));

    let fh = null;
    const parts = [];
    let ref = null;
    try {
      ref = this.engine.pastas ? await this.engine.pastas.canalPara(destPath) : null;
      if (st.size > 0) {
        fh = await fsp.open(localPath, 'r');
        let filePos = 0;
        const readExact = async (n) => {
          const buf = Buffer.allocUnsafe(n);
          let off = 0;
          while (off < n) {
            const { bytesRead } = await fh.read(buf, off, n - off, filePos);
            if (!bytesRead) throw new Error('Leitura interrompida.');
            off += bytesRead;
            filePos += bytesRead;
          }
          return cipher ? cipher.update(buf) : buf;
        };
        const numParts = Math.ceil(st.size / PART_SIZE);
        let sent = 0;
        for (let i = 0; i < numParts; i++) {
          const partLen = Math.min(PART_SIZE, st.size - sent);
          const partName = encCtx
            ? `${id}.p${String(i + 1).padStart(3, '0')}.enc`
            : (numParts > 1 ? `${name}.parte${String(i + 1).padStart(3, '0')}` : name);
          const caption = encCtx
            ? `🔒 TeleDisco (criptografado)${numParts > 1 ? ` (${i + 1}/${numParts})` : ''}`
            : `📁 ${destPath}${numParts > 1 ? ` (parte ${i + 1}/${numParts})` : ''}`;

          let uploadLen = partLen;
          let readerFn = readExact;
          if (encCtx) {
            const trailer = gerarTrailerCripto(encCtx.meta, encCtx.key, { origName: name, partIdx: i, totalParts: numParts, partOffset: sent });
            uploadLen = partLen + trailer.length;
            let bodyLeft = partLen, trOff = 0;
            readerFn = async (n) => {
              if (bodyLeft >= n) { bodyLeft -= n; return readExact(n); }
              const chunks = [];
              if (bodyLeft > 0) { chunks.push(await readExact(bodyLeft)); n -= bodyLeft; bodyLeft = 0; }
              if (n > 0) { chunks.push(trailer.subarray(trOff, trOff + n)); trOff += n; }
              return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
            };
          }
          const r = await this.engine.tg.uploadStreamPart(readerFn, uploadLen, partName, caption, null, ref, ramKB);
          sent += partLen;
          parts.push(ref ? { msgId: r.msgId, size: partLen, chat: ref, dono: true } : { msgId: r.msgId, size: partLen });
        }
      }
      const old = this.engine.index.putFile(destPath, { size: st.size, parts, mtime: st.mtimeMs, enc: encCtx ? encCtx.meta : undefined });
      await this.engine.apagarOrfas(old).catch(() => {});
    } catch (e) {
      if (parts.length) this.engine.tg.deleteMessages(parts.map((x) => x.msgId), ref).catch(() => {});
      throw e;
    } finally {
      if (fh) await fh.close().catch(() => {});
    }
  }

  async _uploadBackup({ localPath, metaPath, remoteDir, backupName, pinned, deleteLocalAfter, skipIfExists }) {
    if (!this.engine.tg || !this.engine.tg.peer) throw new Error('TeleDisco não conectado ao Telegram.');
    const full = String(localPath || '').trim();
    if (!full || !fs.existsSync(full)) throw new Error('Arquivo ou pasta de backup não encontrado no PC.');
    const st = fs.statSync(full);
    const baseName = backupName || path.basename(full);
    const remoteTarget = this._resolverRemoteBackup(remoteDir, baseName);

    if (skipIfExists && this.engine.index.get(remoteTarget)) {
      if (pinned) {
        const set = this._pinnedSet();
        set.add(keyOf(remoteTarget));
        this._savePinned(set);
      }
      if (deleteLocalAfter) {
        try {
          if (st.isDirectory()) fs.rmSync(full, { recursive: true, force: true });
          else fs.rmSync(full, { force: true });
          if (metaPath && fs.existsSync(metaPath)) fs.rmSync(metaPath, { force: true });
        } catch {}
      }
      return { remotePath: remoteTarget, enviados: 0, skipped: true };
    }

    let enviados = 0;
    if (st.isDirectory()) {
      const fsp = fs.promises;
      const walk = async (dir) => {
        const entries = await fsp.readdir(dir, { withFileTypes: true });
        for (const ent of entries) {
          const p = path.join(dir, ent.name);
          if (ent.isDirectory()) await walk(p);
          else if (ent.isFile()) {
            const rel = path.relative(full, p).replace(/\\/g, '/');
            await this._uploadUmArquivo(p, norm(remoteTarget + '/' + rel));
            enviados++;
          }
        }
      };
      await walk(full);
    } else {
      await this._uploadUmArquivo(full, remoteTarget);
      enviados++;
      if (metaPath && fs.existsSync(metaPath)) {
        const metaDest = norm((parentOf(remoteTarget) === '/' ? '' : parentOf(remoteTarget)) + '/' + path.basename(metaPath));
        await this._uploadUmArquivo(metaPath, metaDest);
        enviados++;
      }
    }

    this.engine.index.saveNow();
    if (pinned) {
      const set = this._pinnedSet();
      set.add(keyOf(remoteTarget));
      this._savePinned(set);
    }

    if (deleteLocalAfter) {
      try {
        if (st.isDirectory()) fs.rmSync(full, { recursive: true, force: true });
        else fs.rmSync(full, { force: true });
        if (metaPath && fs.existsSync(metaPath)) fs.rmSync(metaPath, { force: true });
      } catch (e) {
        this.engine.log('SteamToolkitMRM: backup enviado, mas falhou ao remover cópia local:', e.message);
      }
    }

    this.engine.log(`SteamToolkitMRM: backup "${baseName}" enviado para ${remoteTarget} (${enviados} arquivo(s)${deleteLocalAfter ? ', removido do PC' : ''}).`);
    this.engine._emit();
    return { remotePath: remoteTarget, enviados };
  }

  async _cleanupBackup(remotePath) {
    const clean = norm(remotePath);
    const node = this.engine.index.get(clean);
    let apagados = 0;
    if (node) {
      const removed = this.engine.index.remove(clean);
      await this.engine.apagarOrfas(removed).catch(() => {});
      apagados++;
    }
    // Se for arquivo comprimido, limpa também o .meta.json irmão
    const metaSibling = clean.replace(/\.[^/.]+$/, '.meta.json');
    if (metaSibling !== clean && this.engine.index.get(metaSibling)) {
      const rem2 = this.engine.index.remove(metaSibling);
      await this.engine.apagarOrfas(rem2).catch(() => {});
      apagados++;
    }
    if (apagados) {
      this.engine.index.saveNow();
      this.engine.log(`SteamToolkitMRM: backup antigo "${clean}" removido do TeleDisco (não fixado).`);
      this.engine._emit();
    }
    return { deleted: apagados > 0, remotePath: clean };
  }

  /** Ativa a sincronia no SteamToolkitMRM se estiver instalado, ou retorna { needInstall: true, githubUrl }. */
  async conectarSteamToolkit(remoteDir = '/SteamBackups') {
    const st = encontrarSteamToolkit();
    if (!st.installed) {
      return { ok: false, needInstall: true, githubUrl: st.githubUrl };
    }
    if (this.engine.tg && this.engine.tg.peer) {
      await this.engine.criarPastaTeleDisco(remoteDir).catch(() => {});
    }
    const targetSettings = st.settingsPath || path.join(process.env.LOCALAPPDATA || '', 'SteamToolkitMRM', 'settings.json');
    try {
      fs.mkdirSync(path.dirname(targetSettings), { recursive: true });
      let cfg = {};
      if (fs.existsSync(targetSettings)) {
        cfg = JSON.parse(fs.readFileSync(targetSettings, 'utf8'));
      }
      cfg.TeleDiscoMode = cfg.TeleDiscoMode && cfg.TeleDiscoMode !== 'local' ? cfg.TeleDiscoMode : 'both';
      cfg.TeleDiscoRemoteDir = norm(remoteDir || '/SteamBackups');
      cfg.TeleDiscoSyncCleanup = cfg.TeleDiscoSyncCleanup !== undefined ? cfg.TeleDiscoSyncCleanup : true;
      fs.writeFileSync(targetSettings, JSON.stringify(cfg, null, 2));
    } catch (e) {
      this.engine.log('Não consegui atualizar settings.json do SteamToolkitMRM:', e.message);
    }
    const finalDir = norm(remoteDir || '/SteamBackups');
    this.engine.config.steamToolkitConectado = true;
    this.engine.config.steamToolkitRemoteDir = finalDir;
    this.engine.saveConfig(this.engine.config);
    this.engine._emit();
    return { ok: true, needInstall: false, settingsPath: targetSettings, remoteDir: finalDir };
  }
}

module.exports = { BridgeServer, encontrarSteamToolkit, STEAM_TOOLKIT_GITHUB, TELEDISCO_GITHUB };
