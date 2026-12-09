'use strict';
// Partilha P2P de arquivos e pastas com expiração, limite de downloads, PIN/senha,
// Link Direto Web (Cloudflare Quick Tunnel + Rede Local + Streaming ZIP) e Passe TeleDisco (.tdshare offline do remetente).
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { norm, keyOf, baseOf } = require('./index-store');
const { validarChave, criarTransformCripto } = require('./cripto');
const { PART_SIZE } = require('./webdav');
const E2E_CLIENT_JS = require('./p2p-e2e-client');

const esc = (s) => String(s || '').replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&#39;', '"': '&quot;' }[c]));
const fmtBytes = (b) => {
  if (!b) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(b) / Math.log(1024)), u.length - 1);
  return (b / 1024 ** i).toFixed(i ? 1 : 0).replace('.', ',') + ' ' + u[i];
};

const MIME_MAP = {
  '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
  '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.zip': 'application/zip',
};

// Tabela CRC32 rápida para streaming ZIP sem usar disco
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();
function crc32Update(crc, buf) {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function ipLocalLAN() {
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal && /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ni.address)) {
        return ni.address;
      }
    }
  }
  return '127.0.0.1';
}

function hashPin(pin, saltHex) {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(String(pin), Buffer.from(salt, 'hex'), 32).toString('hex');
  return { salt, hash: h };
}
function verificarPin(pin, salt, hashEsperado) {
  try {
    const h = crypto.scryptSync(String(pin || ''), Buffer.from(salt, 'hex'), 32);
    const esp = Buffer.from(hashEsperado, 'hex');
    return h.length === esp.length && crypto.timingSafeEqual(h, esp);
  } catch { return false; }
}

class GerenciadorPartilha {
  /**
   * @param {object} o
   * @param {import('./engine').Engine} o.engine
   * @param {string} o.dataDir
   * @param {string} o.cloudflaredPath
   */
  constructor({ engine, dataDir, cloudflaredPath }) {
    this.e = engine;
    this.dataDir = dataDir;
    this.cloudflaredPath = cloudflaredPath;
    this.arqStore = path.join(dataDir, 'partilhas.json');
    this.partilhas = new Map(); // id -> share
    this._carregar();
    this.httpServer = null;
    this.port = 0;
    this.tunnelProc = null;
    this.tunnelUrl = null;
    this.tunnelStatus = 'parado'; // parado | iniciando | ativo | erro
    this.tunnelErro = '';
    this._secretCookie = crypto.randomBytes(32);
    this._tentativasPin = new Map(); // ip:id -> {n, ate}
    this._sessoesDownload = new Map(); // ip:id -> timestamp (evita contar múltiplos Range requests como vários downloads)
    this._tLimpeza = setInterval(() => this._verificarExpiradas().catch(() => {}), 30 * 1000);
  }

  get index() { return this.e.index; }
  get tg() { return this.e.tg; }
  log(...a) { this.e.log(...a); }

  _carregar() {
    try {
      const arr = JSON.parse(fs.readFileSync(this.arqStore, 'utf8'));
      if (Array.isArray(arr)) for (const s of arr) if (s && s.id) this.partilhas.set(s.id, s);
    } catch {}
  }

  _salvar() {
    try {
      const tmp = this.arqStore + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify([...this.partilhas.values()], null, 2), 'utf8');
      fs.renameSync(tmp, this.arqStore);
    } catch {}
  }

  info() {
    const lanIp = ipLocalLAN();
    const lista = [...this.partilhas.values()]
      .sort((a, b) => (b.criadoEm || 0) - (a.criadoEm || 0))
      .map((s) => {
        const expirada = this._estaExpirada(s);
        const frag = s.e2eKey ? `#k=${Buffer.from(s.e2eKey, 'hex').toString('base64url')}` : '';
        const urlLocal = this.port && s.modo === 'web' ? `http://${lanIp}:${this.port}/s/${s.token}${frag}` : null;
        const urlPublica = this.tunnelUrl && s.modo === 'web' ? `${this.tunnelUrl}/s/${s.token}${frag}` : null;
        return {
          id: s.id,
          modo: s.modo, // 'web' | 'tdshare'
          origem: s.origem || 'td',
          e2e: !!s.e2eKey,
          path: s.path,
          nome: s.nome,
          isDir: !!s.isDir,
          bytes: s.bytes || 0,
          totalItens: s.totalItens || 1,
          criadoEm: s.criadoEm,
          expiresAt: s.expiresAt || null,
          maxDownloads: s.maxDownloads || 0,
          downloads: s.downloads || 0,
          temPin: !!s.pinHash,
          expirada,
          urlPublica,
          urlLocal,
          codigoTdShare: s.codigoTdShare || null,
        };
      });
    return {
      tunnelStatus: this.tunnelStatus,
      tunnelUrl: this.tunnelUrl,
      tunnelErro: this.tunnelErro,
      port: this.port,
      ativas: lista,
      progresso: this._prog || null,
    };
  }

  _estaExpirada(s) {
    if (!s || s.revogada) return true;
    if (s.expiresAt && Date.now() >= s.expiresAt) return true;
    if (s.maxDownloads > 0 && (s.downloads || 0) >= s.maxDownloads) return true;
    return false;
  }

  async iniciarSeNecessario() {
    await this._verificarExpiradas();
    const temWebAtiva = [...this.partilhas.values()].some((s) => s.modo === 'web' && !this._estaExpirada(s));
    if (temWebAtiva) this.garantirTunel().catch(() => {});
  }

  async _verificarExpiradas() {
    let mudou = false;
    for (const [id, s] of [...this.partilhas.entries()]) {
      if (!this._estaExpirada(s)) continue;
      if (s.modo === 'tdshare' && s.channelRef && !s.canalApagado && this.tg && this.tg.peer) {
        await this.tg.apagarCanalPartilha(s.channelRef).catch(() => {});
        s.canalApagado = true;
      }
      this.partilhas.delete(id);
      mudou = true;
      this.log(`Partilha expirada e encerrada: ${s.nome}`);
    }
    if (mudou) {
      this._salvar();
      this._pararTunelSeOcioso();
      this.e._emit();
    }
  }

  _pararTunelSeOcioso() {
    const temWebAtiva = [...this.partilhas.values()].some((s) => s.modo === 'web' && !this._estaExpirada(s));
    if (!temWebAtiva && this.tunnelProc) {
      try { this.tunnelProc.kill(); } catch {}
      this.tunnelProc = null;
      this.tunnelUrl = null;
      this.tunnelStatus = 'parado';
      this.e._emit();
    }
  }

  async _garantirServidorHttp() {
    if (this.httpServer) return this.port;
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => this._tratarHttp(req, res).catch((e) => {
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Erro interno: ' + (e.message || e));
      }));
      srv.on('error', reject);
      srv.listen(0, '0.0.0.0', () => {
        this.httpServer = srv;
        this.port = srv.address().port;
        resolve(this.port);
      });
    });
  }

  async garantirTunel() {
    await this._garantirServidorHttp();
    if (this.tunnelUrl && this.tunnelProc) return this.tunnelUrl;
    if (this._tunnelPromise) return this._tunnelPromise;
    if (!this.cloudflaredPath || !fs.existsSync(this.cloudflaredPath)) {
      this.tunnelStatus = 'erro';
      this.tunnelErro = 'Componente cloudflared.exe não encontrado (apenas link de rede local Wi-Fi disponível).';
      this.e._emit();
      return null;
    }

    this._tunnelPromise = new Promise((resolve) => {
      this.tunnelStatus = 'iniciando';
      this.tunnelErro = '';
      this.e._emit();
      const proc = spawn(this.cloudflaredPath, ['tunnel', '--url', `http://127.0.0.1:${this.port}`, '--no-autoupdate'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.tunnelProc = proc;
      let resolvido = false;
      const timer = setTimeout(() => {
        if (!resolvido) {
          resolvido = true;
          if (!this.tunnelUrl) {
            this.tunnelStatus = 'erro';
            this.tunnelErro = 'Tempo esgotado iniciando túnel público (o link de rede local continua ativo).';
            this.e._emit();
          }
          resolve(this.tunnelUrl);
        }
      }, 20000);

      const onOut = (chunk) => {
        const txt = chunk.toString('utf8');
        const m = txt.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (m && !this.tunnelUrl) {
          this.tunnelUrl = m[0];
          this.tunnelStatus = 'ativo';
          this.log('Túnel P2P público ativo:', this.tunnelUrl);
          this.e._emit();
          if (!resolvido) { resolvido = true; clearTimeout(timer); resolve(this.tunnelUrl); }
        }
      };
      proc.stdout.on('data', onOut);
      proc.stderr.on('data', onOut);
      proc.on('exit', () => {
        if (this.tunnelProc === proc) {
          this.tunnelProc = null;
          this.tunnelUrl = null;
          this.tunnelStatus = 'parado';
          this.e._emit();
        }
        if (!resolvido) { resolvido = true; clearTimeout(timer); resolve(null); }
      });
    }).finally(() => { this._tunnelPromise = null; });

    return this._tunnelPromise;
  }

  _coletarArquivos(alvoPath, origem = 'td') {
    if (origem === 'pc') {
      if (!alvoPath || !fs.existsSync(alvoPath)) throw new Error('Arquivo ou pasta do PC não encontrado (foi movido ou apagado?).');
      const st = fs.statSync(alvoPath);
      const nomePc = path.basename(alvoPath) || alvoPath;
      if (!st.isDirectory()) {
        return { node: { path: alvoPath }, nome: nomePc, isDir: false, arquivos: [{ rel: nomePc, node: { size: st.size, local: alvoPath, path: alvoPath } }], bytes: st.size };
      }
      const arquivos = [];
      let bytes = 0;
      const walk = (d, relBase) => {
        let itens = [];
        try { itens = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const it of itens) {
          const full = path.join(d, it.name);
          const rel = relBase ? `${relBase}/${it.name}` : it.name;
          if (it.isDirectory()) walk(full, rel);
          else if (it.isFile()) {
            let sz = 0;
            try { sz = fs.statSync(full).size; } catch { continue; }
            arquivos.push({ rel, node: { size: sz, local: full, path: full } });
            bytes += sz;
            if (arquivos.length > 20000) throw new Error('Pasta grande demais para partilhar (mais de 20.000 arquivos).');
          }
        }
      };
      walk(alvoPath, '');
      if (!arquivos.length) throw new Error('Esta pasta do PC está vazia.');
      arquivos.sort((a, b) => a.rel.localeCompare(b.rel, 'pt-BR'));
      return { node: { path: alvoPath }, nome: nomePc, isDir: true, arquivos, bytes };
    }
    const node = this.index.get(alvoPath);
    if (!node) throw new Error('Arquivo ou pasta não encontrado na unidade.');
    if (node.type === 'file') {
      return { node, isDir: false, arquivos: [{ rel: baseOf(node.path), node }], bytes: node.size || 0 };
    }
    const baseLen = node.path === '/' ? 1 : node.path.length + 1;
    const arquivos = [];
    let bytes = 0;
    const walk = (k) => {
      for (const ck of this.index.children.get(k) || []) {
        const nd = this.index.nodes.get(ck);
        if (!nd) continue;
        if (nd.type === 'dir') walk(ck);
        else {
          arquivos.push({ rel: nd.path.slice(baseLen), node: nd });
          bytes += nd.size || 0;
        }
      }
    };
    walk(keyOf(node.path));
    if (!arquivos.length) throw new Error('Esta pasta está vazia.');
    arquivos.sort((a, b) => a.rel.localeCompare(b.rel, 'pt-BR'));
    return { node, isDir: true, arquivos, bytes };
  }

  /** Cria uma nova partilha (modo 'web' = Link Direto P2P no navegador | modo 'tdshare' = Passe TeleDisco). */
  /** Lê bytes [start,end] de um item (arquivo local do PC ou arquivo da unidade no Telegram, já descriptografado). */
  async *_lerItem(node, start, end) {
    if (end < start) return;
    if (node.local) {
      const rs = fs.createReadStream(node.local, { start, end, highWaterMark: 1024 * 1024 });
      for await (const c of rs) yield c;
      return;
    }
    let decipher = null;
    if (node.enc) {
      const k = validarChave(this.e.config.cryptoSenha || '', node.enc);
      decipher = criarTransformCripto(k, node.enc, start);
    }
    let partStart = 0;
    for (const part of node.parts || []) {
      const partEnd = partStart + part.size - 1;
      if (partEnd >= start && partStart <= end) {
        const ps = Math.max(start, partStart) - partStart;
        const pe = Math.min(end, partEnd) - partStart;
        for await (const raw of this.tg.readRange(part, ps, pe)) yield decipher ? decipher.update(raw) : raw;
      }
      partStart += part.size;
    }
  }

  async criarPartilha({ path: alvoPath, origem = 'td', modo = 'web', expiraHoras = 24, maxDownloads = 0, pin = '' }) {
    origem = origem === 'pc' ? 'pc' : 'td';
    if (!this.tg || !this.tg.peer) throw new Error('Conecte ao Telegram primeiro.');
    const col = this._coletarArquivos(alvoPath, origem);
    const { node, isDir, arquivos, bytes } = col;
    // Se algum arquivo estiver criptografado na unidade, confere se a senha local está configurada
    if (arquivos.some((x) => x.node.enc)) {
      const sLocal = this.e.config.cryptoSenha || '';
      if (!sLocal) throw new Error('Esta seleção contém arquivos criptografados: configure sua senha em Configurações primeiro.');
      validarChave(sLocal, arquivos.find((x) => x.node.enc).node.enc);
    }

    const hrs = Number(expiraHoras) || 0;
    const expiresAt = hrs > 0 ? Date.now() + Math.round(hrs * 3600 * 1000) : null;
    const maxDl = Math.max(0, parseInt(maxDownloads, 10) || 0);
    const pinClean = String(pin || '').trim();
    const pinData = pinClean ? hashPin(pinClean) : null;
    const nome = col.nome || (node.path === '/' ? 'Disco Completo' : baseOf(node.path));
    const id = crypto.randomBytes(6).toString('hex');

    if (modo === 'web') {
      const token = crypto.randomBytes(18).toString('base64url');
      const registro = {
        id,
        modo: 'web',
        origem,
        e2eKey: crypto.randomBytes(32).toString('hex'),
        token,
        path: node.path,
        nome,
        isDir,
        bytes,
        totalItens: arquivos.length,
        criadoEm: Date.now(),
        expiresAt,
        maxDownloads: maxDl,
        downloads: 0,
        pinSalt: pinData ? pinData.salt : null,
        pinHash: pinData ? pinData.hash : null,
      };
      this.partilhas.set(id, registro);
      this._salvar();
      await this.garantirTunel();
      this.log(`Partilha P2P Web criada para "${nome}" (${hrs > 0 ? hrs + 'h' : 'sem expiração'}).`);
      this.e._emit();
      return this.info().ativas.find((x) => x.id === id);
    }

    // Modo 2: Passe TeleDisco-para-TeleDisco (.tdshare — funciona mesmo com o PC do remetente desligado)
    if (this._criandoPasse) throw new Error('Já existe um Passe TeleDisco sendo preparado. Aguarde concluir.');
    this._criandoPasse = true;
    this._prog = { etapa: `Criando canal temporário para "${nome}"...`, done: 0, total: bytes };
    this.e._emit();

    let channelRef = null;
    try {
      const ch = await this.tg.criarCanalPartilha({
        titulo: nome,
        expireDate: expiresAt,
        usageLimit: maxDl > 0 ? maxDl : undefined,
      });
      channelRef = ch.ref;
      const shareKey = crypto.randomBytes(32);
      const ramKB = Math.max(512, Math.min(2097152, Number(this.e.config.ramUploadKB) || 131072));
      const senhaLocal = this.e.config.cryptoSenha || '';
      const itensPasse = [];
      let globalDone = 0;

      for (let idxArq = 0; idxArq < arquivos.length; idxArq++) {
        const { rel, node: arqNode } = arquivos[idxArq];
        const fSize = arqNode.size || 0;
        const fIv = crypto.randomBytes(16);
        if (fSize === 0 || (!arqNode.local && (!arqNode.parts || !arqNode.parts.length))) {
          itensPasse.push({ rel, size: 0, iv: fIv.toString('hex'), parts: [] });
          continue;
        }

        let decipherLocal = null;
        if (arqNode.enc) {
          const kLocal = validarChave(senhaLocal, arqNode.enc);
          decipherLocal = criarTransformCripto(kLocal, arqNode.enc, 0);
        }
        const cipherShare = criarTransformCripto(shareKey, { alg: 'aes-256-ctr', iv: fIv.toString('hex') }, 0);
        const self = this;
        async function* lerClaro() {
          yield* self._lerItem(arqNode, 0, fSize - 1);
        }
        const it = lerClaro()[Symbol.asyncIterator]();
        let pending = Buffer.alloc(0);
        const readExact = async (n) => {
          const chunks = [];
          let got = 0;
          if (pending.length) {
            if (pending.length >= n) {
              const out = pending.subarray(0, n);
              pending = pending.subarray(n);
              return cipherShare.update(out);
            }
            chunks.push(pending);
            got += pending.length;
            pending = Buffer.alloc(0);
          }
          while (got < n) {
            const { value, done } = await it.next();
            if (done) throw new Error('Leitura interrompida ao preparar partilha.');
            const b = Buffer.isBuffer(value) ? value : Buffer.from(value);
            const need = n - got;
            if (b.length > need) {
              chunks.push(b.subarray(0, need));
              pending = b.subarray(need);
              got += need;
            } else {
              chunks.push(b);
              got += b.length;
            }
          }
          const raw = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, n);
          return cipherShare.update(raw);
        };

        const numParts = Math.ceil(fSize / PART_SIZE);
        const novasPartes = [];
        let sentArq = 0;
        for (let p = 0; p < numParts; p++) {
          const pLen = Math.min(PART_SIZE, fSize - sentArq);
          const pName = `${crypto.randomBytes(5).toString('hex')}.p${String(p + 1).padStart(3, '0')}.tds`;
          const r = await this.tg.uploadStreamPart(readExact, pLen, pName, '🔗 Passe TeleDisco MRM', (frac) => {
            this._prog = {
              etapa: `Preparando passe (${idxArq + 1}/${arquivos.length}): ${baseOf(rel)}`,
              done: globalDone + sentArq + Math.round(frac * pLen),
              total: bytes,
            };
            this.e._emit();
          }, channelRef, ramKB);
          sentArq += pLen;
          novasPartes.push({ msgId: r.msgId, size: pLen });
        }
        globalDone += fSize;
        itensPasse.push({ rel, size: fSize, iv: fIv.toString('hex'), parts: novasPartes });
      }

      // Empacota o código TDSHARE1 (cifrado com AES-256-GCM se tiver PIN!)
      const coreObj = {
        v: 1,
        nome,
        isDir,
        bytes,
        expiresAt,
        inviteHash: ch.inviteHash,
        shareKey: shareKey.toString('hex'),
        itens: itensPasse,
      };
      const comprimido = zlib.deflateRawSync(Buffer.from(JSON.stringify(coreObj), 'utf8'));
      let envelope;
      if (pinClean) {
        const pSalt = crypto.randomBytes(16);
        const pIv = crypto.randomBytes(12);
        const pKey = crypto.scryptSync(pinClean, pSalt, 32);
        const gcm = crypto.createCipheriv('aes-256-gcm', pKey, pIv);
        const ct = Buffer.concat([gcm.update(comprimido), gcm.final()]);
        const tag = gcm.getAuthTag();
        envelope = { p: 1, s: pSalt.toString('base64url'), i: pIv.toString('base64url'), t: tag.toString('base64url'), d: ct.toString('base64url') };
      } else {
        envelope = { p: 0, d: comprimido.toString('base64url') };
      }
      const codigoTdShare = 'TDSHARE1:' + Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64url');

      const registro = {
        id,
        modo: 'tdshare',
        origem,
        path: node.path,
        nome,
        isDir,
        bytes,
        totalItens: arquivos.length,
        criadoEm: Date.now(),
        expiresAt,
        maxDownloads: maxDl,
        downloads: 0,
        pinHash: pinData ? pinData.hash : null,
        channelRef,
        codigoTdShare,
      };
      this.partilhas.set(id, registro);
      this._salvar();
      this.log(`Passe TeleDisco criado para "${nome}" (funciona mesmo com seu PC desligado).`);
      return this.info().ativas.find((x) => x.id === id);
    } catch (e) {
      if (channelRef) await this.tg.apagarCanalPartilha(channelRef).catch(() => {});
      throw e;
    } finally {
      this._criandoPasse = false;
      this._prog = null;
      this.e._emit();
    }
  }

  /** Recebe e baixa um Passe TeleDisco (TDSHARE1:... ou arquivo .tdshare) enviado por um amigo. */
  async receberPasse({ codigo, pin = '', destinoModo = 'pc', pastaLocal = '' }) {
    if (!this.tg || !this.tg.peer) throw new Error('Conecte ao Telegram primeiro.');
    let raw = String(codigo || '').trim();
    if (!raw) throw new Error('Cole o código TDSHARE1:... ou carregue um arquivo .tdshare.');
    if (!raw.startsWith('TDSHARE1:')) throw new Error('Código ou arquivo .tdshare inválido.');

    let envelope;
    try {
      envelope = JSON.parse(Buffer.from(raw.slice('TDSHARE1:'.length), 'base64url').toString('utf8'));
    } catch {
      throw new Error('Formato do passe .tdshare corrompido.');
    }

    let comprimido;
    if (envelope.p === 1) {
      if (!pin) throw new Error('Esta partilha é protegida por PIN/senha. Digite o PIN informado pelo seu amigo.');
      try {
        const pKey = crypto.scryptSync(String(pin).trim(), Buffer.from(envelope.s, 'base64url'), 32);
        const gcm = crypto.createDecipheriv('aes-256-gcm', pKey, Buffer.from(envelope.i, 'base64url'));
        gcm.setAuthTag(Buffer.from(envelope.t, 'base64url'));
        comprimido = Buffer.concat([gcm.update(Buffer.from(envelope.d, 'base64url')), gcm.final()]);
      } catch {
        throw new Error('PIN / senha incorreta para este Passe TeleDisco.');
      }
    } else {
      comprimido = Buffer.from(envelope.d, 'base64url');
    }

    const dados = JSON.parse(zlib.inflateRawSync(comprimido).toString('utf8'));
    if (dados.expiresAt && Date.now() >= dados.expiresAt) {
      throw new Error('Este Passe TeleDisco já expirou.');
    }

    this._prog = { etapa: `Acessando partilha "${dados.nome}"...`, done: 0, total: dados.bytes || 0 };
    this.e._emit();

    let chRef;
    try {
      chRef = await this.tg.entrarCanalPartilha(dados.inviteHash);
    } catch (e) {
      this._prog = null;
      this.e._emit();
      throw new Error('Esta partilha foi revogada, atingiu o limite ou expirou no Telegram.');
    }

    const shareKey = Buffer.from(dados.shareKey, 'hex');
    let globalDone = 0;
    try {
      if (destinoModo === 'unidade') {
        // Salva na própria unidade TeleDisco em /Recebidos/<nome>
        const pastaBase = dados.isDir ? `/Recebidos/${dados.nome}` : '/Recebidos';
        this.index.mkdirp(pastaBase, true);
        const ramKB = Math.max(512, Math.min(2097152, Number(this.e.config.ramUploadKB) || 131072));
        for (let idx = 0; idx < dados.itens.length; idx++) {
          const it = dados.itens[idx];
          const destPath = norm(`${pastaBase}/${it.rel}`);
          this.index.mkdirp(path.posix.dirname(destPath), true);
          if (!it.size || !it.parts.length) {
            this.index.putFile(destPath, { size: 0, parts: [] });
            continue;
          }
          const decipher = criarTransformCripto(shareKey, { alg: 'aes-256-ctr', iv: it.iv }, 0);
          const tg = this.tg;
          async function* lerRemoto() {
            for (const pt of it.parts) {
              for await (const b of tg.readRange({ msgId: pt.msgId, size: pt.size, chat: chRef }, 0, pt.size - 1)) {
                yield decipher.update(b);
              }
            }
          }
          const gen = lerRemoto()[Symbol.asyncIterator]();
          let pend = Buffer.alloc(0);
          const readExact = async (n) => {
            const cks = []; let got = 0;
            if (pend.length) {
              if (pend.length >= n) { const o = pend.subarray(0, n); pend = pend.subarray(n); return o; }
              cks.push(pend); got += pend.length; pend = Buffer.alloc(0);
            }
            while (got < n) {
              const { value, done } = await gen.next();
              if (done) throw new Error('Transferência incompleta.');
              const b = Buffer.isBuffer(value) ? value : Buffer.from(value);
              const need = n - got;
              if (b.length > need) { cks.push(b.subarray(0, need)); pend = b.subarray(need); got += need; }
              else { cks.push(b); got += b.length; }
            }
            return cks.length === 1 ? cks[0] : Buffer.concat(cks, n);
          };
          const refMeu = await this.e.pastas.canalPara(destPath);
          const numP = Math.ceil(it.size / PART_SIZE);
          const minhasPartes = [];
          let sent = 0;
          for (let p = 0; p < numP; p++) {
            const pLen = Math.min(PART_SIZE, it.size - sent);
            const pName = numP > 1 ? `${baseOf(destPath)}.parte${String(p + 1).padStart(3, '0')}` : baseOf(destPath);
            const r = await this.tg.uploadStreamPart(readExact, pLen, pName, `📁 ${destPath}`, (frac) => {
              this._prog = { etapa: `Importando (${idx + 1}/${dados.itens.length}): ${baseOf(it.rel)}`, done: globalDone + sent + Math.round(frac * pLen), total: dados.bytes };
              this.e._emit();
            }, refMeu, ramKB);
            sent += pLen;
            minhasPartes.push(refMeu ? { msgId: r.msgId, size: pLen, chat: refMeu, dono: true } : { msgId: r.msgId, size: pLen });
          }
          globalDone += it.size;
          this.index.putFile(destPath, { size: it.size, parts: minhasPartes });
        }
        // Sai do canal temporário do amigo após copiar para sua própria conta
        await this.tg.sairCanalPartilha(chRef).catch(() => {});
        this.log(`Partilha "${dados.nome}" importada para ${pastaBase} na unidade.`);
        return { modo: 'unidade', destino: pastaBase, totalArquivos: dados.itens.length };
      }

      // Salva direto numa pasta local do computador
      const baseLocal = dados.isDir ? path.join(pastaLocal, dados.nome.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')) : pastaLocal;
      fs.mkdirSync(baseLocal, { recursive: true });
      for (let idx = 0; idx < dados.itens.length; idx++) {
        const it = dados.itens[idx];
        const relSafe = it.rel.split('/').map((s) => s.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'item').join(path.sep);
        const outFile = path.join(baseLocal, relSafe);
        fs.mkdirSync(path.dirname(outFile), { recursive: true });
        if (!it.size || !it.parts.length) {
          fs.writeFileSync(outFile, '');
          continue;
        }
        const decipher = criarTransformCripto(shareKey, { alg: 'aes-256-ctr', iv: it.iv }, 0);
        const ws = fs.createWriteStream(outFile);
        try {
          for (const pt of it.parts) {
            for await (const b of this.tg.readRange({ msgId: pt.msgId, size: pt.size, chat: chRef }, 0, pt.size - 1)) {
              const plain = decipher.update(b);
              globalDone += plain.length;
              this._prog = { etapa: `Baixando (${idx + 1}/${dados.itens.length}): ${baseOf(it.rel)}`, done: globalDone, total: dados.bytes };
              this.e._emit();
              if (!ws.write(plain)) await new Promise((r) => ws.once('drain', r));
            }
          }
          await new Promise((r, rej) => { ws.on('error', rej); ws.end(r); });
        } catch (e) {
          ws.destroy();
          throw e;
        }
      }
      await this.tg.sairCanalPartilha(chRef).catch(() => {});
      this.log(`Partilha "${dados.nome}" salva em ${baseLocal}.`);
      return { modo: 'pc', destino: baseLocal, totalArquivos: dados.itens.length };
    } finally {
      this._prog = null;
      this.e._emit();
    }
  }

  async revogar(id) {
    const s = this.partilhas.get(id);
    if (!s) return false;
    if (s.modo === 'tdshare' && s.channelRef && this.tg && this.tg.peer) {
      await this.tg.apagarCanalPartilha(s.channelRef).catch(() => {});
    }
    this.partilhas.delete(id);
    this._salvar();
    this._pararTunelSeOcioso();
    this.log(`Partilha revogada: ${s.nome}`);
    this.e._emit();
    return true;
  }

  async shutdown() {
    clearInterval(this._tLimpeza);
    if (this.tunnelProc) { try { this.tunnelProc.kill(); } catch {} this.tunnelProc = null; }
    if (this.httpServer) { await new Promise((r) => this.httpServer.close(() => r())); this.httpServer = null; }
  }

  // ==================== Servidor HTTP Público de Partilha P2P ====================
  _ticketPin(s) {
    return crypto.createHmac('sha256', this._secretCookie).update(`${s.id}:${s.pinHash}`).digest('hex').slice(0, 32);
  }

  _autorizadoPin(req, s) {
    if (!s.pinHash) return true;
    const cookie = String(req.headers.cookie || '');
    const esperado = this._ticketPin(s);
    const m = cookie.match(new RegExp(`tdpin_${s.id}=([a-f0-9]+)`));
    return !!(m && m[1] === esperado);
  }

  _registrarDownload(req, s) {
    const ip = String(req.headers['cf-connecting-ip'] || req.socket.remoteAddress || 'anon');
    const chave = `${ip}:${s.id}`;
    const agora = Date.now();
    const ant = this._sessoesDownload.get(chave) || 0;
    if (agora - ant < 60 * 1000) return; // mesma sessão (ex.: vídeo fazendo Range requests) conta como 1 download
    this._sessoesDownload.set(chave, agora);
    s.downloads = (s.downloads || 0) + 1;
    this._salvar();
    this.e._emit();
  }

  async _tratarHttp(req, res) {
    const u = new URL(req.url, 'http://localhost');
    const m = u.pathname.match(/^\/s\/([A-Za-z0-9_-]+)(?:\/(unlock|dl|zip))?$/);
    if (!m) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Link inválido.');
    }
    const [, token, acao] = m;
    const s = [...this.partilhas.values()].find((x) => x.modo === 'web' && x.token === token);
    if (!s || this._estaExpirada(s)) {
      if (s) this._verificarExpiradas().catch(() => {});
      return this._responderHtml(res, 410, 'Link expirado ou revogado', `<p class="sub">Esta partilha não está mais disponível (o prazo expirou, o limite de downloads foi atingido ou o remetente revogou o acesso).</p>`);
    }

    if (acao === 'unlock' && req.method === 'POST') {
      const ip = String(req.headers['cf-connecting-ip'] || req.socket.remoteAddress || 'anon') + ':' + s.id;
      const tent = this._tentativasPin.get(ip);
      if (tent && tent.n >= 8 && Date.now() < tent.ate) {
        return this._responderHtml(res, 429, 'Muitas tentativas', '<p class="sub">Aguarde 5 minutos antes de tentar novamente.</p>');
      }
      const body = await new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c).toString('utf8'))); });
      const params = new URLSearchParams(body);
      const pin = params.get('pin') || '';
      if (!verificarPin(pin, s.pinSalt, s.pinHash)) {
        const n = (tent ? tent.n : 0) + 1;
        this._tentativasPin.set(ip, { n, ate: Date.now() + 5 * 60 * 1000 });
        return this._paginaPin(res, s, 'PIN ou senha incorreta.');
      }
      this._tentativasPin.delete(ip);
      res.writeHead(303, {
        'Set-Cookie': `tdpin_${s.id}=${this._ticketPin(s)}; Path=/s/${s.token}; HttpOnly; SameSite=Lax`,
        Location: `/s/${s.token}${/^[A-Za-z0-9_-]{20,80}$/.test(params.get('k') || '') ? '#k=' + params.get('k') : ''}`,
      });
      return res.end();
    }

    if (!this._autorizadoPin(req, s)) {
      return this._paginaPin(res, s, '');
    }

    if (!acao) return this._paginaPartilha(res, s);
    if (acao === 'dl') return this._servirArquivo(req, res, s, u.searchParams.get('i'));
    if (acao === 'zip') return this._servirZipPasta(req, res, s);
  }

  _responderHtml(res, status, titulo, corpo) {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(titulo)} — TeleDisco MRM</title>
<style>
:root{--f:#0e1621;--p:#17212b;--p2:#1f2d3b;--b:#253445;--t:#f5f7fa;--s:#8b9eb0;--a:#2aabee;--a2:#229ed9}
*{box-sizing:border-box}body{margin:0;min-height:100vh;background:var(--f);color:var(--t);font:14px/1.5 'Segoe UI',system-ui,sans-serif;display:grid;place-items:center;padding:20px}
.card{width:min(680px,100%);background:var(--p);border:1px solid var(--b);border-radius:18px;padding:24px;display:flex;flex-direction:column;gap:16px;box-shadow:0 18px 50px rgba(0,0,0,.45)}
h1{margin:0;font-size:21px}.sub{margin:0;color:var(--s)}
.badges{display:flex;gap:8px;flex-wrap:wrap}.badge{font-size:12px;background:#2aabee22;color:var(--a);border:1px solid #2aabee55;border-radius:99px;padding:4px 11px;font-weight:600}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;background:linear-gradient(135deg,var(--a),var(--a2));color:#fff;text-decoration:none;border:0;border-radius:10px;padding:11px 18px;font:600 14px 'Segoe UI',sans-serif;cursor:pointer}
.btn.sec{background:var(--p2);border:1px solid var(--b);color:var(--t)}
input{background:var(--f);color:var(--t);border:1px solid var(--b);border-radius:10px;padding:10px 12px;font:inherit;width:100%}
.lista{display:flex;flex-direction:column;gap:6px;max-height:360px;overflow:auto;background:var(--f);border:1px solid var(--b);border-radius:12px;padding:8px}
.item{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 10px;border-radius:9px;background:var(--p)}
.item span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.item small{color:var(--s);white-space:nowrap}
video,audio,img{max-width:100%;border-radius:12px;background:#000}
</style></head><body><div class="card"><h1>${esc(titulo)}</h1>${corpo}<small style="color:var(--s)">Partilhado via <b>TeleDisco MRM</b> (P2P Direto)</small></div></body></html>`);
  }

  _paginaPin(res, s, erro) {
    return this._responderHtml(res, 200, `🔒 ${s.nome}`, `
      <p class="sub">Esta partilha está protegida por PIN / senha.</p>
      ${erro ? `<p style="margin:0;color:#ff8a8b">${esc(erro)}</p>` : ''}
      <form method="POST" action="/s/${esc(s.token)}/unlock" style="display:flex;flex-direction:column;gap:12px">
        <input type="hidden" name="k" id="hidK">
        <script>document.getElementById('hidK').value=new URLSearchParams(location.hash.slice(1)).get('k')||'';</script>
        <input type="password" name="pin" placeholder="Digite o PIN ou senha" autofocus required>
        <button class="btn" type="submit">Desbloquear partilha</button>
      </form>`);
  }

  _paginaPartilha(res, s) {
    let infoArqs;
    try { infoArqs = this._coletarArquivos(s.path, s.origem || 'td'); }
    catch { return this._responderHtml(res, 404, 'Arquivo removido', '<p class="sub">O arquivo original não está mais na unidade do remetente.</p>'); }

    const restDl = s.maxDownloads > 0 ? `${Math.max(0, s.maxDownloads - (s.downloads || 0))} de ${s.maxDownloads} download(s) restantes` : 'Downloads ilimitados';
    const expBadge = s.expiresAt
      ? `<span class="badge" id="relogio" data-exp="${s.expiresAt}">Calculando tempo...</span>`
      : '<span class="badge">Sem prazo de expiração</span>';
    const scriptRelogio = s.expiresAt ? `<script>
      const el=document.getElementById('relogio'),exp=Number(el.dataset.exp);
      const tick=()=>{const d=Math.max(0,exp-Date.now());if(!d){el.textContent='Expirado';location.reload();return;}
      const h=Math.floor(d/3600000),m=Math.floor((d%3600000)/60000),s=Math.floor((d%60000)/1000);
      el.textContent='Expira em '+(h?h+'h ':'')+m+'m '+s+'s';};tick();setInterval(tick,1000);
    </script>` : '';

    if (!infoArqs.isDir) {
      const ext = path.extname(s.nome).toLowerCase();
      let preview = '';
      if (['.mp4', '.webm', '.mov'].includes(ext)) preview = `<video controls preload="metadata" src="/s/${esc(s.token)}/dl?inline=1"></video>`;
      else if (['.mp3', '.wav', '.ogg', '.m4a', '.flac'].includes(ext)) preview = `<audio controls preload="metadata" src="/s/${esc(s.token)}/dl?inline=1"></audio>`;
      else if (['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(ext)) preview = `<img src="/s/${esc(s.token)}/dl?inline=1" alt="${esc(s.nome)}">`;

      return this._responderHtml(res, 200, `📄 ${s.nome}`, `
        <div class="badges">${expBadge}<span class="badge">${fmtBytes(infoArqs.bytes)}</span><span class="badge">${esc(restDl)}</span></div>
        ${preview}
        <div><a class="btn" href="/s/${esc(s.token)}/dl">⬇ Baixar arquivo (${fmtBytes(infoArqs.bytes)})</a></div>
        ${scriptRelogio}`);
    }

    const linhas = infoArqs.arquivos.map((a, idx) => `
      <div class="item">
        <span title="${esc(a.rel)}">📄 ${esc(a.rel)}</span>
        <div style="display:flex;align-items:center;gap:10px">
          <small>${fmtBytes(a.node.size || 0)}</small>
          <a class="btn sec" style="padding:5px 10px;font-size:12px" href="/s/${esc(s.token)}/dl?i=${idx}">Baixar</a>
        </div>
      </div>`).join('');

    return this._responderHtml(res, 200, `📁 ${s.nome}`, `
      <div class="badges">${expBadge}<span class="badge">${infoArqs.arquivos.length} arquivo(s) · ${fmtBytes(infoArqs.bytes)}</span><span class="badge">${esc(restDl)}</span></div>
      <div><a class="btn" href="/s/${esc(s.token)}/zip">📦 Baixar pasta inteira (.zip)</a></div>
      <div class="lista">${linhas}</div>
      ${scriptRelogio}`);
  }

  async _servirArquivo(req, res, s, idxParam) {
    const infoArqs = this._coletarArquivos(s.path, s.origem || 'td');
    const idx = infoArqs.isDir ? Math.max(0, Math.min(infoArqs.arquivos.length - 1, parseInt(idxParam, 10) || 0)) : 0;
    const item = infoArqs.arquivos[idx];
    if (!item) { res.writeHead(404); return res.end('Não encontrado'); }
    const node = item.node;
    const size = node.size || 0;
    const nomeArq = baseOf(node.path);

    let start = 0, end = Math.max(0, size - 1), status = 200;
    if (req.headers.range && size > 0) {
      const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range);
      if (m) {
        start = m[1] === '' ? Math.max(size - Number(m[2]), 0) : Number(m[1]);
        if (m[1] !== '' && m[2] !== '') end = Math.min(Number(m[2]), size - 1);
        if (start >= size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
        status = 206;
      }
    }

    this._registrarDownload(req, s);

    const ext = path.extname(nomeArq).toLowerCase();
    const inline = req.url.includes('inline=1');
    const disp = `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(nomeArq)}`;
    const headers = {
      'Content-Type': MIME_MAP[ext] || 'application/octet-stream',
      'Content-Length': size === 0 ? 0 : end - start + 1,
      'Accept-Ranges': 'bytes',
      'Content-Disposition': disp,
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    res.writeHead(status, headers);
    if (size === 0) return res.end();

    let aborted = false;
    res.on('close', () => { aborted = true; });
    for await (const buf of this._lerItem(node, start, end)) {
      if (aborted) break;
      if (!res.write(buf)) await new Promise((r) => { res.once('drain', r); res.once('close', r); });
    }
    res.end();
  }

  /** Gera e transmite um arquivo .zip em tempo real (STORE + Data Descriptor UTF-8) sem usar espaço em disco. */
  async _servirZipPasta(req, res, s) {
    const infoArqs = this._coletarArquivos(s.path, s.origem || 'td');
    this._registrarDownload(req, s);
    const zipName = `${s.nome}.zip`;
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(zipName)}`,
    });

    let aborted = false;
    res.on('close', () => { aborted = true; });
    const writeBuf = async (b) => {
      if (aborted) return;
      if (!res.write(b)) await new Promise((r) => { res.once('drain', r); res.once('close', r); });
    };

    const central = [];
    let offsetZip = 0;

    for (const item of infoArqs.arquivos) {
      if (aborted) break;
      const nd = item.node;
      const nameBuf = Buffer.from(item.rel.replace(/\\/g, '/'), 'utf8');
      const localOffset = offsetZip;

      // Local File Header (30 bytes + nome; flags 0x0808 = Data Descriptor + UTF-8; method 0 = STORE)
      const lfh = Buffer.alloc(30);
      lfh.writeUInt32LE(0x04034b50, 0);
      lfh.writeUInt16LE(20, 4);
      lfh.writeUInt16LE(0x0808, 6);
      lfh.writeUInt16LE(0, 8);
      lfh.writeUInt16LE(0, 10);
      lfh.writeUInt16LE(0x5821, 12);
      lfh.writeUInt16LE(nameBuf.length, 26);
      await writeBuf(lfh);
      await writeBuf(nameBuf);
      offsetZip += 30 + nameBuf.length;

      let crc = 0;
      let fWritten = 0;
      if ((nd.size || 0) > 0) {
        for await (const buf of this._lerItem(nd, 0, nd.size - 1)) {
          if (aborted) break;
          crc = crc32Update(crc, buf);
          fWritten += buf.length;
          offsetZip += buf.length;
          await writeBuf(buf);
        }
      }

      // Data Descriptor (16 bytes)
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc >>> 0, 4);
      dd.writeUInt32LE(fWritten >>> 0, 8);
      dd.writeUInt32LE(fWritten >>> 0, 12);
      await writeBuf(dd);
      offsetZip += 16;

      // Central Directory Entry (46 bytes + nome)
      const cde = Buffer.alloc(46);
      cde.writeUInt32LE(0x02014b50, 0);
      cde.writeUInt16LE(20, 4);
      cde.writeUInt16LE(20, 6);
      cde.writeUInt16LE(0x0808, 8);
      cde.writeUInt16LE(0, 10);
      cde.writeUInt16LE(0, 12);
      cde.writeUInt16LE(0x5821, 14);
      cde.writeUInt32LE(crc >>> 0, 16);
      cde.writeUInt32LE(fWritten >>> 0, 20);
      cde.writeUInt32LE(fWritten >>> 0, 24);
      cde.writeUInt16LE(nameBuf.length, 28);
      cde.writeUInt32LE(localOffset >>> 0, 42);
      central.push(cde, nameBuf);
    }

    if (!aborted) {
      const cdOffset = offsetZip;
      let cdSize = 0;
      for (const b of central) { cdSize += b.length; await writeBuf(b); }
      const count = Math.floor(central.length / 2);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(count, 8);
      eocd.writeUInt16LE(count, 10);
      eocd.writeUInt32LE(cdSize >>> 0, 12);
      eocd.writeUInt32LE(cdOffset >>> 0, 16);
      await writeBuf(eocd);
      res.end();
    }
  }
}

module.exports = { GerenciadorPartilha };
