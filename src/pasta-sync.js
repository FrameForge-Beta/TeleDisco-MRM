'use strict';
// Sincronia leve de pastas do PC -> TeleDisco MRM usando notificações nativas do SO (fs.watch).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { norm, keyOf } = require('./index-store');
const { PART_SIZE } = require('./webdav');
const { novoMetaCripto, validarChave, criarTransformCripto, deveCriptografar, gerarTrailerCripto } = require('./cripto');

const IGNORAR_PADRAO_EXT = new Set(['.crdownload', '.part', '.tdpart', '.tmp', '.opdownload', '.download', '.partial']);
const IGNORAR_PADRAO_NOMES = new Set(['desktop.ini', 'thumbs.db', '.ds_store']);
const IGNORAR_PASTAS_DEV = new Set([
  'node_modules', '.git', 'dist', 'build', '__pycache__', '.venv', 'venv',
  '.next', '.nuxt', '.cache', '.parcel-cache', 'target', 'bin', 'obj',
]);

function normalizaRemote(p) {
  let s = String(p || '/').trim().replace(/\\/g, '/');
  if (!s.startsWith('/')) s = '/' + s;
  return norm(s);
}

function parseExtSet(str) {
  const out = new Set();
  for (const raw of String(str || '').split(/[\s,;]+/)) {
    const t = raw.trim().toLowerCase();
    if (!t) continue;
    out.add(t.startsWith('.') ? t : '.' + t);
  }
  return out;
}

function estadoDeRegra(r) {
  if (r.estado === 'manual' || r.estado === 'pausado' || r.estado === 'auto') return r.estado;
  return r.ativo === false ? 'pausado' : 'auto';
}

function modoDeRegra(m) {
  if (m === 'copiar' || m === 'espelho' || m === 'mover') return m;
  return 'mover';
}

class PastaSyncManager {
  constructor({ engine, trashItem }) {
    this.engine = engine;
    this.trashItem = trashItem || null;
    this.watchers = new Map(); // id -> fs.FSWatcher
    this.pending = new Map(); // key -> { ruleId, fullPath, dueAt }
    this.suppressed = new Map(); // lowerFullPath -> expireAt
    this.debounceTimer = null;
    this.retryTimer = null;
    this.processing = false;
    this.cancelled = false;
    this.scanning = false;
    this.restoring = false;
    this.job = null;
    this.lastError = null;
    this.iniciado = false;
  }

  _regrasRaw() {
    if (!Array.isArray(this.engine.config.pastaSyncRegras)) {
      this.engine.config.pastaSyncRegras = [];
    }
    return this.engine.config.pastaSyncRegras;
  }

  ativoGlobal() {
    return this.engine.config.pastaSyncAtivo !== false;
  }

  _save() {
    this.engine.saveConfig(this.engine.config);
    this.engine._emit();
  }

  info() {
    const regras = this._regrasRaw().map((r) => {
      const estado = estadoDeRegra(r);
      return {
        id: r.id,
        localDir: r.localDir,
        remoteDir: r.remoteDir,
        modo: modoDeRegra(r.modo),
        estado,
        ativo: estado !== 'pausado',
        lixeira: r.lixeira !== false,
        recursivo: r.recursivo !== false,
        ignorarPastasDev: r.ignorarPastasDev !== false,
        retencaoTipo: r.retencaoTipo || (r.modo === 'copiar' ? 'ultimas' : 'nenhuma'),
        retencaoValor: Number(r.retencaoValor) || 5,
        minTamMB: Number(r.minTamMB) || 0,
        minIdadeSeg: Math.max(4, Number(r.minIdadeSeg) || 5),
        ignorarExt: r.ignorarExt || '',
        totalEnviados: Number(r.totalEnviados) || 0,
        ultimoEnvio: r.ultimoEnvio || null,
        enviadosCount: r.enviados ? Object.keys(r.enviados).length : 0,
        versoesCount: this.engine.versoes ? this.engine.versoes.contarPorPrefixo(r.remoteDir).versoes : 0,
      };
    });
    return {
      ativo: this.ativoGlobal(),
      vigiando: this.watchers.size,
      ativas: regras.filter((r) => r.estado === 'auto').length,
      manuais: regras.filter((r) => r.estado === 'manual').length,
      pendentes: this.pending.size,
      scanning: this.scanning,
      restoring: this.restoring,
      job: this.job,
      lastError: this.lastError,
      regras,
    };
  }

  iniciar() {
    if (!this.engine.tg || !this.engine.tg.peer) return;
    this.iniciado = true;
    this.cancelled = false;
    this._reconstruirWatchers();
    clearTimeout(this._tInitScan);
    if (this.ativoGlobal() && this._regrasRaw().some((r) => estadoDeRegra(r) === 'auto')) {
      this._tInitScan = setTimeout(() => {
        this.verificarAgora(null, false).catch((e) => this.engine.log('Sincronia de Pastas:', e.message));
      }, 12000);
    }
    this.engine._emit();
  }

  shutdown() {
    this.cancelled = true;
    this.iniciado = false;
    clearTimeout(this._tInitScan);
    clearTimeout(this.debounceTimer);
    clearTimeout(this.retryTimer);
    this._fecharTodosWatchers();
    this.pending.clear();
  }

  _fecharTodosWatchers() {
    for (const w of this.watchers.values()) {
      try { w.close(); } catch {}
    }
    this.watchers.clear();
  }

  _reconstruirWatchers() {
    this._fecharTodosWatchers();
    if (!this.iniciado || !this.ativoGlobal()) {
      this.engine._emit();
      return;
    }
    for (const r of this._regrasRaw()) {
      if (estadoDeRegra(r) !== 'auto' || !r.localDir) continue;
      if (!fs.existsSync(r.localDir)) {
        this.engine.log(`Sincronia de Pastas: pasta não encontrada (${r.localDir}).`);
        continue;
      }
      try {
        const w = fs.watch(r.localDir, { recursive: r.recursivo !== false }, (ev, filename) => {
          if (!filename || this.cancelled || !this.ativoGlobal()) return;
          const full = path.join(r.localDir, String(filename));
          const sup = this.suppressed.get(full.toLowerCase());
          if (sup && sup > Date.now()) return;
          if (modoDeRegra(r.modo) === 'espelho' && ev === 'rename' && !fs.existsSync(full)) {
            this._agendarReconciliacaoEspelho(r.id);
            return;
          }
          this._enfileirarSeElegivel(r, full);
        });
        w.on('error', (err) => {
          this.engine.log(`Sincronia de Pastas (watcher ${r.localDir}):`, err.message);
        });
        this.watchers.set(r.id, w);
      } catch (e) {
        this.engine.log(`Sincronia de Pastas: não foi possível vigiar ${r.localDir}: ${e.message}`);
      }
    }
    this.engine._emit();
  }

  _temPastaIgnorada(rule, relPath) {
    if (rule.ignorarPastasDev === false) return false;
    const segs = relPath.split(/[\\/]/).filter(Boolean);
    // verifica apenas pastas (exclui o nome do arquivo final se for arquivo)
    for (let i = 0; i < segs.length - 1; i++) {
      if (IGNORAR_PASTAS_DEV.has(segs[i].toLowerCase())) return true;
    }
    return false;
  }

  _deveIgnorar(rule, fullPath) {
    const base = path.basename(fullPath).toLowerCase();
    if (!base || base.startsWith('~$') || IGNORAR_PADRAO_NOMES.has(base)) return true;
    const ext = path.extname(base);
    if (IGNORAR_PADRAO_EXT.has(ext)) return true;
    if (rule.ignorarExt && parseExtSet(rule.ignorarExt).has(ext)) return true;
    const rel = path.relative(rule.localDir, fullPath);
    if (rule.recursivo === false && (rel.includes(path.sep) || rel.includes('/'))) return true;
    if (this._temPastaIgnorada(rule, rel)) return true;
    return false;
  }

  _agendarReconciliacaoEspelho(ruleId) {
    if (!this._espelhoTimers) this._espelhoTimers = new Map();
    clearTimeout(this._espelhoTimers.get(ruleId));
    const t = setTimeout(() => {
      this._espelhoTimers.delete(ruleId);
      if (this.iniciado && this.ativoGlobal() && !this.cancelled) {
        this.verificarAgora(ruleId, false).catch(() => {});
      }
    }, 3000);
    this._espelhoTimers.set(ruleId, t);
  }

  _enfileirarSeElegivel(rule, fullPath, dueAt) {
    if (!fullPath || this._deveIgnorar(rule, fullPath)) return;
    const key = `${rule.id}::${fullPath.toLowerCase()}`;
    const waitMs = Math.max(4000, (Number(rule.minIdadeSeg) || 5) * 1000);
    const targetDue = dueAt || (Date.now() + Math.min(waitMs, 2500));
    const prev = this.pending.get(key);
    if (!prev || targetDue > prev.dueAt) {
      this.pending.set(key, { ruleId: rule.id, fullPath, dueAt: targetDue });
    }
    this._agendarProcessamento(1800);
  }

  _agendarProcessamento(delayMs = 1500) {
    if (!this.iniciado || !this.ativoGlobal()) return;
    clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this._processarFila().catch((e) => {
        this.lastError = e.message;
        this.engine.log('Sincronia de Pastas:', e.message);
        this.engine._emit();
      });
    }, Math.max(300, delayMs));
  }

  async _yieldEventLoop() {
    await new Promise((res) => setImmediate(res));
  }

  /**
   * Varre regras elegíveis.
   * @param {string|null} ruleId se informado, verifica apenas essa regra (inclusive se estiver em modo 'manual')
   * @param {boolean} incluirManuais se true, também inclui regras em modo 'manual'
   */
  async verificarAgora(ruleId = null, incluirManuais = true) {
    if (!this.engine.tg || !this.engine.tg.peer) throw new Error('Conecte ao Telegram primeiro.');
    if (this.scanning) return this.pending.size;
    this.scanning = true;
    this.lastError = null;
    this.engine._emit();
    try {
      const regras = this._regrasRaw().filter((r) => {
        if (ruleId && r.id !== ruleId) return false;
        const st = estadoDeRegra(r);
        if (st === 'pausado') return false;
        if (!ruleId && !incluirManuais && st === 'manual') return false;
        return true;
      });
      const fsp = fs.promises;
      for (const r of regras) {
        if (!r.localDir || !fs.existsSync(r.localDir)) continue;
        const presentes = new Set();
        const presentesDirs = new Set();
        let visited = 0;
        const walk = async (dir) => {
          let entries;
          try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
          for (const ent of entries) {
            if (this.cancelled) return;
            const full = path.join(dir, ent.name);
            if (++visited % 30 === 0) await this._yieldEventLoop();
            if (ent.isSymbolicLink()) continue;
            if (ent.isDirectory()) {
              if (r.ignorarPastasDev !== false && IGNORAR_PASTAS_DEV.has(ent.name.toLowerCase())) continue;
              const relDir = path.relative(r.localDir, full).replace(/\\/g, '/').toLowerCase();
              if (relDir) presentesDirs.add(relDir);
              if (r.recursivo !== false) await walk(full);
            } else if (ent.isFile()) {
              if (!this._deveIgnorar(r, full)) {
                const rel = path.relative(r.localDir, full).replace(/\\/g, '/').toLowerCase();
                presentes.add(rel);
                this._enfileirarSeElegivel(r, full, Date.now() + 400);
              }
            }
          }
        };
        await walk(r.localDir);
        const modoR = modoDeRegra(r.modo);
        if ((modoR === 'copiar' || modoR === 'espelho') && r.enviados) {
          let limpou = false;
          for (const k of Object.keys(r.enviados)) {
            if (!presentes.has(k)) { delete r.enviados[k]; limpou = true; }
          }
          if (limpou) this._save();
        }
        if (modoR === 'espelho' && !this.cancelled) {
          await this._reconciliarEspelho1Para1(r, presentes, presentesDirs);
        }
      }
      // Limpeza leve de versões expiradas por tempo
      if (this.engine.versoes) {
        const expParts = this.engine.versoes.limparExpiradas(this._regrasRaw());
        if (expParts.length) this.engine.apagarOrfas(expParts).catch(() => {});
      }
      if (this.pending.size) this._agendarProcessamento(400);
      return this.pending.size;
    } finally {
      this.scanning = false;
      this.engine._emit();
    }
  }

  /** Remove do TeleDisco arquivos e subpastas que já não existem na pasta local (Espelho 1:1). */
  async _reconciliarEspelho1Para1(rule, presentesArqs, presentesDirs) {
    if (!rule.localDir || !fs.existsSync(rule.localDir)) return;
    const remoteBase = normalizaRemote(rule.remoteDir);
    const rootNode = this.engine.index.get(remoteBase);
    if (!rootNode || rootNode.type !== 'dir') return;

    const baseLen = remoteBase === '/' ? 1 : remoteBase.length + 1;
    const arqsRemover = [];
    const dirsRemotos = [];

    const walkIdx = (k) => {
      for (const ck of [...(this.engine.index.children.get(k) || [])]) {
        const nd = this.engine.index.nodes.get(ck);
        if (!nd) continue;
        const relLower = nd.path.slice(baseLen).toLowerCase();
        if (nd.type === 'dir') {
          walkIdx(ck);
          if (relLower && !presentesDirs.has(relLower)) dirsRemotos.push(nd.path);
        } else if (nd.type === 'file') {
          if (relLower && !presentesArqs.has(relLower)) arqsRemover.push(nd.path);
        }
      }
    };
    walkIdx(keyOf(remoteBase));

    let remArqs = 0;
    let remDirs = 0;
    const partesOrfas = [];
    const retencao = {
      tipo: rule.retencaoTipo || 'ultimas',
      valor: Number(rule.retencaoValor) || 5,
    };

    for (const p of arqsRemover) {
      const nd = this.engine.index.get(p);
      if (!nd || nd.type !== 'file') continue;
      const snap = { size: nd.size, mtime: nd.mtime, parts: nd.parts, enc: nd.enc };
      const removed = this.engine.index.remove(p);
      const paraApagar = this.engine.versoes
        ? this.engine.versoes.registrar(p, snap, retencao)
        : removed;
      partesOrfas.push(...paraApagar);
      remArqs++;
    }

    // Remove subpastas vazias que não existem mais no PC (da mais funda para a mais rasa)
    dirsRemotos.sort((a, b) => b.length - a.length);
    for (const d of dirsRemotos) {
      const k = keyOf(d);
      const nd = this.engine.index.nodes.get(k);
      if (!nd || nd.type !== 'dir') continue;
      const filhos = this.engine.index.children.get(k);
      if (!filhos || filhos.size === 0) {
        this.engine.index.remove(d);
        remDirs++;
      }
    }

    if (remArqs || remDirs) {
      this.engine.index.saveNow();
      if (partesOrfas.length) await this.engine.apagarOrfas(partesOrfas).catch(() => {});
      this.engine.log(`Sincronia de Pastas (Espelho 1:1): removidos ${remArqs} arquivo(s) e ${remDirs} pasta(s) em "${remoteBase}" para ficar idêntico ao PC.`);
      this.engine._emit();
    }
  }

  async _processarFila() {
    if (this.processing || !this.iniciado || !this.ativoGlobal() || this.cancelled) return;
    if (!this.engine.tg || !this.engine.tg.peer) return;
    this.processing = true;
    let nextDue = null;
    let salvouLote = false;
    try {
      while (this.pending.size && this.ativoGlobal() && !this.cancelled) {
        const now = Date.now();
        let chosenKey = null;
        let chosen = null;
        for (const [k, item] of this.pending) {
          if (item.dueAt <= now) { chosenKey = k; chosen = item; break; }
          if (nextDue === null || item.dueAt < nextDue) nextDue = item.dueAt;
        }
        if (!chosen) break;
        this.pending.delete(chosenKey);
        const rule = this._regrasRaw().find((r) => r.id === chosen.ruleId && estadoDeRegra(r) !== 'pausado');
        if (!rule) continue;
        const res = await this._processarUmArquivo(rule, chosen.fullPath);
        if (res && res.uploaded) salvouLote = true;
        if (res && res.retryAt) {
          this.pending.set(chosenKey, { ruleId: rule.id, fullPath: chosen.fullPath, dueAt: res.retryAt });
          if (nextDue === null || res.retryAt < nextDue) nextDue = res.retryAt;
        }
      }
      if (salvouLote) this.engine.index.saveNow();
    } finally {
      this.processing = false;
      this.job = null;
      this.engine._emit();
      if (nextDue !== null && this.pending.size && this.ativoGlobal() && !this.cancelled) {
        clearTimeout(this.retryTimer);
        const wait = Math.max(1500, Math.min(60000, nextDue - Date.now()));
        this.retryTimer = setTimeout(() => {
          this._processarFila().catch(() => {});
        }, wait);
      }
    }
  }

  _garantirPastasIndex(remoteDir) {
    const clean = normalizaRemote(remoteDir);
    if (clean === '/') return;
    const partes = clean.split('/').filter(Boolean);
    let cur = '';
    for (const seg of partes) {
      cur += '/' + seg;
      if (!this.engine.index.get(cur)) {
        this.engine.index.mkdirp(cur, true);
        this.engine.index.changed();
        if (this.engine.pastas) this.engine.pastas.aoCriarPasta(cur);
      }
    }
  }

  async _processarUmArquivo(rule, fullPath) {
    const fsp = fs.promises;
    let stat;
    try {
      stat = await fsp.lstat(fullPath);
    } catch {
      return null;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    if (this._deveIgnorar(rule, fullPath)) return null;

    const minBytes = Math.max(0, Number(rule.minTamMB) || 0) * 1024 * 1024;
    if (minBytes > 0 && stat.size < minBytes) return null;

    const rel = path.relative(rule.localDir, fullPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    const relUnix = rel.replace(/\\/g, '/');
    const relKey = relUnix.toLowerCase();

    const modoR = modoDeRegra(rule.modo);
    if ((modoR === 'copiar' || modoR === 'espelho') && rule.enviados && rule.enviados[relKey]) {
      const prev = rule.enviados[relKey];
      if (prev.size === stat.size && Math.abs(prev.mtimeMs - stat.mtimeMs) < 1000) return null;
    }

    const minAgeMs = Math.max(4000, (Number(rule.minIdadeSeg) || 5) * 1000);
    const age = Date.now() - stat.mtimeMs;
    if (age < minAgeMs) {
      return { retryAt: Date.now() + Math.min(60000, minAgeMs - age + 500) };
    }

    await new Promise((r) => setTimeout(r, 1500));
    if (this.cancelled || !this.ativoGlobal()) return null;
    let stat2;
    try {
      stat2 = await fsp.lstat(fullPath);
    } catch {
      return null;
    }
    if (!stat2.isFile() || stat2.size !== stat.size || stat2.mtimeMs !== stat.mtimeMs) {
      return { retryAt: Date.now() + 4000 };
    }

    let fh;
    try {
      fh = await fsp.open(fullPath, 'r');
    } catch (e) {
      if (e && (e.code === 'EBUSY' || e.code === 'EACCES' || e.code === 'EPERM')) {
        return { retryAt: Date.now() + 5000 };
      }
      return null;
    }

    const remoteBase = normalizaRemote(rule.remoteDir);
    const destPath = normalizaRemote((remoteBase === '/' ? '' : remoteBase) + '/' + relUnix);
    const destDir = path.posix.dirname(destPath);
    const name = path.basename(fullPath);

    const cryptoCfg = {
      modo: this.engine.config.cryptoModo || 'desligada',
      alg: this.engine.config.cryptoAlg || 'aes-256-ctr',
      pastas: this.engine.config.cryptoPastas || '/Cofre',
      senha: this.engine.config.cryptoSenha || '',
    };
    const encCtx = deveCriptografar(destPath, cryptoCfg) && stat2.size > 0
      ? novoMetaCripto(cryptoCfg.senha, cryptoCfg.alg)
      : null;
    const cipher = encCtx ? criarTransformCripto(encCtx.key, encCtx.meta, 0) : null;
    const id = encCtx ? crypto.randomBytes(6).toString('hex') : null;
    const ramKB = Math.max(512, Math.min(2097152, Number(this.engine.config.ramUploadKB) || 131072));

    this.job = {
      ruleId: rule.id,
      file: name,
      rel: relUnix,
      destPath,
      modo: modoR,
      done: 0,
      total: stat2.size,
    };
    this.lastError = null;
    this.engine._emit();

    const parts = [];
    let ref = null;
    let filePos = 0;

    const readExact = async (n) => {
      if (this.cancelled || !this.ativoGlobal()) throw new Error('Sincronia de pastas pausada.');
      const buf = Buffer.allocUnsafe(n);
      let off = 0;
      while (off < n) {
        const { bytesRead } = await fh.read(buf, off, n - off, filePos);
        if (!bytesRead) throw new Error('Leitura interrompida antes do fim do arquivo.');
        off += bytesRead;
        filePos += bytesRead;
      }
      return cipher ? cipher.update(buf) : buf;
    };

    try {
      this._garantirPastasIndex(destDir);
      ref = this.engine.pastas ? await this.engine.pastas.canalPara(destPath) : null;

      if (stat2.size > 0) {
        const numParts = Math.ceil(stat2.size / PART_SIZE);
        let sent = 0;
        for (let i = 0; i < numParts; i++) {
          if (this.cancelled || !this.ativoGlobal()) throw new Error('Sincronia de pastas pausada.');
          const partLen = Math.min(PART_SIZE, stat2.size - sent);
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

          const r = await this.engine.tg.uploadStreamPart(readerFn, uploadLen, partName, caption, (frac) => {
            if (this.job) {
              this.job.done = sent + Math.round(frac * partLen);
              this.engine._emit();
            }
          }, ref, ramKB);
          sent += partLen;
          parts.push(ref ? { msgId: r.msgId, size: partLen, chat: ref, dono: true } : { msgId: r.msgId, size: partLen });
        }
      }

      const existingNode = this.engine.index.get(destPath);
      const oldSnapshot = existingNode && existingNode.type === 'file'
        ? { size: existingNode.size, mtime: existingNode.mtime, parts: existingNode.parts, enc: existingNode.enc }
        : null;

      const old = this.engine.index.putFile(destPath, {
        size: stat2.size,
        parts,
        mtime: stat2.mtimeMs,
        enc: encCtx ? encCtx.meta : undefined,
      });

      const retencao = {
        tipo: rule.retencaoTipo || (modoR !== 'mover' ? 'ultimas' : 'nenhuma'),
        valor: Number(rule.retencaoValor) || 5,
      };
      const paraApagar = (this.engine.versoes && oldSnapshot)
        ? this.engine.versoes.registrar(destPath, oldSnapshot, retencao)
        : old;

      if (rule.modo === 'mover') this.engine.index.saveNow();
      await this.engine.apagarOrfas(paraApagar).catch(() => {});
    } catch (e) {
      if (parts.length) this.engine.tg.deleteMessages(parts.map((x) => x.msgId), ref).catch(() => {});
      this.lastError = `${name}: ${e.errorMessage || e.message}`;
      this.engine.log(`Sincronia de Pastas (erro em ${name}):`, e.errorMessage || e.message);
      return null;
    } finally {
      if (fh) await fh.close().catch(() => {});
    }

    if (rule.modo === 'mover') {
      try {
        if (rule.lixeira !== false && this.trashItem) {
          await this.trashItem(fullPath);
          this.engine.log(`Sincronia de Pastas: "${name}" enviado para ${destPath} e movido para a Lixeira.`);
        } else {
          await fsp.unlink(fullPath);
          this.engine.log(`Sincronia de Pastas: "${name}" enviado para ${destPath} e apagado do PC.`);
        }
      } catch (e) {
        this.lastError = `Enviado para ${destPath}, mas falhou ao remover do PC: ${e.message}`;
        this.engine.log(`Sincronia de Pastas: arquivo enviado, mas não foi possível remover ${fullPath}: ${e.message}`);
      }
    } else {
      rule.enviados = rule.enviados || {};
      rule.enviados[relKey] = { size: stat2.size, mtimeMs: stat2.mtimeMs };
      this.engine.log(`Sincronia de Pastas: "${name}" sincronizado com ${destPath}.`);
    }

    rule.totalEnviados = (Number(rule.totalEnviados) || 0) + 1;
    rule.ultimoEnvio = Date.now();
    this._save();
    return { uploaded: true };
  }

  /** Recupera do TeleDisco de volta para a pasta do PC (apenas os faltantes por padrão). */
  async restaurarParaPc(ruleId, apenasFaltantes = true) {
    if (!this.engine.tg || !this.engine.tg.peer) throw new Error('Conecte ao Telegram primeiro.');
    if (this.restoring) throw new Error('Já existe uma restauração em andamento.');
    const rule = this._regrasRaw().find((r) => r.id === ruleId);
    if (!rule) throw new Error('Regra não encontrada.');
    if (!rule.localDir) throw new Error('Pasta do PC não configurada.');

    const remoteBase = normalizaRemote(rule.remoteDir);
    const rootNode = this.engine.index.get(remoteBase);
    if (!rootNode || rootNode.type !== 'dir') {
      throw new Error(`A pasta "${remoteBase}" não existe ou está vazia no TeleDisco.`);
    }

    const baseLen = remoteBase === '/' ? 1 : remoteBase.length + 1;
    const candidatos = [];
    const walk = (k) => {
      for (const ck of this.engine.index.children.get(k) || []) {
        const nd = this.engine.index.nodes.get(ck);
        if (!nd) continue;
        if (nd.type === 'dir') walk(ck);
        else candidatos.push({ rel: nd.path.slice(baseLen), node: nd });
      }
    };
    walk(keyOf(remoteBase));
    if (!candidatos.length) return { restaurados: 0, pulados: 0 };

    const senhaLocal = this.engine.config.cryptoSenha || '';
    const encSample = candidatos.find((x) => x.node.enc);
    if (encSample) {
      if (!senhaLocal) throw new Error('Há arquivos criptografados aqui: configure sua senha em Configurações → Segurança e Conta.');
      validarChave(senhaLocal, encSample.node.enc);
    }

    this.restoring = true;
    this.engine._emit();
    let restaurados = 0;
    let pulados = 0;
    try {
      for (const item of candidatos) {
        const relOs = item.rel.split('/').join(path.sep);
        const destLocal = path.join(rule.localDir, relOs);
        if (apenasFaltantes && fs.existsSync(destLocal)) {
          pulados++;
          continue;
        }
        this.suppressed.set(destLocal.toLowerCase(), Date.now() + 15000);
        this.job = {
          ruleId: rule.id,
          file: path.basename(destLocal),
          rel: item.rel,
          destPath: destLocal,
          modo: 'restaurar',
          done: 0,
          total: item.node.size || 0,
        };
        this.engine._emit();
        await this.engine._baixarNoParaArquivo(item.node, destLocal, {
          senha: senhaLocal,
          onChunk: (len) => {
            if (this.job) { this.job.done += len; this.engine._emit(); }
          },
        });
        if (modoDeRegra(rule.modo) !== 'mover') {
          try {
            const st = fs.statSync(destLocal);
            rule.enviados = rule.enviados || {};
            rule.enviados[item.rel.toLowerCase()] = { size: st.size, mtimeMs: st.mtimeMs };
          } catch {}
        }
        restaurados++;
      }
      this._save();
      this.engine.log(`Sincronia de Pastas: ${restaurados} arquivo(s) restaurado(s) para "${rule.localDir}" (${pulados} já existiam).`);
      return { restaurados, pulados };
    } finally {
      this.restoring = false;
      this.job = null;
      this.engine._emit();
    }
  }

  listarVersoesRegra(ruleId) {
    const rule = this._regrasRaw().find((r) => r.id === ruleId);
    if (!rule) throw new Error('Regra não encontrada.');
    if (!this.engine.versoes) return [];
    return this.engine.versoes.listarPorPrefixo(rule.remoteDir);
  }

  async removerVersao(filePath, versionId) {
    if (!this.engine.versoes) return { removed: 0 };
    const parts = this.engine.versoes.removerVersao(filePath, versionId);
    if (parts && parts.length) {
      await this.engine.apagarOrfas(parts).catch(() => {});
    }
    this.engine._emit();
    return { removed: parts ? parts.length : 0 };
  }

  async limparVersoesRegra(ruleId) {
    const rule = this._regrasRaw().find((r) => r.id === ruleId);
    if (!rule) throw new Error('Regra não encontrada.');
    if (!this.engine.versoes) return { removed: 0 };
    const parts = this.engine.versoes.limparPorPrefixo(rule.remoteDir);
    if (parts && parts.length) {
      await this.engine.apagarOrfas(parts).catch(() => {});
    }
    this.engine._emit();
    return { removed: parts ? parts.length : 0 };
  }

  async restaurarVersao(filePath, versionId, ruleId) {
    if (!this.engine.tg || !this.engine.tg.peer) throw new Error('Conecte ao Telegram primeiro.');
    if (!this.engine.versoes) throw new Error('Histórico de versões indisponível.');
    const found = this.engine.versoes.obterVersao(filePath, versionId);
    if (!found) throw new Error('Versão não encontrada.');

    const rule = this._regrasRaw().find((r) => r.id === ruleId)
      || this._regrasRaw().find((r) => {
        const pref = keyOf(normalizaRemote(r.remoteDir));
        const fk = keyOf(found.path);
        return pref === '/' || fk === pref || fk.startsWith(pref + '/');
      });
    if (!rule || !rule.localDir) throw new Error('Pasta local correspondente não encontrada.');

    const remoteBase = normalizaRemote(rule.remoteDir);
    const baseLen = remoteBase === '/' ? 1 : remoteBase.length + 1;
    const rel = found.path.slice(baseLen);
    const destLocal = path.join(rule.localDir, rel.split('/').join(path.sep));

    const senhaLocal = this.engine.config.cryptoSenha || '';
    if (found.versao.enc) {
      if (!senhaLocal) throw new Error('Configure sua senha em Configurações → Segurança e Conta para restaurar esta versão criptografada.');
      validarChave(senhaLocal, found.versao.enc);
    }

    this.suppressed.set(destLocal.toLowerCase(), Date.now() + 15000);
    await this.engine._baixarNoParaArquivo(found.versao, destLocal, { senha: senhaLocal });
    this.engine.log(`Versão antiga restaurada para o PC: ${destLocal}`);
    return { destPath: destLocal };
  }

  adicionarRegra(o) {
    const localDir = String(o?.localDir || '').trim();
    if (!localDir || !fs.existsSync(localDir) || !fs.statSync(localDir).isDirectory()) {
      throw new Error('Escolha uma pasta válida no PC.');
    }
    const remoteDir = normalizaRemote(o?.remoteDir || '/Sincronizados');
    const modo = modoDeRegra(o?.modo);
    const estado = (o?.estado === 'manual' || o?.estado === 'pausado') ? o.estado : 'auto';
    const regra = {
      id: crypto.randomBytes(6).toString('hex'),
      localDir,
      remoteDir,
      modo,
      estado,
      ativo: estado !== 'pausado',
      lixeira: o?.lixeira !== false,
      recursivo: o?.recursivo !== false,
      ignorarPastasDev: o?.ignorarPastasDev !== false,
      retencaoTipo: o?.retencaoTipo || (modo !== 'mover' ? 'ultimas' : 'nenhuma'),
      retencaoValor: Math.max(1, Number(o?.retencaoValor) || 5),
      minTamMB: Math.max(0, Number(o?.minTamMB) || 0),
      minIdadeSeg: Math.max(4, Number(o?.minIdadeSeg) || 5),
      ignorarExt: String(o?.ignorarExt || '').trim(),
      totalEnviados: 0,
      ultimoEnvio: null,
      enviados: {},
    };
    this._regrasRaw().push(regra);
    this._save();
    this._reconstruirWatchers();
    if (estado === 'auto' && this.iniciado && this.ativoGlobal()) {
      this.verificarAgora(regra.id, false).catch(() => {});
    }
    return this.info();
  }

  atualizarRegra(id, patch) {
    const r = this._regrasRaw().find((x) => x.id === id);
    if (!r) throw new Error('Regra não encontrada.');
    if (patch.estado !== undefined) {
      r.estado = (patch.estado === 'manual' || patch.estado === 'pausado') ? patch.estado : 'auto';
      r.ativo = r.estado !== 'pausado';
    } else if (patch.ativo !== undefined) {
      r.ativo = !!patch.ativo;
      r.estado = r.ativo ? 'auto' : 'pausado';
    }
    if (patch.modo !== undefined) r.modo = modoDeRegra(patch.modo);
    if (patch.lixeira !== undefined) r.lixeira = !!patch.lixeira;
    if (patch.recursivo !== undefined) r.recursivo = !!patch.recursivo;
    if (patch.ignorarPastasDev !== undefined) r.ignorarPastasDev = !!patch.ignorarPastasDev;
    if (patch.retencaoTipo !== undefined) r.retencaoTipo = patch.retencaoTipo;
    if (patch.retencaoValor !== undefined) r.retencaoValor = Math.max(1, Number(patch.retencaoValor) || 5);
    if ((patch.retencaoTipo !== undefined || patch.retencaoValor !== undefined) && this.engine.versoes) {
      const rem = this.engine.versoes.aplicarRetencao(r.remoteDir, {
        tipo: r.retencaoTipo || 'nenhuma',
        valor: r.retencaoValor || 5,
      });
      if (rem && rem.length) this.engine.apagarOrfas(rem).catch(() => {});
    }
    if (patch.remoteDir !== undefined) r.remoteDir = normalizaRemote(patch.remoteDir);
    if (patch.minTamMB !== undefined) r.minTamMB = Math.max(0, Number(patch.minTamMB) || 0);
    if (patch.minIdadeSeg !== undefined) r.minIdadeSeg = Math.max(4, Number(patch.minIdadeSeg) || 5);
    if (patch.ignorarExt !== undefined) r.ignorarExt = String(patch.ignorarExt || '').trim();
    this._save();
    this._reconstruirWatchers();
    if (estadoDeRegra(r) === 'auto' && this.iniciado && this.ativoGlobal()) {
      this.verificarAgora(r.id, false).catch(() => {});
    }
    return this.info();
  }

  removerRegra(id) {
    const arr = this._regrasRaw();
    const idx = arr.findIndex((x) => x.id === id);
    if (idx === -1) return this.info();
    arr.splice(idx, 1);
    for (const k of [...this.pending.keys()]) {
      if (k.startsWith(id + '::')) this.pending.delete(k);
    }
    this._save();
    this._reconstruirWatchers();
    return this.info();
  }

  setAtivo(ativo) {
    this.engine.config.pastaSyncAtivo = !!ativo;
    if (!ativo) {
      this.cancelled = true;
      clearTimeout(this.debounceTimer);
      clearTimeout(this.retryTimer);
    } else {
      this.cancelled = false;
    }
    this._save();
    this._reconstruirWatchers();
    if (ativo && this.iniciado) {
      this.verificarAgora(null, false).catch(() => {});
    }
    return this.info();
  }
}

module.exports = { PastaSyncManager };
