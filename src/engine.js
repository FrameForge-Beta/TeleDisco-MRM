'use strict';
// Liga tudo: Telegram + índice + servidor local + montagem da unidade.
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { IndexStore, norm, keyOf, baseOf, parentOf } = require('./index-store');
const { TelegramStorage } = require('./telegram');
const { DriveServer } = require('./webdav');
const { Mounter, winfspInstalled, freeLetters } = require('./mount');
const { lerChaveEmbutida } = require('./chave-api');
const QRCode = require('qrcode');
const { importarConversas, mesclarIndices } = require('./sync');
const { Pastas } = require('./pastas');
const { Miniaturas } = require('./miniaturas');
const { novoMetaCripto, validarChave, criarTransformCripto, deveCriptografar, gerarTrailerCripto } = require('./cripto');
const { PART_SIZE } = require('./webdav');
const { GerenciadorPartilha } = require('./partilha');
const { PastaSyncManager } = require('./pasta-sync');
const { VersoesStore } = require('./versoes-store');
const { BridgeServer } = require('./bridge');

function normalizaTelefone(p) {
  let s = String(p || '').trim();
  const temMais = s.startsWith('+') || s.startsWith('00');
  let d = s.replace(/[^0-9]/g, '');
  if (s.startsWith('00')) d = d.slice(2);
  if (!temMais) { d = d.replace(/^0+/, ''); if (d.length === 10 || d.length === 11) d = '55' + d; }
  // Brasil: tira o 0 antes do DDD (+55 0 92 ...) e confere o formato
  if (d.startsWith('55')) {
    d = '55' + d.slice(2).replace(/^0+/, '');
    const resto = d.slice(2);
    if (resto.length !== 10 && resto.length !== 11) throw new Error('Número incompleto. Digite DDD + número, ex.: +55 00 00000-0000');
  }
  if (d.length < 8) throw new Error('Número incompleto. Digite DDD + número, ex.: +55 00 00000-0000');
  return '+' + d;
}

const comTempo = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('tempo esgotado')), ms))]);

class Engine {
  /**
   * @param {object} o
   * @param {string} o.dataDir  pasta de dados (índice, cache, temporários)
   * @param {string} o.rclonePath
   * @param {(cfg:object)=>void} o.saveConfig  persiste config (segredos já cifrados pelo main)
   * @param {object} o.config   config atual {apiId, apiHash, session, channel, letter, cacheSizeGB, lastBackupMsgId}
   */
  constructor({ dataDir, legacyDataDir, rclonePath, cloudflaredPath, config, saveConfig, log, onState, trashItem }) {
    this.dataDir = dataDir;
    this.legacyDataDir = legacyDataDir || null;
    this.cloudflaredPath = cloudflaredPath || null;
    this.config = config || {};
    this.saveConfig = saveConfig || (() => {});
    this.logLines = [];
    this.log = (...a) => {
      const line = `[${new Date().toLocaleTimeString('pt-BR')}] ` + a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ');
      this.logLines.push(line); if (this.logLines.length > 300) this.logLines.shift();
      if (log) log(line);
      this._emit();
    };
    this.onState = onState || (() => {});
    this.tg = null;
    this.index = new IndexStore(path.join(dataDir, 'indice.json'));
    this.versoes = new VersoesStore(path.join(dataDir, 'versoes.json'));
    this.server = null;
    this.mounter = new Mounter({ rclonePath, cacheDir: this.cacheDir(), log: this.log });
    this.mounter.onUnexpectedExit = () => { this.miniaturas.parar(); this.log('A unidade foi desmontada inesperadamente.'); this._emit(); };
    this.miniaturas = new Miniaturas({ dir: dataDir, index: this.index, letra: () => (this.mounter.mode === 'rclone' ? this.mounter.letter : null), log: this.log, onChange: () => this._emit() });
    this.user = null;
    // reconectando | desconectado | aguardando-qr | aguardando-codigo | aguardando-senha | conectado | montado
    this.status = this.config.session && this._api() ? 'reconectando' : 'desconectado';
    this._backupTimer = null;
    this._backingUp = false;
    this.index.onChange = () => { this._scheduleBackup(); this._emit(); };
    this.pastas = new Pastas(this);
    this.partilha = new GerenciadorPartilha({ engine: this, dataDir, cloudflaredPath: this.cloudflaredPath });
    this.pastaSync = new PastaSyncManager({ engine: this, trashItem });
    this.bridge = new BridgeServer({ engine: this });
    this._limparTempOrfaos().catch(() => {});
    this._iniciarTimerLimpeza();
  }

  _iniciarTimerLimpeza() {
    clearInterval(this._tLimpeza);
    clearTimeout(this._tLimpeza1);
    const checar = () => {
      const horas = Number(this.config.limpezaAutoHoras) || 0;
      if (horas <= 0) return;
      const ultima = Number(this.config.ultimaLimpeza) || 0;
      if (Date.now() - ultima >= horas * 3600 * 1000) {
        this.limparCacheETemp(true).catch((e) => this.log('Limpeza automática:', e.message));
      }
    };
    this._tLimpeza1 = setTimeout(checar, 60 * 1000);
    this._tLimpeza = setInterval(checar, 30 * 60 * 1000);
  }

  _temTransferenciaAtiva() {
    return !!(this.server && [...this.server.active.values()].some((a) => a.type === 'enviando' || a.type === 'recebendo'));
  }

  async _tamanhoPastaAsync(dir) {
    const fsp = fs.promises;
    let bytes = 0, arquivos = 0;
    const walk = async (d) => {
      let itens;
      try { itens = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
      for (const it of itens) {
        if (it.name === 'rclone-vazio.conf' || it.name === 'rclone.conf') continue;
        const full = path.join(d, it.name);
        if (it.isDirectory()) await walk(full);
        else {
          try { const st = await fsp.stat(full); bytes += st.size; arquivos++; } catch {}
        }
      }
    };
    await walk(dir);
    return { bytes, arquivos };
  }

  async _limparPastaSeguraAsync(dir) {
    const fsp = fs.promises;
    let bytes = 0, removidos = 0;
    const walk = async (d, raiz) => {
      let itens;
      try { itens = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
      for (const it of itens) {
        if (raiz && (it.name === 'rclone-vazio.conf' || it.name === 'rclone.conf')) continue;
        const full = path.join(d, it.name);
        if (it.isDirectory()) {
          await walk(full, false);
          await fsp.rmdir(full).catch(() => {});
        } else {
          let tam = 0;
          try { tam = (await fsp.stat(full)).size; } catch {}
          try { await fsp.rm(full, { force: true }); bytes += tam; removidos++; } catch {}
        }
      }
    };
    await walk(dir, true);
    return { bytes, removidos };
  }

  _pastasCacheTemp() {
    const dirs = new Set([this.cacheDir(), this.tempDir(), path.join(this.dataDir, 'cache'), path.join(this.dataDir, 'temp')]);
    if (this.legacyDataDir && this.legacyDataDir !== this.dataDir && fs.existsSync(this.legacyDataDir)) {
      dirs.add(path.join(this.legacyDataDir, 'cache'));
      dirs.add(path.join(this.legacyDataDir, 'temp'));
    }
    return [...dirs];
  }

  _atualizarInfoCacheTemp() {
    if (this._atualizandoCacheTemp) return;
    this._atualizandoCacheTemp = true;
    (async () => {
      let bytes = 0, arquivos = 0;
      for (const d of this._pastasCacheTemp()) {
        const r = await this._tamanhoPastaAsync(d);
        bytes += r.bytes;
        arquivos += r.arquivos;
      }
      this._cacheTempInfo = { bytes, arquivos };
      this._cacheTempInfoAt = Date.now();
    })().catch(() => {}).finally(() => { this._atualizandoCacheTemp = false; this._emit(); });
  }

  infoCacheTemp() {
    if (!this._cacheTempInfo || Date.now() - (this._cacheTempInfoAt || 0) > 30000) {
      this._atualizarInfoCacheTemp();
    }
    const base = this._cacheTempInfo || { bytes: 0, arquivos: 0 };
    return { ...base, limpezaAutoHoras: Number(this.config.limpezaAutoHoras) || 0, ultimaLimpeza: this.config.ultimaLimpeza || null };
  }

  async limparCacheETemp(automatica) {
    if (this._temTransferenciaAtiva()) {
      if (automatica) return { pulado: true, bytes: 0, removidos: 0 };
      throw new Error('Há envios em andamento. Aguarde terminar antes de limpar o cache e os temporários.');
    }
    let bytes = 0, removidos = 0;
    for (const d of this._pastasCacheTemp()) {
      const r = await this._limparPastaSeguraAsync(d);
      bytes += r.bytes;
      removidos += r.removidos;
    }
    this._cacheTempInfo = null;
    this._cacheTempInfoAt = 0;
    this.config.ultimaLimpeza = Date.now();
    this.saveConfig(this.config);
    this.log(`${automatica ? 'Limpeza automática' : 'Limpeza manual'}: ${removidos} arquivo(s) removido(s) de cache/temp (${(bytes / (1024 * 1024)).toFixed(1)} MB liberados).`);
    this._emit();
    return { bytes, removidos };
  }

  setLimpezaAutoHoras(horas) {
    const h = Math.max(0, Math.min(720, Number(horas) || 0));
    this.config.limpezaAutoHoras = h;
    if (h > 0 && !this.config.ultimaLimpeza) this.config.ultimaLimpeza = Date.now();
    this.saveConfig(this.config);
    this._iniciarTimerLimpeza();
    this._emit();
  }

  cacheDir() {
    const c = String(this.config.cacheDirCustom || '').trim();
    return c || path.join(this.dataDir, 'cache');
  }

  tempDir() {
    const t = String(this.config.tempDirCustom || '').trim();
    return t || path.join(this.dataDir, 'temp');
  }

  async _limparTempOrfaos() {
    const fsp = fs.promises;
    const dirs = new Set([this.tempDir(), path.join(this.dataDir, 'temp')]);
    for (const tmpDir of dirs) {
      try {
        const list = await fsp.readdir(tmpDir);
        for (const f of list) {
          if (f.endsWith('.part') || f.endsWith('.tmp') || f.endsWith('.tdpart')) {
            await fsp.rm(path.join(tmpDir, f), { force: true }).catch(() => {});
          }
        }
      } catch {}
    }
  }

  async refreshLetters() { this._letters = await freeLetters(this.mounter.letter); this._emit(); return this._letters; }

  _emit() { clearTimeout(this._emitT); this._emitT = setTimeout(() => this.onState(this.state()), 100); }

  state() {
    const s = this.index.stats();
    return {
      status: this.status,
      semRede: !!this._semRede,
      user: this.user,
      hasApi: !!this._api(),
      phone: this._phone || '',
      qr: this.qr,
      channel: this.config.channel ? { title: String(this.config.channel.title || 'TeleDisco MRM').replace(/xerife\s*teledisco/ig, 'TeleDisco MRM').replace(/xerife/ig, 'MRM') } : null,
      volumeLabel: this.config.volumeLabel || 'TeleDisco MRM',
      mounted: this.mounter.letter ? { letter: this.mounter.letter, mode: this.mounter.mode } : null,
      letter: this.config.letter || 'T',
      cacheSizeGB: this.config.cacheSizeGB || 10,
      freeLetters: this._letters || [],
      winfsp: winfspInstalled(),
      rclone: this.mounter.hasRclone(),
      stats: s,
      activity: this._atividadeVisivel(),
      log: this.logLines.slice(-80),
      dataDir: this.dataDir,
      sync: this._syncInfo(),
      previas: this.tg && this.tg.previas ? this.tg.previas.info() : null,
      previasAtivo: this.config.previas !== false,
      usarTemp: this.config.usarTemp !== false,
      modoPastas: this.config.modoPastas || 'canais',
      criptoJob: this._criptoJob || null,
      driveJob: this._driveJob || null,
      partilha: this.partilha ? this.partilha.info() : null,
      pastaSync: this.pastaSync ? this.pastaSync.info() : null,
      bridge: this.bridge ? this.bridge.info() : null,
      cacheTemp: this.infoCacheTemp(),
      miniaturas: { ...this.miniaturas.info(), ligado: this.config.miniaturas !== false },
    };
  }

  /**
   * Transferências mostradas na tela. Leituras pequenas (o Windows montando ícones/miniaturas e o
   * pré-carregador) ficam ocultas: só aparece download de verdade (cópia, abrir arquivo grande).
   */
  _atividadeVisivel() {
    const lista = [];
    if (this.server) {
      const mini = this.miniaturas.atual ? this.miniaturas.atual.split('/').pop() : null;
      for (const a of this.server.active.values()) {
        if (a.type !== 'baixando' || (a.name !== mini && a.done >= 8 * 1024 * 1024)) lista.push(a);
      }
    }
    if (this._downloadJob) lista.push(this._downloadJob);
    if (this._driveJob) {
      lista.push({ type: 'enviando', name: this._driveJob.file, done: this._driveJob.done, total: this._driveJob.total });
    }
    if (this.pastaSync && this.pastaSync.job) {
      lista.push({ type: 'enviando', name: this.pastaSync.job.file, done: this.pastaSync.job.done, total: this.pastaSync.job.total });
    }
    return lista;
  }

  _newClient(session) {
    if (this.tg) this.tg.disconnect();
    const k = this._api();
    if (!k) throw new Error('Chave do app não configurada.');
    this.tg = new TelegramStorage({ apiId: k.apiId, apiHash: k.apiHash, session: session === undefined ? this.config.session : session, log: this.log, cacheDir: path.join(this.dataDir, 'previas'), previasAtivo: this.config.previas !== false, downloadParallel: this.config.downloadParallel || 8 });
  }

  /** Chave própria (avançado) tem prioridade; senão usa a embutida no app. */
  _api() {
    if (this.config.apiId && this.config.apiHash) return { apiId: this.config.apiId, apiHash: this.config.apiHash };
    return lerChaveEmbutida();
  }

  // ---------- Login por QR Code ----------
  async startQr() {
    if (this._qrCancel) return; // já rodando
    if (this.status === 'reconectando') return; // ainda entrando com o login salvo
    const cancel = { cancelled: false };
    this._qrCancel = cancel;
    try {
      this._newClient('');
      await this.tg.connect();
      this.status = 'aguardando-qr';
      this._emit();
      const r = await this.tg.qrLogin(async (url, expires) => {
        if (cancel.cancelled) return;
        const dataUrl = await QRCode.toDataURL(url, { margin: 1, width: 320, color: { dark: '#04121a', light: '#ffffff' } });
        this.qr = { dataUrl, expires };
        this._emit();
      }, cancel);
      this.qr = null;
      if (r.needPassword) { this.status = 'aguardando-senha'; this._emit(); return r; }
      await this._afterLogin();
      return r;
    } catch (e) {
      this.qr = null;
      if (e.cancelled) return { cancelled: true };
      if (this.status === 'aguardando-qr') this.status = 'desconectado';
      this._emit();
      throw e;
    } finally {
      if (this._qrCancel === cancel) this._qrCancel = null;
    }
  }

  cancelQr() {
    const c = this._qrCancel;
    if (!c) return;
    c.cancelled = true;
    if (c.wake) c.wake();
    this._qrCancel = null;
    this.qr = null;
    if (this.status === 'aguardando-qr') this.status = 'desconectado';
    this._emit();
  }

  /**
   * Ao abrir o app: entra com o login salvo. Sem internet (PC acabou de ligar), tenta de novo sozinho
   * até conseguir. Só pede login de novo se o Telegram disser que a sessão foi encerrada.
   */
  async resume() {
    if (!this._api() || !this.config.session) { this.log(`Sem login salvo (chave: ${this._api() ? 'ok' : 'falta'}, sessão: ${this.config.session ? 'ok' : 'vazia'}). Mostrando login.`); this.status = 'desconectado'; this._emit(); return false; }
    this.log('Entrando com o login salvo...');
    this.status = 'reconectando';
    this._emit();
    for (let t = 0; this.status === 'reconectando'; t++) {
      try {
        this._newClient();
        await comTempo(this.tg.connect(), 25000);
        const r = await comTempo(this.tg.sessaoValida(), 25000);
        if (r === false) {
          this.log('O Telegram encerrou esta sessão (removida em Dispositivos?). Entre de novo.');
          this.config.session = ''; this.saveConfig(this.config);
          this.status = 'desconectado'; this._emit();
          return false;
        }
        if (this.status !== 'reconectando') return false;
        await this._afterLogin();
        return true;
      } catch (e) {
        if (this.status !== 'reconectando') return false;
        const seg = Math.min(5 * (t + 1), 30);
        this._semRede = true;
        this.log(`Sem conexão com o Telegram (${e.errorMessage || e.message}). Tentando de novo em ${seg}s...`);
        this._emit();
        await new Promise((res) => { this._acordar = res; setTimeout(res, seg * 1000); });
      } finally { this._semRede = this.status === 'reconectando' && this._semRede; }
    }
    return false;
  }

  /** "Entrar com outra conta" enquanto reconecta. */
  pararReconexao() {
    if (this.status !== 'reconectando') return;
    this.status = 'desconectado';
    if (this._acordar) this._acordar();
    if (this.tg) this.tg.disconnect();
    this._emit();
  }

  async sendCode(phone) {
    phone = normalizaTelefone(phone);
    this.cancelQr();
    this._newClient('');
    await this.tg.connect();
    const r = await this.tg.sendCode(phone);
    this.status = 'aguardando-codigo';
    this.log('Código enviado para', phone, r.viaApp ? '(no app do Telegram)' : '(por SMS)');
    this._emit();
    return r;
  }

  async signIn(code) {
    const r = await this.tg.signIn(code);
    if (r.needPassword) { this.status = 'aguardando-senha'; this._emit(); return r; }
    await this._afterLogin();
    return r;
  }

  async checkPassword(pw) {
    await this.tg.checkPassword(pw);
    await this._afterLogin();
    return { ok: true };
  }

  async _afterLogin() {
    this.qr = null;
    this.config.session = this.tg.sessionString();
    // com tempo limite: se o Telegram não responder (ex.: app fechado à força há pouco), tenta de novo
    this.user = await comTempo(this.tg.me(), 30000);
    this.log('Conectado como', this.user.name || this.user.phone);
    const ch = await comTempo(this.tg.ensureChannel(this.config.channel), 60000);
    if (ch.created) this.log('Canal privado criado:', ch.title);
    else this.log('Usando canal:', ch.title || this.config.channel?.title);
    this.config.channel = { id: ch.id, hash: ch.hash, title: ch.title || this.config.channel?.title || 'TeleDisco MRM' };
    this.saveConfig(this.config);
    await this._loadIndex(ch.created);
    this.status = 'conectado';
    await this._startServer();
    this._iniciarTimers();
    if (this.partilha) this.partilha.iniciarSeNecessario().catch(() => {});
    if (this.pastaSync) this.pastaSync.iniciar();
    if (this.bridge) this.bridge.start().catch(() => {});
    this._aplicarFotosCanaisTeleDisco().catch(() => {});
    this._emit();
    if (this.onLoggedIn) this.onLoggedIn();
  }

  async _loadIndex(fresh) {
    const hasLocal = this.index.load();
    if (fresh) { if (!hasLocal) this.index.saveNow(); return; }
    try {
      const remoto = await this.tg.findLatestIndex(hasLocal ? this.config.lastBackupMsgId : null);
      if (remoto && !remoto.igual) {
        if (!hasLocal) {
          this.index.fromJSON(remoto.data);
          this.index.saveNow();
          this._gravarBase(remoto.data);
          this.config.lastBackupMsgId = remoto.msgId;
          this.saveConfig(this.config);
          this.log(`Índice restaurado do Telegram (${this.index.stats().files} arquivos).`);
        } else this._aplicarRemoto(remoto);
      }
    } catch (e) { this.log('Não consegui ler o índice do canal:', e.message); }
    this.log(`Índice: ${this.index.stats().files} arquivos, ${this.index.stats().dirs} pastas.`);
  }

  // ---------- Vários computadores: o índice no canal é mesclado com o local ----------
  _arqBase() { return path.join(this.dataDir, 'indice-base.json'); }
  _lerBase() { try { return JSON.parse(fs.readFileSync(this._arqBase(), 'utf8')); } catch { return null; } }
  _gravarBase(json) { try { fs.writeFileSync(this._arqBase(), JSON.stringify(json)); } catch {} }

  /** Junta o índice que outro computador salvou no canal com o deste computador. */
  _aplicarRemoto(remoto) {
    const { json, igualAoRemoto } = mesclarIndices(this._lerBase(), this.index.toJSON(), remoto.data);
    const antes = this.index.stats().files;
    this.index.fromJSON(json);
    this.index.saveNow();
    this._gravarBase(remoto.data);
    this.config.lastBackupMsgId = remoto.msgId;
    this.saveConfig(this.config);
    if (!igualAoRemoto) this.index.changed(); // envia a versão juntada
    const depois = this.index.stats().files;
    this.log(`Mudanças de outro computador aplicadas (${depois - antes >= 0 ? '+' : ''}${depois - antes} arquivos).`);
    this._emit();
  }

  _serial(fn) {
    const r = (this._fila || Promise.resolve()).then(fn, fn);
    this._fila = r.catch(() => {});
    return r;
  }

  /** Procura no canal um índice mais novo salvo por outro computador. */
  buscarMudancas() {
    return this._serial(async () => {
      if (!this.tg || !this.tg.peer) return false;
      const remoto = await comTempo(this.tg.findLatestIndex(this.config.lastBackupMsgId), 25000);
      this._ultimaBusca = Date.now();
      if (!remoto || remoto.igual) { this._emit(); return false; }
      this._aplicarRemoto(remoto);
      return true;
    });
  }

  // ---------- Sincronização com as conversas do Telegram ----------
  _syncInfo() {
    const sy = this.index.meta.sync || {};
    const chats = Object.values(sy.chats || {});
    return {
      rodando: !!this._sync, progresso: this._syncProg || null, ultimo: sy.ultimo || null,
      marcadas: chats.filter((c) => c.on).length, auto: this.config.syncAuto !== false, intervaloMin: this._syncMinutos(), ultimaBusca: this._ultimaBusca || null,
      pastas: this.pastas.lista(),
    };
  }

  _syncMinutos() {
    const m = Number(this.config.syncIntervaloMin);
    return Number.isFinite(m) && m >= 1 ? Math.min(1440, Math.round(m)) : 15;
  }

  async listarConversas() {
    if (!this.tg) throw new Error('Conecte ao Telegram primeiro.');
    const forumId = this.config.forum && this.config.forum.id ? String(this.config.forum.id) : null;
    const lista = (await this.tg.listarConversas()).filter((c) => !(forumId && c.ref.type === 'channel' && String(c.ref.id) === forumId));
    const telediscoIds = new Set();
    if (this.config.canal && this.config.canal.id) telediscoIds.add(String(this.config.canal.id));
    for (const p of Object.values(this.pastas.mapa())) {
      if (p && p.ref && p.ref.type === 'channel' && p.ref.id) telediscoIds.add(String(p.ref.id));
    }
    const salvas = this.index.meta.sync?.chats;
    for (const c of lista) {
      const s = salvas?.[c.key];
      c.on = s ? !!s.on : (!salvas && (c.kind === 'salvas' || c.criador)); // 1ª vez: Mensagens Salvas + o que é seu
      c.jaSincronizada = !!(s && s.lastId);
      c.criadoTeleDisco = c.ref?.type === 'channel' && telediscoIds.has(String(c.ref.id));
    }
    return lista;
  }

  salvarSync({ conversas, auto, intervaloMin }) {
    const meta = this.index.meta;
    meta.sync = meta.sync || {};
    meta.sync.chats = meta.sync.chats || {};
    for (const c of conversas || []) {
      const old = meta.sync.chats[c.key];
      if (old && !!old.on === !!c.on && old.title === c.title) continue;
      if (!old && !c.on) continue;
      meta.sync.chats[c.key] = { ...(old || {}), key: c.key, title: c.title, kind: c.kind, ref: c.ref, on: !!c.on, at: Date.now() };
    }
    let mudouTimer = false;
    if (auto !== undefined) { this.config.syncAuto = !!auto; mudouTimer = true; }
    if (intervaloMin !== undefined) {
      const m = Math.max(1, Math.min(1440, parseInt(intervaloMin, 10) || 15));
      this.config.syncIntervaloMin = m;
      mudouTimer = true;
    }
    if (mudouTimer) {
      this.saveConfig(this.config);
      this._reagendarSync();
    }
    this.index.changed();
    return this._syncInfo();
  }

  cancelarSync() {
    if (!this._sync) return false;
    this._syncCancelado = true;
    this.log('Sincronização interrompida pelo usuário.');
    this._emit();
    return true;
  }

  /** Traz para a unidade os arquivos novos das conversas marcadas. */
  sincronizar(automatica = false) {
    if (this._sync) return this._sync;
    this._syncCancelado = false;
    const cancelado = () => this._parando || this._syncCancelado;
    this._sync = (async () => {
      try {
        this._syncProg = { etapa: 'Verificando mudanças de outros computadores...' };
        this._emit();
        await comTempo(this.buscarMudancas(), 30000).catch((e) => this.log('Não consegui buscar mudanças:', e.message));
        if (cancelado()) return 0;

        this._syncProg = { etapa: 'Sincronizando pastas vinculadas...' };
        this._emit();
        await comTempo(this.cicloPastas(!automatica, cancelado), 45000).catch((e) => this.log('Pastas:', e.errorMessage || e.message));
        if (cancelado()) return 0;

        const chats = Object.values(this.index.meta.sync?.chats || {}).filter((c) => c.on);
        if (!chats.length) {
          this.index.meta.sync = this.index.meta.sync || {};
          this.index.meta.sync.ultimo = Date.now();
          this.index.changed();
          return 0;
        }
        this.log(`Sincronizando ${chats.length} conversa(s)...`);
        this._syncProg = { etapa: `Preparando ${chats.length} conversa(s)...` };
        this._emit();
        const n = await importarConversas(this.tg, this.index, chats, {
          log: this.log,
          progresso: (pr) => { this._syncProg = pr; this._emit(); },
          cancelado,
        });
        if (!cancelado()) {
          this.index.meta.sync = this.index.meta.sync || {};
          this.index.meta.sync.ultimo = Date.now();
          this.index.changed();
          this.log(`Sincronização concluída: ${n} arquivo(s) novo(s) na unidade (pasta Telegram).`);
        }
        return n;
      } catch (e) {
        this.log('Falha na sincronização:', e.errorMessage || e.message);
        throw e;
      } finally { this._sync = null; this._syncProg = null; this._syncCancelado = false; this._emit(); }
    })();
    return this._sync;
  }

  _reagendarSync() {
    clearInterval(this._tSync);
    clearTimeout(this._tSync1);
    const auto = () => { if (this.config.syncAuto !== false && this._syncInfo().marcadas) this.sincronizar(true).catch(() => {}); };
    const intervaloMs = this._syncMinutos() * 60 * 1000;
    this._tSync = setInterval(auto, intervaloMs);
  }

  _iniciarTimers() {
    this._pararTimers();
    this._parando = false;
    this._tBusca = setInterval(() => { if (!this._sync) this.buscarMudancas().catch((e) => this.log('Busca de mudanças falhou:', e.message)); }, 60 * 1000);
    const auto = () => { if (this.config.syncAuto !== false && this._syncInfo().marcadas) this.sincronizar(true).catch(() => {}); };
    const intervaloMs = this._syncMinutos() * 60 * 1000;
    this._tSync = setInterval(auto, intervaloMs);
    // Só dispara logo ao abrir se já passou o intervalo configurado desde a última sincronização
    const ultimo = this.index.meta?.sync?.ultimo || 0;
    const falta = Math.max(25 * 1000, intervaloMs - (Date.now() - ultimo));
    if (falta < intervaloMs) this._tSync1 = setTimeout(auto, falta);
    const pastas = () => { if (!this._sync) comTempo(this.cicloPastas(false), 45000).catch((e) => this.log('Pastas:', e.errorMessage || e.message)); };
    this._tPastas = setInterval(pastas, 3 * 60 * 1000);
    this._tPastas1 = setTimeout(pastas, 15 * 1000);
  }

  /** Pastas: sincroniza canais privados ou tópicos do supergrupo conforme o modo configurado. */
  cicloPastas(completo, cancelado) {
    return this._serial(async () => {
      if (!this.tg || !this.tg.peer) return;
      if (this.pastas.modo() === 'unico') return;
      if (cancelado && cancelado()) return;
      const meta = this.index.meta;
      if (!meta.pastasMigradas) { // versões antigas: as pastas que já existiam também ganham canal/tópico
        for (const n of this.index.list('/')) if (n.type === 'dir') { const t = this.pastas.topo(n.path); if (t) this.pastas.pendentes.add(t); }
        meta.pastasMigradas = true;
        this.index.changed();
      }
      await this.pastas.processarPendentes();
      if (cancelado && cancelado()) return;
      await this.pastas.detectar();
      if (cancelado && cancelado()) return;
      await this.pastas.importar(cancelado);
      if (completo && !(cancelado && cancelado())) await this.pastas.verificarApagados(cancelado);
      this._emit();
    });
  }

  listarPastasTeleDisco() {
    const mapa = new Map();
    mapa.set('/', '/');
    for (const nd of this.index.nodes.values()) {
      if (nd && nd.type === 'dir' && nd.path) mapa.set(keyOf(nd.path), nd.path);
    }
    if (this.pastas) {
      for (const e of Object.values(this.pastas.mapa())) {
        if (e && !e.off && e.path && !mapa.has(keyOf(e.path))) mapa.set(keyOf(e.path), e.path);
      }
    }
    const dirs = [...mapa.values()].filter((p) => p !== '/');
    dirs.sort((a, b) => a.localeCompare(b, 'pt', { sensitivity: 'base' }));
    return ['/', ...dirs];
  }

  async criarPastaTeleDisco(caminho) {
    if (!this.tg || !this.tg.peer) throw new Error('Conecte ao Telegram primeiro.');
    let raw = String(caminho || '').trim().replace(/\\/g, '/');
    if (!raw || raw === '/') throw new Error('Digite um nome válido para a nova pasta.');
    const segsLimpos = raw.split('/').filter(Boolean).map((seg) => {
      const s = seg.replace(/[<>:"|?*\x00-\x1f]/g, '').replace(/[. ]+$/, '').trim();
      if (!s || s === '.' || s === '..') throw new Error(`Nome de pasta inválido: "${seg}". Evite caracteres especiais ou ponto no final.`);
      return s;
    });
    if (!segsLimpos.length) throw new Error('Digite um nome válido para a nova pasta.');
    const clean = norm('/' + segsLimpos.join('/'));
    if (clean === '/') throw new Error('Digite um nome válido para a nova pasta.');
    const existing = this.index.get(clean);
    if (existing && existing.type === 'file') throw new Error('Já existe um arquivo com esse nome na unidade.');
    let cur = '';
    for (const seg of segsLimpos) {
      cur += '/' + seg;
      if (!this.index.get(cur)) {
        this.index.mkdirp(cur, true);
        this.index.changed();
        if (this.pastas) this.pastas.aoCriarPasta(cur);
      }
    }
    this.index.saveNow();
    this.log(`Pasta criada no TeleDisco: ${clean}`);
    this._emit();
    return { path: clean, dirs: this.listarPastasTeleDisco() };
  }

  async apagarPastaTeleDisco(caminho, apagarNoTelegram = false) {
    if (!this.tg || !this.tg.peer) throw new Error('Conecte ao Telegram primeiro.');
    const clean = norm(String(caminho || ''));
    if (!clean || clean === '/' || keyOf(clean) === '/telegram') {
      throw new Error('Esta pasta não pode ser apagada.');
    }
    const node = this.index.get(clean);
    if (!node || node.type !== 'dir') throw new Error('Pasta não encontrada na unidade.');
    const top = this.pastas ? this.pastas.topo(clean) : null;
    const ent = top && this.pastas ? this.pastas.entrada(top) : null;
    const isRootFolder = !!(top && norm(clean) === top);

    const removed = this.index.remove(clean);
    if (isRootFolder && ent) {
      if (apagarNoTelegram && ent.ref && !ent.ref.topicId) {
        try {
          await this.tg.apagarCanalPartilha(ent.ref);
          delete this.pastas.mapa()[keyOf(top)];
          this.log(`Pasta "${clean}" e o canal "${ent.title}" foram apagados.`);
        } catch (e) {
          ent.off = true;
          ent.at = Date.now();
          this.log(`Pasta "${clean}" removida da unidade, mas não consegui apagar o canal no Telegram: ${e.errorMessage || e.message}`);
        }
      } else {
        ent.off = true;
        ent.at = Date.now();
        this.log(`Pasta "${clean}" removida da unidade.`);
      }
      this.index.changed();
    } else if (removed.length) {
      await this.apagarOrfas(removed).catch(() => {});
      this.log(`Subpasta "${clean}" removida da unidade.`);
    } else {
      this.log(`Subpasta "${clean}" removida da unidade.`);
    }
    this.index.saveNow();
    this._emit();
    return { ok: true };
  }

  /** Lista pastas e arquivos para a aba "Meu Drive" (independente de disco montado). */
  listarDrive({ pasta = '/', busca = '', ordem = 'nome' } = {}) {
    let dir = norm(pasta || '/');
    if (!this.index.get(dir) || this.index.get(dir).type !== 'dir') dir = '/';
    const b = String(busca || '').trim().toLowerCase();
    const pastas = [];
    const arquivos = [];
    let pastaBytes = 0;

    const contarSubarvore = (k) => {
      let arqs = 0, bytes = 0;
      const stack = [k];
      while (stack.length) {
        const cur = stack.pop();
        for (const ck of this.index.children.get(cur) || []) {
          const nd = this.index.nodes.get(ck);
          if (!nd) continue;
          if (nd.type === 'dir') stack.push(ck);
          else { arqs++; bytes += nd.size || 0; }
        }
      }
      return { arqs, bytes };
    };

    if (b) {
      const stack = [keyOf(dir)];
      while (stack.length) {
        const cur = stack.pop();
        for (const ck of this.index.children.get(cur) || []) {
          const nd = this.index.nodes.get(ck);
          if (!nd) continue;
          const nm = baseOf(nd.path);
          if (nd.type === 'dir') {
            stack.push(ck);
            if (nm.toLowerCase().includes(b)) {
              const c = contarSubarvore(ck);
              pastas.push({ name: nm, path: nd.path, mtime: nd.mtime || 0, totalArqs: c.arqs, totalBytes: c.bytes });
            }
          } else if (nm.toLowerCase().includes(b)) {
            arquivos.push({ name: nm, path: nd.path, size: nd.size || 0, mtime: nd.mtime || 0, enc: !!nd.enc });
            pastaBytes += nd.size || 0;
          }
        }
      }
    } else {
      for (const ck of this.index.children.get(keyOf(dir)) || []) {
        const nd = this.index.nodes.get(ck);
        if (!nd) continue;
        const nm = baseOf(nd.path);
        if (nd.type === 'dir') {
          const c = contarSubarvore(ck);
          pastas.push({ name: nm, path: nd.path, mtime: nd.mtime || 0, totalArqs: c.arqs, totalBytes: c.bytes });
          pastaBytes += c.bytes;
        } else {
          arquivos.push({ name: nm, path: nd.path, size: nd.size || 0, mtime: nd.mtime || 0, enc: !!nd.enc });
          pastaBytes += nd.size || 0;
        }
      }
    }

    const cmp = ordem === 'data'
      ? (a, x) => (x.mtime || 0) - (a.mtime || 0)
      : ordem === 'tamanho'
        ? (a, x) => (x.size ?? x.totalBytes ?? 0) - (a.size ?? a.totalBytes ?? 0)
        : (a, x) => a.name.localeCompare(x.name, 'pt', { sensitivity: 'base' });
    pastas.sort(cmp);
    arquivos.sort(cmp);

    return { pastaAtual: dir, pastas, arquivos, totalBytes: pastaBytes };
  }

  /** Envia arquivos ou pastas locais direto para uma pasta no Meu Drive (streaming). */
  async driveUploadArquivos(pastaDestino, caminhosPc) {
    if (!this.tg || !this.tg.peer) throw new Error('Conecte ao Telegram primeiro.');
    if (this._driveJob) throw new Error('Já existe um envio em andamento no Meu Drive.');
    const baseRemote = norm(pastaDestino || '/');
    const lista = [];
    const fsp = fs.promises;

    const coletar = async (localPath, relPrefix) => {
      let st;
      try { st = await fsp.lstat(localPath); } catch { return; }
      if (st.isSymbolicLink()) return;
      const nome = path.basename(localPath).replace(/[<>:"|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').trim() || 'item';
      const rel = relPrefix ? `${relPrefix}/${nome}` : nome;
      if (st.isDirectory()) {
        const entries = await fsp.readdir(localPath).catch(() => []);
        if (!entries.length) {
          const emptyDir = norm((baseRemote === '/' ? '' : baseRemote) + '/' + rel);
          if (!this.index.get(emptyDir)) {
            this.index.mkdirp(emptyDir, true);
            this.index.changed();
            if (this.pastas) this.pastas.aoCriarPasta(emptyDir);
          }
          return;
        }
        for (const ent of entries) await coletar(path.join(localPath, ent), rel);
      } else if (st.isFile()) {
        lista.push({ localPath, rel, size: st.size, mtimeMs: st.mtimeMs });
      }
    };

    for (const p of caminhosPc || []) {
      if (p) await coletar(String(p), '');
    }
    if (!lista.length) return { enviados: 0 };

    const totalBytes = lista.reduce((s, x) => s + (x.size || 0), 0);
    this._driveCancelado = false;
    const cryptoCfg = {
      modo: this.config.cryptoModo || 'desligada',
      alg: this.config.cryptoAlg || 'aes-256-ctr',
      pastas: this.config.cryptoPastas || '/Cofre',
      senha: this.config.cryptoSenha || '',
    };
    const ramKB = Math.max(512, Math.min(2097152, Number(this.config.ramUploadKB) || 131072));
    let enviados = 0;
    let doneGlobal = 0;

    try {
      for (let idx = 0; idx < lista.length; idx++) {
        if (this._driveCancelado) throw new Error('Envio cancelado pelo usuário.');
        const item = lista[idx];
        const destPath = norm((baseRemote === '/' ? '' : baseRemote) + '/' + item.rel);
        const destDir = parentOf(destPath);
        const name = baseOf(destPath);

        if (destDir !== '/') {
          let cur = '';
          for (const seg of destDir.split('/').filter(Boolean)) {
            cur += '/' + seg;
            if (!this.index.get(cur)) {
              this.index.mkdirp(cur, true);
              this.index.changed();
              if (this.pastas) this.pastas.aoCriarPasta(cur);
            }
          }
        }

        const encCtx = deveCriptografar(destPath, cryptoCfg) && item.size > 0
          ? novoMetaCripto(cryptoCfg.senha, cryptoCfg.alg)
          : null;
        const cipher = encCtx ? criarTransformCripto(encCtx.key, encCtx.meta, 0) : null;
        const id = encCtx ? crypto.randomBytes(6).toString('hex') : null;

        this._driveJob = {
          file: name,
          idx: idx + 1,
          totalArqs: lista.length,
          done: doneGlobal,
          total: totalBytes,
        };
        this._emit();

        let fh = null;
        const parts = [];
        let ref = null;
        try {
          ref = this.pastas ? await this.pastas.canalPara(destPath) : null;
          if (item.size > 0) {
            fh = await fsp.open(item.localPath, 'r');
            let filePos = 0;
            const readExact = async (n) => {
              if (this._driveCancelado) throw new Error('Envio cancelado pelo usuário.');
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
            const numParts = Math.ceil(item.size / PART_SIZE);
            let sent = 0;
            for (let i = 0; i < numParts; i++) {
              if (this._driveCancelado) throw new Error('Envio cancelado pelo usuário.');
              const partLen = Math.min(PART_SIZE, item.size - sent);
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
              const r = await this.tg.uploadStreamPart(readerFn, uploadLen, partName, caption, (frac) => {
                if (this._driveJob) {
                  this._driveJob.done = doneGlobal + sent + Math.round(frac * partLen);
                  this._emit();
                }
              }, ref, ramKB);
              sent += partLen;
              parts.push(ref ? { msgId: r.msgId, size: partLen, chat: ref, dono: true } : { msgId: r.msgId, size: partLen });
            }
          }
          const old = this.index.putFile(destPath, { size: item.size, parts, mtime: item.mtimeMs, enc: encCtx ? encCtx.meta : undefined });
          await this.apagarOrfas(old).catch(() => {});
          doneGlobal += item.size;
          enviados++;
        } catch (e) {
          if (parts.length) this.tg.deleteMessages(parts.map((x) => x.msgId), ref).catch(() => {});
          throw e;
        } finally {
          if (fh) await fh.close().catch(() => {});
        }
      }
      this.index.saveNow();
      this.log(`Meu Drive: ${enviados} arquivo(s) enviado(s) para ${baseRemote}.`);
      return { enviados };
    } finally {
      this._driveJob = null;
      this._driveCancelado = false;
      this._emit();
    }
  }

  cancelarDriveJob() {
    if (!this._driveJob) return false;
    this._driveCancelado = true;
    this.log('Envio no Meu Drive cancelado pelo usuário.');
    this._emit();
    return true;
  }

  driveRenomear(caminhoAntigo, novoNome) {
    const src = norm(caminhoAntigo);
    if (!src || src === '/' || keyOf(src) === '/telegram') throw new Error('Este item não pode ser renomeado.');
    const limpo = String(novoNome || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/[. ]+$/, '').trim();
    if (!limpo || limpo === '.' || limpo === '..') throw new Error('Nome inválido.');
    const dst = norm((parentOf(src) === '/' ? '' : parentOf(src)) + '/' + limpo);
    if (keyOf(dst) === keyOf(src) && src === dst) return { path: dst };
    this.index.move(src, dst, false);
    if (this.pastas) this.pastas.aoMover(src, dst, false);
    this.index.saveNow();
    this.log(`Meu Drive: renomeado "${src}" → "${dst}".`);
    this._emit();
    return { path: dst };
  }

  driveMover(caminhoOrigem, pastaDestino) {
    const src = norm(caminhoOrigem);
    const dstDir = norm(pastaDestino || '/');
    if (!src || src === '/' || keyOf(src) === '/telegram') throw new Error('Este item não pode ser movido.');
    const dstNode = this.index.get(dstDir);
    if (!dstNode || dstNode.type !== 'dir') throw new Error('Pasta de destino não encontrada.');
    const dst = norm((dstDir === '/' ? '' : dstDir) + '/' + baseOf(src));
    if (keyOf(dst) === keyOf(src)) return { path: dst };
    this.index.move(src, dst, false);
    if (this.pastas) this.pastas.aoMover(src, dst, false);
    this.index.saveNow();
    this.log(`Meu Drive: movido "${src}" → "${dst}".`);
    this._emit();
    return { path: dst };
  }

  async driveApagarArquivo(caminho) {
    const clean = norm(caminho);
    const node = this.index.get(clean);
    if (!node || node.type !== 'file') throw new Error('Arquivo não encontrado.');
    const removed = this.index.remove(clean);
    await this.apagarOrfas(removed).catch(() => {});
    this.index.saveNow();
    this.log(`Meu Drive: arquivo apagado "${clean}".`);
    this._emit();
    return { ok: true };
  }

  reativarPasta(chave) {
    const e = this.pastas.reativar(chave);
    this.log(`Pasta ${e.path} de volta na unidade (canal "${e.title}").`);
    this.cicloPastas(false).catch(() => {});
    return this._syncInfo();
  }

  /** Apaga do Telegram as mensagens que nenhum arquivo usa mais (só nos canais do TeleDisco). */
  async apagarOrfas(partes) { if (this.server && partes && partes.length) await this.server._deleteOrphans(partes); }

  _pararTimers() {
    this._parando = true;
    clearInterval(this._tBusca); clearInterval(this._tSync); clearTimeout(this._tSync1); clearInterval(this._tPastas); clearTimeout(this._tPastas1);
    clearInterval(this._tLimpeza); clearTimeout(this._tLimpeza1);
  }

  async _startServer() {
    if (this.server) return;
    this.token = crypto.randomBytes(24).toString('hex');
    const pa = this.pastas;
    this.server = new DriveServer({
      index: this.index, storage: this.tg, tmpDir: this.tempDir(), token: this.token, log: this.log, onActivity: () => this._emit(),
      getTmpDir: () => this.tempDir(),
      getTempMaxBytes: () => Math.max(1, Number(this.config.tempMaxGB) || 5) * 1024 ** 3,
      getRamUploadKB: () => Math.max(512, Math.min(2097152, Number(this.config.ramUploadKB) || 131072)),
      getCryptoConfig: () => ({
        modo: this.config.cryptoModo || 'desligada',
        alg: this.config.cryptoAlg || 'aes-256-ctr',
        pastas: this.config.cryptoPastas || '/Cofre',
        senha: this.config.cryptoSenha || '',
      }),
      usarTemp: () => this.config.usarTemp !== false,
      ganchos: { canalPara: (p) => pa.canalPara(p), aoCriarPasta: (p) => pa.aoCriarPasta(p), aoMover: (a, b, c) => pa.aoMover(a, b, c), antesDeApagar: (p) => pa.antesDeApagar(p), aoListar: (arqs) => { if (this.tg) this.tg.preaquecer(arqs); this.miniaturas.priorizar(arqs); }, usedTagsExtra: () => this.versoes.usedTags() },
    });
    await this.server.listen(0);
    this.log('Servidor local pronto na porta', this.server.port);
  }

  async mount(letter) {
    if (!this.server) throw new Error('Conecte ao Telegram primeiro.');
    if (this.mounter.letter) return this.state();
    if (letter) { this.config.letter = letter; this.saveConfig(this.config); }
    else {
      // automático: usa a letra salva (padrão T) ou a primeira livre a partir do fim
      const livres = await freeLetters();
      const pref = this.config.letter || 'T';
      if (!livres.includes(pref) && livres.length) { this.config.letter = livres.includes('T') ? 'T' : livres[livres.length - 1]; this.saveConfig(this.config); }
    }
    const volumeLabel = String(this.config.volumeLabel || 'TeleDisco MRM').replace(/[<>:"/\\|?*\x00-\x1f]/g, '').trim().slice(0, 32) || 'TeleDisco MRM';
    this.mounter.cacheDir = this.cacheDir();
    const usaRclone = this.mounter.hasRclone() && winfspInstalled();
    // Modo nativo (net use) do Windows não suporta Bearer token; só exige token no modo rclone (servidor já escuta apenas em 127.0.0.1)
    this.server.requireAuth = usaRclone;
    const r = await this.mounter.mount({ letter: this.config.letter || 'T', port: this.server.port, token: this.token, label: volumeLabel, cacheSizeGB: this.config.cacheSizeGB, transfers: this.config.downloadParallel || 6, cacheMode: this.config.vfsCacheMode || 'writes' });
    this.status = 'montado';
    if (r.mode === 'rclone' && this.config.miniaturas !== false) this.miniaturas.iniciar();
    this.log(`Unidade ${r.letter}: montada (${r.mode === 'rclone' ? 'modo completo' : 'modo nativo'}).`);
    this._emit();
    return this.state();
  }

  async unmount() {
    this.miniaturas.parar();
    await this.mounter.unmount();
    if (this.status === 'montado') this.status = 'conectado';
    this.log('Unidade desmontada.');
    this._emit();
  }

  async limparPrevias() {
    if (this.tg && this.tg.previas) await this.tg.previas.limpar();
    this.log('Cache de carregamento limpo.');
    this._emit();
  }

  /** Liga/desliga o pré-carregamento de ícones e miniaturas. */
  setMiniaturas(ligado) {
    this.config.miniaturas = !!ligado;
    this.saveConfig(this.config);
    if (!ligado) this.miniaturas.parar();
    else if (this.mounter.mode === 'rclone') this.miniaturas.iniciar(2000);
    this._emit();
  }

  /** Liga/desliga o cache de carregamento (prévias de vídeos/fotos/pastas). */
  setPrevias(ligado) {
    this.config.previas = !!ligado;
    this.saveConfig(this.config);
    if (this.tg) this.tg.setPreviasAtivo(!!ligado);
    this._emit();
  }

  /** Liga/desliga arquivos temporários em disco durante envios (desligado = streaming direto, mais lento). */
  setUsarTemp(ligado) {
    this.config.usarTemp = !!ligado;
    this.saveConfig(this.config);
    this._emit();
  }

  /** Define como as pastas são armazenadas no Telegram: 'canais' | 'topicos' | 'unico'. */
  setModoPastas(modo) {
    const validos = ['canais', 'topicos', 'unico'];
    const m = validos.includes(modo) ? modo : 'canais';
    this.config.modoPastas = m;
    this.saveConfig(this.config);
    this._emit();
  }

  /** Aplica automaticamente a foto do TeleDisco MRM nos canais já criados pelo app (sem tocar em grupos externos). */
  async _aplicarFotosCanaisTeleDisco() {
    if (!this.tg || !this.tg.peer) return;
    if (!this.config.fotoCanalPrincipal) {
      const ok = await this.tg.definirFotoCanal(this.tg.peer);
      if (ok) { this.config.fotoCanalPrincipal = true; this.saveConfig(this.config); }
    }
    if (this.config.forum && this.config.forum.id && !this.config.forum.fotoDefinida) {
      const ok = await this.tg.definirFotoCanal(this.config.forum);
      if (ok) { this.config.forum.fotoDefinida = true; this.saveConfig(this.config); }
    }
    let mudou = false;
    for (const e of Object.values(this.pastas.mapa())) {
      if (!e || e.off || !e.ref || e.ref.topicId || e.fotoDefinida) continue;
      const ok = await this.tg.definirFotoCanal(e.ref);
      if (ok) { e.fotoDefinida = true; mudou = true; }
    }
    if (mudou) this.index.changed();
  }

  /** Transfere pastas que estavam em canais separados para tópicos dentro do Supergrupo único (sem reenviar arquivos). */
  async migrarPastasParaSupergrupo(apagarCanaisAntigos = false) {
    if (!this.tg || !this.tg.peer) throw new Error('Conecte ao Telegram primeiro.');
    const antigas = Object.values(this.pastas.mapa()).filter((e) => e && !e.off && e.ref && !e.ref.topicId);
    if (!antigas.length) return { migradas: 0, apagados: 0, total: 0 };
    const forum = await this.pastas._garantirForum();
    let migradas = 0;
    let apagados = 0;
    for (const e of antigas) {
      try {
        const oldRef = e.ref;
        const refTopico = await this.tg.criarTopico(forum, e.title || 'Pasta');
        e.ref = refTopico;
        e.lastId = 0;
        e.at = Date.now();
        this.index.changed();
        await this.pastas.realocar(e.path, refTopico);
        migradas++;
        if (apagarCanaisAntigos && oldRef && !oldRef.topicId) {
          await this.tg.apagarCanalPartilha(oldRef).then(() => { apagados++; }).catch(() => {});
        }
        this.log(`Pasta "${e.title}" transferida para tópico no Supergrupo.`);
      } catch (err) {
        this.log(`Não consegui transferir pasta "${e.title}":`, err.errorMessage || err.message);
      }
    }
    this._emit();
    return { migradas, apagados, total: antigas.length };
  }

  setCacheSize(gb) {
    this.config.cacheSizeGB = Math.max(1, Math.min(500, Number(gb) || 10));
    this.saveConfig(this.config);
    this._emit();
  }

  setTempMaxGB(gb) {
    this.config.tempMaxGB = Math.max(1, Math.min(500, Number(gb) || 5));
    this.saveConfig(this.config);
    this._emit();
  }

  setRamUploadKB(kb) {
    this.config.ramUploadKB = Math.max(512, Math.min(2097152, Number(kb) || 131072));
    this.saveConfig(this.config);
    this._emit();
  }

  setDownloadParallel(n) {
    const val = Math.max(2, Math.min(16, parseInt(n, 10) || 8));
    this.config.downloadParallel = val;
    if (this.tg) this.tg.downloadParallel = val;
    this.saveConfig(this.config);
    this._emit();
  }

  setVfsCacheMode(modo) {
    this.config.vfsCacheMode = modo === 'full' ? 'full' : 'writes';
    this.saveConfig(this.config);
    this._emit();
  }

  setPastasCustom({ cacheDirCustom, tempDirCustom }) {
    if (cacheDirCustom !== undefined) {
      const c = String(cacheDirCustom || '').trim();
      this.config.cacheDirCustom = c;
      this.mounter.cacheDir = this.cacheDir();
    }
    if (tempDirCustom !== undefined) {
      const t = String(tempDirCustom || '').trim();
      this.config.tempDirCustom = t;
    }
    this._cacheTempInfo = null;
    this.saveConfig(this.config);
    this._emit();
  }

  setCripto({ modo, alg, pastas, senha }) {
    const validos = ['desligada', 'pastas', 'tudo'];
    const algsValidos = ['aes-128-ctr', 'chacha20', 'aes-256-ctr', 'cascade-aes256-chacha20', 'pqc-mlkem1024-aes256', 'pqc-mlkem1024-cascade'];
    if (modo !== undefined) this.config.cryptoModo = validos.includes(modo) ? modo : 'desligada';
    if (alg !== undefined) this.config.cryptoAlg = algsValidos.includes(alg) ? alg : 'aes-256-ctr';
    if (pastas !== undefined) this.config.cryptoPastas = String(pastas || '/Cofre').trim() || '/Cofre';
    if (senha !== undefined && String(senha).length > 0) this.config.cryptoSenha = String(senha);
    this.saveConfig(this.config);
    this._emit();
  }

  /** Navegação visual estilo Explorador de Pastas do Windows para a aba Criptografia. */
  explorarPastaCripto({ pasta = '/', busca = '', estado = 'todos' } = {}) {
    const dirAtual = norm(pasta || '/');
    const q = String(busca || '').trim().toLowerCase();
    let totalDiscoArqs = 0, totalDiscoEnc = 0;
    for (const n of this.index.nodes.values()) {
      if (n.type === 'file') {
        totalDiscoArqs++;
        if (n.enc) totalDiscoEnc++;
      }
    }

    const statsSubarvore = (dirKey) => {
      let arqs = 0, encs = 0, bytes = 0;
      const walk = (k) => {
        for (const ck of this.index.children.get(k) || []) {
          const nd = this.index.nodes.get(ck);
          if (!nd) continue;
          if (nd.type === 'dir') walk(ck);
          else {
            arqs++;
            bytes += nd.size || 0;
            if (nd.enc) encs++;
          }
        }
      };
      walk(dirKey);
      return { arqs, encs, bytes };
    };

    const pastas = [];
    const arquivos = [];
    const dirKey = keyOf(dirAtual);

    if (!q) {
      for (const child of this.index.list(dirAtual)) {
        if (child.type === 'dir') {
          const st = statsSubarvore(keyOf(child.path));
          if (estado === 'enc' && st.encs === 0) continue;
          if (estado === 'normal' && st.arqs > 0 && st.encs === st.arqs) continue;
          pastas.push({
            path: child.path,
            name: baseOf(child.path),
            totalArqs: st.arqs,
            totalEnc: st.encs,
            bytes: st.bytes,
          });
        } else {
          const isEnc = !!child.enc;
          if (estado === 'enc' && !isEnc) continue;
          if (estado === 'normal' && isEnc) continue;
          arquivos.push({
            path: child.path,
            name: baseOf(child.path),
            size: child.size || 0,
            enc: isEnc ? (child.enc.alg || 'aes-256-ctr') : null,
          });
        }
      }
    } else {
      const prefix = dirKey === '/' ? '/' : dirKey + '/';
      for (const [k, nd] of this.index.nodes.entries()) {
        if (k === '/' || k === dirKey) continue;
        if (dirKey !== '/' && !k.startsWith(prefix)) continue;
        const nm = baseOf(nd.path);
        if (!nm.toLowerCase().includes(q)) continue;
        if (nd.type === 'dir') {
          if (pastas.length >= 60) continue;
          const st = statsSubarvore(k);
          if (estado === 'enc' && st.encs === 0) continue;
          if (estado === 'normal' && st.arqs > 0 && st.encs === st.arqs) continue;
          pastas.push({
            path: nd.path,
            name: nm,
            totalArqs: st.arqs,
            totalEnc: st.encs,
            bytes: st.bytes,
          });
        } else {
          if (arquivos.length >= 250) continue;
          const isEnc = !!nd.enc;
          if (estado === 'enc' && !isEnc) continue;
          if (estado === 'normal' && isEnc) continue;
          arquivos.push({
            path: nd.path,
            name: nm,
            size: nd.size || 0,
            enc: isEnc ? (nd.enc.alg || 'aes-256-ctr') : null,
          });
        }
      }
    }

    pastas.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
    arquivos.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
    const stAtual = statsSubarvore(dirKey);
    return {
      pastaAtual: dirAtual,
      pastaArqs: stAtual.arqs,
      pastaEnc: stAtual.encs,
      totalDiscoArqs,
      totalDiscoEnc,
      pastas,
      arquivos,
    };
  }

  /** Lista arquivos do índice para a aba Criptografia (compatibilidade). */
  listarArquivosCripto(o) { return this.explorarPastaCripto(o); }

  cancelarCriptoJob() {
    if (!this._criptoJob) return false;
    this._criptoCancelado = true;
    this.log('Operação de criptografia interrompida pelo usuário.');
    this._emit();
    return true;
  }

  async _converterUmNo(node, criptografar, metaProgresso) {
    const senha = this.config.cryptoSenha || '';
    if (!senha) throw new Error('Defina primeiro uma senha de criptografia em Configurações → Segurança e Conta.');
    if (!node.size || !node.parts || !node.parts.length) return false;

    let decipher = null;
    if (node.enc) {
      const kOld = validarChave(senha, node.enc);
      decipher = criarTransformCripto(kOld, node.enc, 0);
    }
    const encCtx = criptografar ? novoMetaCripto(senha, this.config.cryptoAlg || 'aes-256-ctr') : null;
    const cipher = encCtx ? criarTransformCripto(encCtx.key, encCtx.meta, 0) : null;

    const total = node.size;
    const name = path.posix.basename(node.path);
    const id = crypto.randomBytes(6).toString('hex');
    this._criptoJob = {
      ...metaProgresso,
      path: node.path,
      name,
      acao: criptografar ? 'Criptografando' : 'Descriptografando',
      done: 0,
      total,
    };
    this._emit();

    const tg = this.tg;
    const self = this;
    async function* lerOrigem() {
      for (const part of node.parts) {
        for await (const raw of tg.readRange(part, 0, part.size - 1)) {
          if (self._criptoCancelado) throw new Error('Operação cancelada pelo usuário.');
          yield decipher ? decipher.update(raw) : raw;
        }
      }
    }
    const it = lerOrigem()[Symbol.asyncIterator]();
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
        if (this._criptoCancelado) throw new Error('Operação cancelada pelo usuário.');
        const { value, done } = await it.next();
        if (done) throw new Error('Leitura interrompida antes do fim do arquivo.');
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

    const parts = [];
    let ref = null;
    const ramKB = Math.max(512, Math.min(2097152, Number(this.config.ramUploadKB) || 131072));
    try {
      ref = await this.pastas.canalPara(node.path);
      const numParts = Math.ceil(total / PART_SIZE);
      let sent = 0;
      for (let i = 0; i < numParts; i++) {
        const partLen = Math.min(PART_SIZE, total - sent);
        const partName = encCtx
          ? `${id}.p${String(i + 1).padStart(3, '0')}.enc`
          : (numParts > 1 ? `${name}.parte${String(i + 1).padStart(3, '0')}` : name);
        const caption = encCtx
          ? `🔒 TeleDisco (criptografado)${numParts > 1 ? ` (${i + 1}/${numParts})` : ''}`
          : `📁 ${node.path}${numParts > 1 ? ` (parte ${i + 1}/${numParts})` : ''}`;
        let uploadLen = partLen;
        let readerFn = readExact;
        if (encCtx) {
          const trailer = gerarTrailerCripto(encCtx.meta, encCtx.key, { origName: name, partIdx: i, totalParts: numParts, partOffset: sent });
          uploadLen = partLen + trailer.length;
          let bodyLeft = partLen, trOff = 0;
          readerFn = async (n) => {
            if (bodyLeft >= n) { bodyLeft -= n; return readExact(n); }
            const pBufs = [];
            if (bodyLeft > 0) { const b = await readExact(bodyLeft); pBufs.push(b); n -= bodyLeft; bodyLeft = 0; }
            if (n > 0) { pBufs.push(trailer.subarray(trOff, trOff + n)); trOff += n; }
            return pBufs.length === 1 ? pBufs[0] : Buffer.concat(pBufs);
          };
        }
        const r = await this.tg.uploadStreamPart(readerFn, uploadLen, partName, caption, (frac) => {
          if (this._criptoJob) {
            this._criptoJob.done = sent + Math.round(frac * partLen);
            this._emit();
          }
        }, ref, ramKB);
        sent += partLen;
        parts.push(ref ? { msgId: r.msgId, size: partLen, chat: ref, dono: true } : { msgId: r.msgId, size: partLen });
      }
      const old = this.index.putFile(node.path, { size: total, parts, mtime: node.mtime, enc: encCtx ? encCtx.meta : undefined });
      await this.apagarOrfas(old);
      this.log(`${criptografar ? 'Arquivo criptografado' : 'Arquivo descriptografado'}: ${node.path}`);
      return true;
    } catch (e) {
      if (parts.length) this.tg.deleteMessages(parts.map((x) => x.msgId), ref).catch(() => {});
      throw e;
    }
  }

  /** Criptografa ou descriptografa um arquivo individual já existente no Telegram. */
  async converterCriptoArquivo(filePath, criptografar) {
    if (!this.tg || !this.tg.peer) throw new Error('Conecte ao Telegram primeiro.');
    if (this._criptoJob) throw new Error('Já existe uma operação de criptografia em andamento. Aguarde ou clique em Parar.');
    const node = this.index.get(filePath);
    if (!node || node.type !== 'file') throw new Error('Arquivo não encontrado na unidade.');
    if (criptografar && node.enc) throw new Error('Este arquivo já está criptografado.');
    if (!criptografar && !node.enc) throw new Error('Este arquivo já está descriptografado.');
    if (!node.size || !node.parts || !node.parts.length) throw new Error('Arquivos vazios (0 bytes) não precisam ser criptografados.');

    this._criptoCancelado = false;
    try {
      return await this._converterUmNo(node, !!criptografar, { idxAtual: 1, totalLote: 1 });
    } finally {
      this._criptoJob = null;
      this._criptoCancelado = false;
      this._emit();
    }
  }

  /** Baixa e opcionalmente descriptografa um nó (ou versão) para finalPath de forma atômica (.tdpart). */
  async _baixarNoParaArquivo(node, finalPath, { senha = '', onChunk, cancelCheck } = {}) {
    fs.mkdirSync(path.dirname(finalPath), { recursive: true });
    if (!node.size || !node.parts || !node.parts.length) {
      fs.writeFileSync(finalPath, '');
      return;
    }
    let decipher = null;
    if (node.enc) {
      const k = validarChave(senha, node.enc);
      decipher = criarTransformCripto(k, node.enc, 0);
    }
    const tmpPath = `${finalPath}.${crypto.randomBytes(4).toString('hex')}.tdpart`;
    const ws = fs.createWriteStream(tmpPath);
    try {
      for (const part of node.parts) {
        for await (const raw of this.tg.readRange(part, 0, part.size - 1)) {
          if (cancelCheck && cancelCheck()) throw new Error('Download cancelado pelo usuário.');
          const buf = decipher ? decipher.update(raw) : raw;
          if (onChunk) onChunk(buf.length);
          if (!ws.write(buf)) await new Promise((r, rej) => { ws.once('drain', r); ws.once('error', rej); });
        }
      }
      await new Promise((r, rej) => { ws.on('error', rej); ws.end(r); });
      if (fs.existsSync(finalPath)) fs.rmSync(finalPath, { force: true });
      fs.renameSync(tmpPath, finalPath);
    } catch (e) {
      ws.destroy();
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
      throw e;
    }
  }

  /**
   * Download direto de arquivo ou pasta inteira do Telegram para o PC sem passar pelo rclone e SEM deixar lixo no disco:
   * - Descriptografa automaticamente em RAM se o arquivo estiver criptografado.
   * - Grava direto no destino final usando .tdpart apenas durante a transferência, renomeando ao concluir e apagando o .tdpart em caso de erro/cancelamento.
   */
  async baixarParaPc(alvoPath, destDir) {
    if (!this.tg || !this.tg.peer) throw new Error('Conecte ao Telegram primeiro.');
    if (this._downloadJob) throw new Error('Já existe um download direto em andamento.');
    if (!destDir) throw new Error('Escolha a pasta de destino no PC.');
    const node = this.index.get(alvoPath);
    if (!node) throw new Error('Arquivo ou pasta não encontrado na unidade.');

    const lista = [];
    let totalBytes = 0;
    if (node.type === 'file') {
      lista.push({ rel: baseOf(node.path), node });
      totalBytes = node.size || 0;
    } else {
      const baseLen = node.path === '/' ? 1 : node.path.length + 1;
      const walk = (k) => {
        for (const ck of this.index.children.get(k) || []) {
          const nd = this.index.nodes.get(ck);
          if (!nd) continue;
          if (nd.type === 'dir') walk(ck);
          else {
            lista.push({ rel: nd.path.slice(baseLen), node: nd });
            totalBytes += nd.size || 0;
          }
        }
      };
      walk(keyOf(node.path));
      if (!lista.length) throw new Error('Esta pasta está vazia.');
      lista.sort((a, b) => a.rel.localeCompare(b.rel, 'pt-BR'));
    }

    const senhaLocal = this.config.cryptoSenha || '';
    if (lista.some((x) => x.node.enc)) {
      if (!senhaLocal) throw new Error('Há arquivos criptografados aqui: configure sua senha em Configurações → Segurança e Conta.');
      validarChave(senhaLocal, lista.find((x) => x.node.enc).node.enc);
    }

    const rootOut = node.type === 'dir'
      ? path.join(destDir, (node.path === '/' ? 'TeleDisco' : baseOf(node.path)).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_'))
      : destDir;
    fs.mkdirSync(rootOut, { recursive: true });

    this._downloadCancelado = false;
    const now = Date.now();
    const job = {
      id: 'dl-direto',
      type: 'baixando',
      name: node.type === 'dir' ? `${baseOf(node.path) || 'Disco'} (${lista.length} arqs)` : baseOf(node.path),
      done: 0,
      total: totalBytes,
      started: now,
      speed: 0,
      etaSec: null,
      _lastAt: now,
      _lastDone: 0,
    };
    this._downloadJob = job;
    this._emit();

    const atualizaProgresso = (bytesFeitos) => {
      job.done = bytesFeitos;
      const t = Date.now();
      const dt = (t - job._lastAt) / 1000;
      if (dt >= 0.4) {
        const inst = Math.max(0, (bytesFeitos - job._lastDone) / dt);
        job.speed = job.speed > 0 ? (job.speed * 0.6 + inst * 0.4) : inst;
        job._lastAt = t;
        job._lastDone = bytesFeitos;
        job.etaSec = (totalBytes > bytesFeitos && job.speed > 1024) ? Math.ceil((totalBytes - bytesFeitos) / job.speed) : null;
        this._emit();
      }
    };

    let doneGlobal = 0;
    let baixados = 0;
    try {
      for (const item of lista) {
        if (this._downloadCancelado) throw new Error('Download cancelado pelo usuário.');
        const relSafe = item.rel.split('/').map((s) => s.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'arquivo').join(path.sep);
        const finalPath = path.join(rootOut, relSafe);
        await this._baixarNoParaArquivo(item.node, finalPath, {
          senha: senhaLocal,
          cancelCheck: () => this._downloadCancelado,
          onChunk: (len) => { doneGlobal += len; atualizaProgresso(doneGlobal); },
        });
        baixados++;
      }
      this.log(`Download direto concluído (${baixados} arquivo(s)) em: ${rootOut}`);
      return { destino: rootOut, arquivos: baixados, bytes: doneGlobal };
    } finally {
      this._downloadJob = null;
      this._downloadCancelado = false;
      this._emit();
    }
  }

  cancelarDownloadDireto() {
    if (!this._downloadJob) return false;
    this._downloadCancelado = true;
    this.log('Download direto cancelado pelo usuário.');
    this._emit();
    return true;
  }

  /** Criptografa ou descriptografa uma pasta inteira (e todas as subpastas) em lote. */
  async converterPastaCripto(dirPath, criptografar) {
    if (!this.tg || !this.tg.peer) throw new Error('Conecte ao Telegram primeiro.');
    if (this._criptoJob) throw new Error('Já existe uma operação de criptografia em andamento. Aguarde ou clique em Parar.');
    const senha = this.config.cryptoSenha || '';
    if (!senha) throw new Error('Defina primeiro uma senha de criptografia em Configurações → Segurança e Conta.');
    const dirNode = this.index.get(dirPath);
    if (!dirNode || dirNode.type !== 'dir') throw new Error('Pasta não encontrada.');

    const fila = [];
    const walk = (k) => {
      for (const ck of this.index.children.get(k) || []) {
        const nd = this.index.nodes.get(ck);
        if (!nd) continue;
        if (nd.type === 'dir') walk(ck);
        else if (nd.size > 0 && nd.parts && nd.parts.length) {
          if (criptografar && !nd.enc) fila.push(nd);
          else if (!criptografar && nd.enc) fila.push(nd);
        }
      }
    };
    walk(keyOf(dirPath));
    if (!fila.length) {
      throw new Error(criptografar ? 'Todos os arquivos desta pasta já estão criptografados.' : 'Não há arquivos criptografados nesta pasta.');
    }

    this._criptoCancelado = false;
    let convertidos = 0;
    try {
      for (let i = 0; i < fila.length; i++) {
        if (this._criptoCancelado) break;
        const atual = this.index.get(fila[i].path);
        if (!atual || atual.type !== 'file') continue;
        if (criptografar && atual.enc) continue;
        if (!criptografar && !atual.enc) continue;
        await this._converterUmNo(atual, !!criptografar, { pastaLote: dirNode.path, idxAtual: i + 1, totalLote: fila.length });
        convertidos++;
      }
      return { convertidos, total: fila.length, cancelado: !!this._criptoCancelado };
    } finally {
      this._criptoJob = null;
      this._criptoCancelado = false;
      this._emit();
    }
  }

  /** Baixa e opcionalmente descriptografa um nó (ou versão) para finalPath de forma atômica (.tdpart). */
  async _baixarNoParaArquivo(node, finalPath, { senha = '', onChunk, cancelCheck } = {}) {
    fs.mkdirSync(path.dirname(finalPath), { recursive: true });
    if (!node.size || !node.parts || !node.parts.length) {
      fs.writeFileSync(finalPath, '');
      return;
    }
    let decipher = null;
    if (node.enc) {
      const k = validarChave(senha, node.enc);
      decipher = criarTransformCripto(k, node.enc, 0);
    }
    const tmpPath = `${finalPath}.${crypto.randomBytes(4).toString('hex')}.tdpart`;
    const ws = fs.createWriteStream(tmpPath);
    try {
      for (const part of node.parts) {
        for await (const raw of this.tg.readRange(part, 0, part.size - 1)) {
          if (cancelCheck && cancelCheck()) throw new Error('Download cancelado pelo usuário.');
          const buf = decipher ? decipher.update(raw) : raw;
          if (onChunk) onChunk(buf.length);
          if (!ws.write(buf)) await new Promise((r, rej) => { ws.once('drain', r); ws.once('error', rej); });
        }
      }
      await new Promise((r, rej) => { ws.on('error', rej); ws.end(r); });
      if (fs.existsSync(finalPath)) fs.rmSync(finalPath, { force: true });
      fs.renameSync(tmpPath, finalPath);
    } catch (e) {
      ws.destroy();
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
      throw e;
    }
  }

  /**
   * Download direto de arquivo ou pasta inteira do Telegram para o PC sem passar pelo rclone e SEM deixar lixo no disco:
   * - Descriptografa automaticamente em RAM se o arquivo estiver criptografado.
   * - Grava direto no destino final usando .tdpart apenas durante a transferência, renomeando ao concluir e apagando o .tdpart em caso de erro/cancelamento.
   */
  async baixarParaPc(alvoPath, destDir) {
    if (!this.tg || !this.tg.peer) throw new Error('Conecte ao Telegram primeiro.');
    if (this._downloadJob) throw new Error('Já existe um download direto em andamento.');
    if (!destDir) throw new Error('Escolha a pasta de destino no PC.');
    const node = this.index.get(alvoPath);
    if (!node) throw new Error('Arquivo ou pasta não encontrado na unidade.');

    const lista = [];
    let totalBytes = 0;
    if (node.type === 'file') {
      lista.push({ rel: baseOf(node.path), node });
      totalBytes = node.size || 0;
    } else {
      const baseLen = node.path === '/' ? 1 : node.path.length + 1;
      const walk = (k) => {
        for (const ck of this.index.children.get(k) || []) {
          const nd = this.index.nodes.get(ck);
          if (!nd) continue;
          if (nd.type === 'dir') walk(ck);
          else {
            lista.push({ rel: nd.path.slice(baseLen), node: nd });
            totalBytes += nd.size || 0;
          }
        }
      };
      walk(keyOf(node.path));
      if (!lista.length) throw new Error('Esta pasta está vazia.');
      lista.sort((a, b) => a.rel.localeCompare(b.rel, 'pt-BR'));
    }

    const senhaLocal = this.config.cryptoSenha || '';
    if (lista.some((x) => x.node.enc)) {
      if (!senhaLocal) throw new Error('Há arquivos criptografados aqui: configure sua senha em Configurações → Segurança e Conta.');
      validarChave(senhaLocal, lista.find((x) => x.node.enc).node.enc);
    }

    const rootOut = node.type === 'dir'
      ? path.join(destDir, (node.path === '/' ? 'TeleDisco' : baseOf(node.path)).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_'))
      : destDir;
    fs.mkdirSync(rootOut, { recursive: true });

    this._downloadCancelado = false;
    const now = Date.now();
    const job = {
      id: 'dl-direto',
      type: 'baixando',
      name: node.type === 'dir' ? `${baseOf(node.path) || 'Disco'} (${lista.length} arqs)` : baseOf(node.path),
      done: 0,
      total: totalBytes,
      started: now,
      speed: 0,
      etaSec: null,
      _lastAt: now,
      _lastDone: 0,
    };
    this._downloadJob = job;
    this._emit();

    const atualizaProgresso = (bytesFeitos) => {
      job.done = bytesFeitos;
      const t = Date.now();
      const dt = (t - job._lastAt) / 1000;
      if (dt >= 0.4) {
        const inst = Math.max(0, (bytesFeitos - job._lastDone) / dt);
        job.speed = job.speed > 0 ? (job.speed * 0.6 + inst * 0.4) : inst;
        job._lastAt = t;
        job._lastDone = bytesFeitos;
        job.etaSec = (totalBytes > bytesFeitos && job.speed > 1024) ? Math.ceil((totalBytes - bytesFeitos) / job.speed) : null;
        this._emit();
      }
    };

    let doneGlobal = 0;
    let baixados = 0;
    try {
      for (const item of lista) {
        if (this._downloadCancelado) throw new Error('Download cancelado pelo usuário.');
        const relSafe = item.rel.split('/').map((s) => s.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'arquivo').join(path.sep);
        const finalPath = path.join(rootOut, relSafe);
        await this._baixarNoParaArquivo(item.node, finalPath, {
          senha: senhaLocal,
          cancelCheck: () => this._downloadCancelado,
          onChunk: (len) => { doneGlobal += len; atualizaProgresso(doneGlobal); },
        });
        baixados++;
      }
      this.log(`Download direto concluído (${baixados} arquivo(s)) em: ${rootOut}`);
      return { destino: rootOut, arquivos: baixados, bytes: doneGlobal };
    } finally {
      this._downloadJob = null;
      this._downloadCancelado = false;
      this._emit();
    }
  }

  cancelarDownloadDireto() {
    if (!this._downloadJob) return false;
    this._downloadCancelado = true;
    this.log('Download direto cancelado pelo usuário.');
    this._emit();
    return true;
  }

  _scheduleBackup() {
    clearTimeout(this._backupTimer);
    this._backupTimer = setTimeout(() => this.backupNow().catch((e) => this.log('Falha no backup do índice:', e.message)), 30000);
  }

  backupNow() {
    if (!this.tg || !this.tg.peer || this._backingUp) return Promise.resolve();
    this._backingUp = true;
    return this._serial(async () => {
      // antes de salvar, junta o que outro computador tenha mudado (para não apagar o trabalho dele)
      try {
        const remoto = await this.tg.findLatestIndex(this.config.lastBackupMsgId);
        if (remoto && !remoto.igual) this._aplicarRemoto(remoto);
      } catch (e) { this.log('Não consegui conferir o índice do canal:', e.message); }
      const old = this.config.lastBackupMsgId;
      const json = this.index.toJSON();
      const id = await this.tg.backupIndex(json, path.join(this.dataDir, 'temp'));
      clearTimeout(this._backupTimer); this._backupTimer = null;
      this.config.lastBackupMsgId = id;
      this.saveConfig(this.config);
      this._gravarBase(json);
      if (old && old !== id) await this.tg.deleteMessages([old]).catch(() => {});
      this.log('Índice salvo no Telegram (rev', this.index.rev + ').');
    }).finally(() => { this._backingUp = false; });
  }

  async logout() {
    await this.shutdown();
    if (this.tg) { await this.tg.connect().catch(() => {}); await this.tg.logout(); await this.tg.disconnect(); }
    this.config.session = ''; this.config.channel = null; this.config.lastBackupMsgId = null;
    this.saveConfig(this.config);
    try { fs.rmSync(path.join(this.dataDir, 'indice.json'), { force: true }); } catch {}
    try { fs.rmSync(this._arqBase(), { force: true }); } catch {}
    this.index._reset();
    this.user = null; this.status = 'desconectado';
    this._emit();
  }

  async shutdown() {
    this._pararTimers();
    this.miniaturas.parar();
    await this.mounter.unmount().catch(() => {});
    if (this.index.rev && this._backupTimer) { clearTimeout(this._backupTimer); this._backupTimer = null; await this.backupNow().catch(() => {}); }
    try { this.index.saveNow(); } catch {}
    if (this.partilha) await this.partilha.shutdown().catch(() => {});
    if (this.pastaSync) this.pastaSync.shutdown();
    if (this.bridge) await this.bridge.stop().catch(() => {});
    if (this.versoes) this.versoes.saveNow();
    if (this.server) { await this.server.close(); this.server = null; }
    if (this.status === 'montado') this.status = 'conectado';
  }
}

module.exports = { Engine, normalizaTelefone };
