'use strict';
// Conexão com o Telegram (MTProto via GramJS, a mesma base do TeleDrive).
// Login com a conta do usuário, canal privado como "disco", envio/leitura por partes.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bigInt = require('big-integer');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { CustomFile } = require('telegram/client/uploads');
const { computeCheck } = require('telegram/Password');
const { Previas } = require('./previas');

const CHANNEL_TITLE = 'TeleDisco MRM';
const CHANNEL_MARK = '#teledisco-v1';
const FORUM_TITLE = 'TeleDisco MRM Pastas';
const FORUM_MARK = '#teledisco-forum';
const INDEX_FILE_NAME = 'teledisco-indice.json';
const CHUNK = 1024 * 1024; // 1 MiB por requisição (máximo do upload.GetFile)
const PARALLEL = 8;

/** Onde ficam os recursos (ícones) de um .exe/.dll: lê o cabeçalho PE do 1º trecho. */
function regiaoIconesPE(buf) {
  try {
    if (!buf || buf.length < 64 || buf.readUInt16LE(0) !== 0x5a4d) return null;
    const pe = buf.readUInt32LE(0x3c);
    if (pe + 24 > buf.length || buf.readUInt32LE(pe) !== 0x4550) return null;
    const nSec = buf.readUInt16LE(pe + 6), optTam = buf.readUInt16LE(pe + 20), opt = pe + 24;
    const magic = buf.readUInt16LE(opt);
    const dirs = opt + (magic === 0x20b ? 112 : 96);
    if (dirs + 24 > buf.length) return null;
    const rva = buf.readUInt32LE(dirs + 16), tam = buf.readUInt32LE(dirs + 20);
    if (!rva || !tam) return null;
    for (let i = 0, s = opt + optTam; i < nSec && s + 40 <= buf.length; i++, s += 40) {
      const va = buf.readUInt32LE(s + 12), vtam = Math.max(buf.readUInt32LE(s + 8), buf.readUInt32LE(s + 16));
      if (rva >= va && rva < va + vtam) return { inicio: rva - va + buf.readUInt32LE(s + 20), tam };
    }
  } catch {}
  return null;
}

class TelegramStorage {
  constructor({ apiId, apiHash, session, log, cacheDir, previasAtivo = true, downloadParallel = 8 }) {
    this.apiId = Number(apiId);
    this.apiHash = String(apiHash);
    this.log = log || (() => {});
    this.downloadParallel = Math.max(1, Math.min(16, Number(downloadParallel) || 8));
    this.client = new TelegramClient(new StringSession(session || ''), this.apiId, this.apiHash, {
      connectionRetries: 10,
      autoReconnect: true,
      deviceModel: 'TeleDisco MRM',
      appVersion: '0.9.2',
      systemVersion: 'Windows',
    });
    this.client.setLogLevel('error');
    this.peer = null; // InputPeerChannel
    this._msgCache = new Map(); // msgId -> {msg, at}
    this._login = null;
    this.previas = cacheDir ? new Previas(cacheDir) : null;
    this.previasAtivo = previasAtivo !== false;
    this._filaPrev = [];
    this._naFila = new Set();
    this._trabalhando = 0;
    this._regioes = new Map(); // chave -> Set(offsets) de ícones de .exe
  }

  setPreviasAtivo(ligado) {
    this.previasAtivo = !!ligado;
    if (!this.previasAtivo) {
      this._filaPrev = [];
      this._naFila.clear();
    }
  }

  sessionString() { return this.client.session.save(); }

  async connect() { await this.client.connect(); }

  /** true = logado; false = sessão encerrada pelo Telegram; lança erro se for problema de rede. */
  async sessaoValida() {
    try { await this.client.invoke(new Api.updates.GetState()); return true; }
    catch (e) {
      if (/AUTH_KEY_UNREGISTERED|AUTH_KEY_INVALID|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|AUTH_KEY_DUPLICATED/.test(e.errorMessage || '')) return false;
      throw e;
    }
  }

  async isAuthorized() {
    try { return await this.client.checkAuthorization(); } catch { return false; }
  }

  async me() {
    const u = await this.client.getMe();
    return { id: String(u.id), name: [u.firstName, u.lastName].filter(Boolean).join(' '), username: u.username || '', phone: u.phone || '' };
  }

  // ---------- Login em etapas (a interface pede telefone, código, senha 2FA) ----------
  async sendCode(phone) {
    const r = await this.client.sendCode({ apiId: this.apiId, apiHash: this.apiHash }, phone);
    this._login = { phone, hash: r.phoneCodeHash };
    return { viaApp: r.isCodeViaApp };
  }

  async signIn(code) {
    if (!this._login) throw new Error('Peça o código primeiro');
    try {
      const r = await this.client.invoke(new Api.auth.SignIn({
        phoneNumber: this._login.phone, phoneCodeHash: this._login.hash, phoneCode: String(code).trim(),
      }));
      if (r instanceof Api.auth.AuthorizationSignUpRequired) throw new Error('Esse número não tem conta no Telegram. Crie a conta no app do Telegram primeiro.');
      return { needPassword: false };
    } catch (e) {
      if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true };
      throw e;
    }
  }

  /**
   * Login por QR Code (igual ao Telegram Desktop/TeleDrive). Chama onQr(url, expiraEm) a cada token novo.
   * Resolve {needPassword} quando o usuário escaneia; rejeita se cancelado.
   */
  async qrLogin(onQr, cancel) {
    const creds = { apiId: this.apiId, apiHash: this.apiHash };
    let scanned = false;
    let wake = null;
    const handler = (u) => { if (u instanceof Api.UpdateLoginToken) { scanned = true; if (wake) wake(); } };
    this.client.addEventHandler(handler);
    const exportar = () => this.client.invoke(new Api.auth.ExportLoginToken({ apiId: creds.apiId, apiHash: creds.apiHash, exceptIds: [] }));
    const tratar = async (r) => {
      if (r instanceof Api.auth.LoginTokenMigrateTo) {
        await this.client._switchDC(r.dcId);
        r = await this.client.invoke(new Api.auth.ImportLoginToken({ token: r.token }));
      }
      if (r instanceof Api.auth.LoginTokenSuccess) return { done: true };
      return { done: false, token: r };
    };
    try {
      while (!cancel.cancelled) {
        let r;
        try { r = await exportar(); }
        catch (e) { if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true }; throw e; }
        const t = await tratar(r);
        if (t.done) return { needPassword: false };
        const tok = t.token;
        const url = 'tg://login?token=' + Buffer.from(tok.token).toString('base64url');
        onQr(url, tok.expires * 1000);
        // espera escanear, expirar (renova) ou cancelar
        const ms = Math.max(5000, Math.min(tok.expires * 1000 - Date.now() - 2000, 30000));
        await new Promise((res) => { wake = res; cancel.wake = res; setTimeout(res, ms); });
        wake = null;
        if (scanned) {
          scanned = false;
          try {
            const t2 = await tratar(await exportar());
            if (t2.done) return { needPassword: false };
          } catch (e) { if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') return { needPassword: true }; throw e; }
        }
      }
      throw Object.assign(new Error('Login por QR cancelado'), { cancelled: true });
    } finally {
      this.client.removeEventHandler(handler);
    }
  }

  async checkPassword(password) {
    const pwd = await this.client.invoke(new Api.account.GetPassword());
    const srp = await computeCheck(pwd, password);
    await this.client.invoke(new Api.auth.CheckPassword({ password: srp }));
    return true;
  }

  async logout() {
    try { await this.client.invoke(new Api.auth.LogOut()); } catch {}
  }

  // ---------- Canal privado ----------
  /** Usa o canal salvo, procura um existente (marcado) ou cria um novo. Renomeia automaticamente se ainda tiver o nome antigo. */
  async ensureChannel(saved) {
    if (saved && saved.id && saved.hash) {
      this.peer = new Api.InputPeerChannel({ channelId: bigInt(saved.id), accessHash: bigInt(saved.hash) });
      try {
        const r = await this.client.invoke(new Api.channels.GetChannels({ id: [new Api.InputChannel({ channelId: bigInt(saved.id), accessHash: bigInt(saved.hash) })] }));
        const c = r.chats && r.chats[0];
        let title = (c && c.title) || saved.title || CHANNEL_TITLE;
        if (/xerife/i.test(title)) {
          title = CHANNEL_TITLE;
          await this.renomearCanal(saved, CHANNEL_TITLE).catch(() => {});
        }
        return { ...saved, title, created: false };
      } catch (e) { this.log('Canal salvo inválido, procurando...', e.message); this.peer = null; }
    }
    // procura nos diálogos um canal criado pelo app
    for await (const d of this.client.iterDialogs({ limit: 500 })) {
      const ent = d.entity;
      if (ent instanceof Api.Channel && ent.creator && (ent.title === CHANNEL_TITLE || ent.title.includes('TeleDisco'))) {
        try {
          const full = await this.client.invoke(new Api.channels.GetFullChannel({ channel: ent }));
          if ((full.fullChat.about || '').includes(CHANNEL_MARK)) {
            this.peer = new Api.InputPeerChannel({ channelId: ent.id, accessHash: ent.accessHash });
            let title = ent.title;
            if (/xerife/i.test(title)) {
              title = CHANNEL_TITLE;
              await this.renomearCanal({ id: ent.id.toString(), hash: ent.accessHash.toString() }, CHANNEL_TITLE).catch(() => {});
            }
            return { id: ent.id.toString(), hash: ent.accessHash.toString(), title, created: false };
          }
        } catch {}
      }
    }
    const res = await this.client.invoke(new Api.channels.CreateChannel({
      title: CHANNEL_TITLE,
      about: `Armazenamento da unidade TeleDisco MRM. Não apague as mensagens daqui. ${CHANNEL_MARK}`,
      broadcast: true,
    }));
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    this.peer = new Api.InputPeerChannel({ channelId: ch.id, accessHash: ch.accessHash });
    this.definirFotoCanal(this.peer).catch(() => {});
    return { id: ch.id.toString(), hash: ch.accessHash.toString(), title: ch.title, created: true };
  }

  /** Define a logo do TeleDisco MRM como foto do canal/supergrupo (nunca usado em grupos externos sincronizados). */
  async definirFotoCanal(refOuPeer) {
    try {
      const iconPath = path.join(__dirname, '..', 'assets', 'icon.png');
      if (!fs.existsSync(iconPath)) {
        if (this.log) this.log('Ícone não encontrado para foto do canal:', iconPath);
        return false;
      }
      const buf = fs.readFileSync(iconPath);
      const inputCh = refOuPeer instanceof Api.InputPeerChannel
        ? new Api.InputChannel({ channelId: refOuPeer.channelId, accessHash: refOuPeer.accessHash })
        : new Api.InputChannel({ channelId: bigInt(refOuPeer.id), accessHash: bigInt(refOuPeer.hash || 0) });
      const aplicar = async () => {
        const file = await this.client.uploadFile({
          file: new CustomFile('teledisco-mrm.png', buf.length, '', buf),
          workers: 1,
        });
        await this.client.invoke(new Api.channels.EditPhoto({
          channel: inputCh,
          photo: new Api.InputChatUploadedPhoto({ file }),
        }));
      };
      try {
        await aplicar();
      } catch (e1) {
        const waitSec = Number(e1?.seconds) || 0;
        if (waitSec > 0 && waitSec <= 15) {
          await new Promise((r) => setTimeout(r, (waitSec + 1) * 1000));
          await aplicar();
        } else {
          await new Promise((r) => setTimeout(r, 1000));
          await aplicar();
        }
      }
      return true;
    } catch (e) {
      if (this.log) this.log('Não consegui definir foto do canal:', e?.errorMessage || e?.message || String(e));
      return false;
    }
  }

  // ---------- Envio ----------
  /** Envia um arquivo local como documento. Retorna {msgId, size}. */
  async uploadFile(localPath, displayName, caption, onProgress, ref) {
    const size = fs.statSync(localPath).size;
    const file = new CustomFile(displayName || path.basename(localPath), size, localPath);
    const opts = {
      file,
      caption: (caption || '').slice(0, 1000),
      forceDocument: true,
      workers: 8,
      progressCallback: onProgress ? (p) => onProgress(Number(p)) : undefined,
    };
    if (ref && ref.topicId) opts.replyTo = ref.topicId;
    const msg = await this.client.sendFile(ref ? this._peerDe(ref) : this.peer, opts);
    this._msgCache.set((ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + msg.id, { msg, at: Date.now() });
    return { msgId: msg.id, size };
  }

  /** Envia uma parte direto de um stream usando buffer configurável em RAM e múltiplas conexões paralelas. */
  async uploadStreamPart(readChunk, size, displayName, caption, onProgress, ref, ramUploadKB) {
    const PART_CHUNK = 512 * 1024;
    const isLarge = size > 10 * 1024 * 1024;
    const partCount = Math.ceil(size / PART_CHUNK);
    const kb = Math.max(512, Math.min(2097152, Number(ramUploadKB) || 131072));
    const maxSlots = Math.max(1, Math.floor((kb * 1024) / PART_CHUNK));
    const numWorkers = Math.min(
      partCount,
      kb <= 512 ? 1 : kb <= 32768 ? 4 : kb <= 131072 ? 8 : kb <= 524288 ? 10 : 12
    );
    const fileId = bigInt(crypto.randomBytes(8).readBigInt64LE().toString());
    await this.client.getSender(this.client.session.dcId);
    if (onProgress) onProgress(0);

    const queue = [];
    let inFlight = 0;
    let producerDone = false;
    let fatalErr = null;
    let doneParts = 0;
    let wakeProducer = null;
    let wakeWorkers = [];

    const notifyProducer = () => { if (wakeProducer) { const w = wakeProducer; wakeProducer = null; w(); } };
    const notifyWorkers = () => {
      while (wakeWorkers.length && (queue.length || producerDone || fatalErr)) {
        const w = wakeWorkers.shift();
        w();
      }
    };

    const producer = (async () => {
      try {
        for (let i = 0; i < partCount; i++) {
          while (!fatalErr && (queue.length + inFlight) >= maxSlots) {
            await new Promise((r) => { wakeProducer = r; });
          }
          if (fatalErr) break;
          const expected = Math.min(PART_CHUNK, size - i * PART_CHUNK);
          const bytes = await readChunk(expected);
          queue.push({ index: i, bytes });
          notifyWorkers();
        }
      } catch (e) {
        if (!fatalErr) fatalErr = e;
      } finally {
        producerDone = true;
        notifyWorkers();
      }
    })();

    const workerFn = async () => {
      while (!fatalErr) {
        if (!queue.length) {
          if (producerDone) break;
          await new Promise((r) => { wakeWorkers.push(r); });
          continue;
        }
        const item = queue.shift();
        inFlight++;
        notifyProducer();
        try {
          for (let attempt = 0; attempt < 8; attempt++) {
            if (fatalErr) break;
            try {
              const sender = await this.client.getSender(this.client.session.dcId);
              await sender.send(isLarge
                ? new Api.upload.SaveBigFilePart({ fileId, filePart: item.index, fileTotalParts: partCount, bytes: item.bytes })
                : new Api.upload.SaveFilePart({ fileId, filePart: item.index, bytes: item.bytes }));
              break;
            } catch (err) {
              if (err && err.seconds) { await new Promise((r) => setTimeout(r, err.seconds * 1000)); continue; }
              if (attempt < 7) { await new Promise((r) => setTimeout(r, 1000 * (attempt + 1))); continue; }
              throw err;
            }
          }
          item.bytes = null; // libera buffer para o GC imediatamente
          doneParts++;
          if (onProgress) onProgress(doneParts / partCount);
        } catch (e) {
          if (!fatalErr) fatalErr = e;
          notifyProducer();
          notifyWorkers();
          break;
        } finally {
          inFlight--;
          notifyProducer();
        }
      }
    };

    const workers = [];
    for (let w = 0; w < numWorkers; w++) workers.push(workerFn());
    await Promise.all([producer, ...workers]);
    if (fatalErr) throw fatalErr;

    const inputFile = isLarge
      ? new Api.InputFileBig({ id: fileId, parts: partCount, name: displayName })
      : new Api.InputFile({ id: fileId, parts: partCount, name: displayName, md5Checksum: '' });
    const opts = {
      file: inputFile,
      caption: (caption || '').slice(0, 1000),
      forceDocument: true,
    };
    if (ref && ref.topicId) opts.replyTo = ref.topicId;
    const msg = await this.client.sendFile(ref ? this._peerDe(ref) : this.peer, opts);
    this._msgCache.set((ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + msg.id, { msg, at: Date.now() });
    return { msgId: msg.id, size };
  }

  async deleteMessages(ids, ref) {
    const list = [...new Set(ids)].filter((x) => Number.isInteger(x));
    if (ref && ref.type !== 'channel') return; // só apaga nos canais do TeleDisco
    const canal = ref ? new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) }) : this.peer;
    const pre = ref ? `channel${ref.id}` : 'tdc';
    for (let i = 0; i < list.length; i += 100) {
      const slice = list.slice(i, i + 100);
      await this.client.invoke(new Api.channels.DeleteMessages({ channel: canal, id: slice }));
      slice.forEach((id) => this._msgCache.delete(pre + ':' + id));
    }
  }

  // ---------- Pastas = canais privados ----------
  async criarCanal(titulo) {
    const res = await this.client.invoke(new Api.channels.CreateChannel({
      title: String(titulo).slice(0, 128),
      about: 'Pasta da unidade TeleDisco MRM. O que você enviar aqui aparece na pasta do computador. #teledisco-pasta',
      broadcast: true,
    }));
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    const ref = { type: 'channel', id: ch.id.toString(), hash: ch.accessHash.toString() };
    await this.definirFotoCanal(ref).catch(() => {});
    return ref;
  }

  async renomearCanal(ref, titulo) {
    await this.client.invoke(new Api.channels.EditTitle({ channel: new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) }), title: String(titulo).slice(0, 128) }));
  }

  // ---------- Supergrupo Fórum (1 grupo único com Tópicos = pastas) ----------
  async ensureForum(saved) {
    if (saved && saved.id && saved.hash) {
      try {
        const ch = new Api.InputChannel({ channelId: bigInt(saved.id), accessHash: bigInt(saved.hash) });
        const r = await this.client.invoke(new Api.channels.GetChannels({ id: [ch] }));
        const c = r.chats && r.chats[0];
        if (c && !(c instanceof Api.ChannelForbidden) && !c.left) {
          if (!c.forum) await this.client.invoke(new Api.channels.ToggleForum({ channel: ch, enabled: true })).catch(() => {});
          return { type: 'channel', id: String(saved.id), hash: String(saved.hash), title: c.title || FORUM_TITLE };
        }
      } catch {}
    }
    for await (const d of this.client.iterDialogs({ limit: 500 })) {
      const ent = d.entity;
      if (ent instanceof Api.Channel && ent.creator && ent.megagroup && !ent.left && (ent.title === FORUM_TITLE || ent.title.includes('TeleDisco'))) {
        try {
          const full = await this.client.invoke(new Api.channels.GetFullChannel({ channel: ent }));
          if ((full.fullChat.about || '').includes(FORUM_MARK)) {
            const ch = new Api.InputChannel({ channelId: ent.id, accessHash: ent.accessHash });
            if (!ent.forum) await this.client.invoke(new Api.channels.ToggleForum({ channel: ch, enabled: true })).catch(() => {});
            return { type: 'channel', id: ent.id.toString(), hash: ent.accessHash.toString(), title: ent.title };
          }
        } catch {}
      }
    }
    const res = await this.client.invoke(new Api.channels.CreateChannel({
      title: FORUM_TITLE,
      about: `Pastas da unidade TeleDisco MRM organizadas em tópicos. Não apague as mensagens daqui. ${FORUM_MARK}`,
      megagroup: true,
    }));
    const chEnt = res.chats.find((c) => c instanceof Api.Channel);
    const inputCh = new Api.InputChannel({ channelId: chEnt.id, accessHash: chEnt.accessHash });
    await this.client.invoke(new Api.channels.ToggleForum({ channel: inputCh, enabled: true }));
    const forumRef = { type: 'channel', id: chEnt.id.toString(), hash: chEnt.accessHash.toString(), title: chEnt.title };
    this.definirFotoCanal(forumRef).catch(() => {});
    return forumRef;
  }

  async criarTopico(forumRef, titulo) {
    const inputCh = new Api.InputChannel({ channelId: bigInt(forumRef.id), accessHash: bigInt(forumRef.hash || 0) });
    const res = await this.client.invoke(new Api.channels.CreateForumTopic({
      channel: inputCh,
      title: String(titulo).slice(0, 128),
    }));
    let topicId = null;
    for (const u of res.updates || []) {
      if (u.message && u.message.id) { topicId = u.message.id; break; }
      if (typeof u.id === 'number') { topicId = u.id; break; }
    }
    if (!topicId) throw new Error('Não consegui obter o ID do tópico criado.');
    return { type: 'channel', id: String(forumRef.id), hash: String(forumRef.hash), topicId };
  }

  async renomearTopico(ref, titulo) {
    const inputCh = new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    await this.client.invoke(new Api.channels.EditForumTopic({
      channel: inputCh,
      topicId: Number(ref.topicId),
      title: String(titulo).slice(0, 128),
    }));
  }

  async listarTopicos(forumRef) {
    const inputCh = new Api.InputChannel({ channelId: bigInt(forumRef.id), accessHash: bigInt(forumRef.hash || 0) });
    const lista = [];
    let offsetDate = 0, offsetId = 0, offsetTopic = 0;
    for (let page = 0; page < 10; page++) {
      const r = await this.client.invoke(new Api.channels.GetForumTopics({
        channel: inputCh,
        offsetDate, offsetId, offsetTopic, limit: 100,
      }));
      const topics = r.topics || [];
      if (!topics.length) break;
      for (const t of topics) {
        if (!t || !t.id || t.id === 1 || t.className === 'ForumTopicDeleted') continue; // 1 = Geral
        lista.push({ topicId: t.id, title: t.title || 'Tópico' });
      }
      if (topics.length < 100) break;
      const last = topics[topics.length - 1];
      offsetTopic = last.id;
      offsetId = last.topMessage || 0;
      offsetDate = last.date || 0;
    }
    return lista;
  }

  async *varrerTopico(ref, minId) {
    for await (const msg of this.client.iterMessages(this._peerDe(ref), { replyTo: Number(ref.topicId), minId: minId || 0, waitTime: 1 })) {
      if (!msg || !msg.media) continue;
      yield { msg, info: infoMidia(msg) };
    }
  }

  /** Encaminha mensagens (sem reenviar o arquivo). Retorna os novos ids na mesma ordem. */
  async encaminhar(deRef, ids, paraRef) {
    const opts = { messages: ids, fromPeer: deRef ? this._peerDe(deRef) : this.peer, dropAuthor: true, silent: true };
    if (paraRef && paraRef.topicId) opts.topMsgId = Number(paraRef.topicId);
    const r = await this.client.forwardMessages(this._peerDe(paraRef), opts);
    return ids.map((_, i) => (r[i] && r[i].id) || null);
  }

  // ---------- Partilha P2P (Passe TeleDisco-para-TeleDisco temporário) ----------
  async criarCanalPartilha({ titulo, expireDate, usageLimit }) {
    const res = await this.client.invoke(new Api.channels.CreateChannel({
      title: `🔗 Partilha TD — ${String(titulo || 'Arquivo').slice(0, 80)}`,
      about: 'Partilha temporária do TeleDisco MRM. Apagada automaticamente ao expirar. #teledisco-share',
      megagroup: true,
    }));
    const ch = res.chats.find((c) => c instanceof Api.Channel);
    const peer = new Api.InputPeerChannel({ channelId: ch.id, accessHash: ch.accessHash });
    const invArgs = { peer, title: 'Passe TeleDisco MRM' };
    if (expireDate) invArgs.expireDate = Math.floor(Number(expireDate) / 1000);
    if (usageLimit && Number(usageLimit) > 0) invArgs.usageLimit = Number(usageLimit);
    const inv = await this.client.invoke(new Api.messages.ExportChatInvite(invArgs));
    const link = String(inv.link || '');
    const m = link.match(/(?:\+|joinchat\/)([A-Za-z0-9_-]+)/);
    if (!m) throw new Error('Não consegui gerar o código de convite da partilha.');
    const shareRef = { type: 'channel', id: ch.id.toString(), hash: ch.accessHash.toString() };
    this.definirFotoCanal(shareRef).catch(() => {});
    return {
      ref: shareRef,
      inviteLink: link,
      inviteHash: m[1],
    };
  }

  async apagarCanalPartilha(ref) {
    const inputCh = new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    await this.client.invoke(new Api.channels.DeleteChannel({ channel: inputCh }));
  }

  async entrarCanalPartilha(inviteHash) {
    const chk = await this.client.invoke(new Api.messages.CheckChatInvite({ hash: String(inviteHash) }));
    if (chk && chk.chat) {
      return { type: 'channel', id: chk.chat.id.toString(), hash: (chk.chat.accessHash || 0).toString() };
    }
    const imp = await this.client.invoke(new Api.messages.ImportChatInvite({ hash: String(inviteHash) }));
    const ch = (imp.chats || [])[0];
    if (!ch) throw new Error('Canal da partilha não encontrado.');
    return { type: 'channel', id: ch.id.toString(), hash: (ch.accessHash || 0).toString() };
  }

  async sairCanalPartilha(ref) {
    const inputCh = new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    const r = await this.client.invoke(new Api.channels.GetChannels({ id: [inputCh] }));
    const c = r.chats && r.chats[0];
    if (c && !c.creator) {
      await this.client.invoke(new Api.channels.LeaveChannel({ channel: inputCh }));
    }
  }

  /** Para cada id, true se a mensagem ainda existe com arquivo. */
  async mensagensExistem(ref, ids) {
    const msgs = await this.client.getMessages(this._peerDe(ref), { ids });
    return ids.map((_, i) => !!(msgs[i] && msgs[i].media && !(msgs[i] instanceof Api.MessageEmpty)));
  }

  async canalExiste(ref) {
    try {
      const r = await this.client.invoke(new Api.channels.GetChannels({ id: [new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) })] }));
      const c = r.chats && r.chats[0];
      return !!c && !(c instanceof Api.ChannelForbidden) && !c.left;
    } catch (e) {
      const m = e.errorMessage || '';
      if (/CHANNEL_INVALID|CHANNEL_PRIVATE|CHANNEL_PUBLIC_GROUP_NA/.test(m)) return false;
      return true; // erro de rede: na dúvida, não mexe
    }
  }

  /** Canais privados (não grupos) criados por você, menos o canal principal do TeleDisco. */
  async meusCanais() {
    const principal = this.peer && this.peer.channelId ? this.peer.channelId.toString() : null;
    const lista = [];
    for await (const d of this.client.iterDialogs({ limit: 400 })) {
      const e = d.entity;
      if (!(e instanceof Api.Channel) || !e.broadcast || !e.creator || e.username || e.left) continue;
      if (e.id.toString() === principal) continue;
      lista.push({ id: e.id.toString(), hash: e.accessHash.toString(), title: e.title || 'Canal' });
    }
    return lista;
  }

  /** Todas as mensagens com arquivo de um canal, com id > minId. Gera {msg, info}. */
  async *varrerCanal(ref, minId) {
    for await (const msg of this.client.iterMessages(this._peerDe(ref), { minId: minId || 0, waitTime: 1 })) {
      if (!msg || !msg.media) continue;
      yield { msg, info: infoMidia(msg) };
    }
  }

  // ---------- Leitura ----------
  /** InputPeer de uma conversa (ref salvo no índice) ou o canal do TeleDisco. */
  _peerDe(ref) {
    if (!ref) return this.peer;
    if (ref.type === 'self') return new Api.InputPeerSelf();
    if (ref.type === 'channel') return new Api.InputPeerChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    if (ref.type === 'chat') return new Api.InputPeerChat({ chatId: bigInt(ref.id) });
    if (ref.type === 'user') return new Api.InputPeerUser({ userId: bigInt(ref.id), accessHash: bigInt(ref.hash || 0) });
    throw new Error('Conversa desconhecida');
  }

  /** Aceita o número da mensagem (canal do TeleDisco) ou a parte do índice {msgId, chat, thumb}. */
  async _message(part, fresh) {
    const ref = typeof part === 'object' ? part.chat : null;
    const msgId = typeof part === 'object' ? part.msgId : part;
    const ck = (ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + msgId;
    const c = this._msgCache.get(ck);
    if (!fresh && c && Date.now() - c.at < 30 * 60 * 1000) return c.msg;
    const [msg] = await this.client.getMessages(this._peerDe(ref), { ids: [msgId] });
    if (!msg || !msg.media || !(msg.media.document || msg.media.photo)) {
      throw Object.assign(new Error(`Mensagem ${msgId} não encontrada (foi apagada no Telegram?)`), { code: 'ENOENT' });
    }
    this._msgCache.set(ck, { msg, at: Date.now() });
    return msg;
  }

  _localizacao(msg, part) {
    if (msg.media.document) {
      const doc = msg.media.document;
      return { dcId: doc.dcId, loc: new Api.InputDocumentFileLocation({ id: doc.id, accessHash: doc.accessHash, fileReference: doc.fileReference, thumbSize: '' }) };
    }
    const ph = msg.media.photo;
    const thumb = (typeof part === 'object' && part.thumb) || maiorFoto(ph).type;
    return { dcId: ph.dcId, loc: new Api.InputPhotoFileLocation({ id: ph.id, accessHash: ph.accessHash, fileReference: ph.fileReference, thumbSize: thumb }) };
  }

  async _getChunk(part, offset, state) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const msg = await this._message(part, attempt > 0 && state.refRefresh);
        const { dcId: dcDoc, loc } = this._localizacao(msg, part);
        const dcId = state.dcId || dcDoc;
        const sender = await this.client.getSender(dcId);
        const r = await this.client.invokeWithSender(new Api.upload.GetFile({
          location: loc,
          offset: bigInt(offset),
          limit: CHUNK,
          precise: false,
          cdnSupported: false,
        }), sender);
        return Buffer.from(r.bytes);
      } catch (e) {
        const m = e.errorMessage || '';
        if (e.code === 'ENOENT') throw e;
        if (m.startsWith('FILE_REFERENCE')) { state.refRefresh = true; continue; }
        if (e.newDc || m.startsWith('FILE_MIGRATE')) { state.dcId = e.newDc; continue; }
        if (e.seconds) { await new Promise((r) => setTimeout(r, Math.min(e.seconds, 30) * 1000)); continue; }
        if (attempt < 4) { await new Promise((r) => setTimeout(r, 500 * (attempt + 1))); continue; }
        throw e;
      }
    }
    throw new Error('Falha ao baixar trecho');
  }

  // ---------- Cache de carregamento (prévias) ----------
  _chavePrev(part) {
    const ref = typeof part === 'object' ? part.chat : null;
    const id = typeof part === 'object' ? part.msgId : part;
    return (ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + id + (part && part.thumb ? ':' + part.thumb : '');
  }

  /** O 1º trecho de todo arquivo e o último (se o tamanho é conhecido) ficam guardados em disco. */
  _cacheavel(part, offset) {
    if (!this.previas || !this.previasAtivo) return false;
    if (offset === 0) return true;
    const size = typeof part === 'object' ? part.size : 0;
    if (size && offset === Math.floor((size - 1) / CHUNK) * CHUNK) return true;
    const r = this._regioes.get(this._chavePrev(part));
    return !!r && r.has(offset);
  }

  /** Trechos com os ícones de um .exe (até 6 MB), a partir do 1º trecho. */
  _anotarRegiao(part, buf0) {
    const r = regiaoIconesPE(buf0);
    if (!r) return [];
    const size = typeof part === 'object' ? part.size : 0;
    const offs = [];
    for (let o = Math.floor(r.inicio / CHUNK) * CHUNK; o < r.inicio + r.tam && offs.length < 6; o += CHUNK) {
      if (o > 0 && (!size || o < size)) offs.push(o);
    }
    if (offs.length) this._regioes.set(this._chavePrev(part), new Set(offs));
    return offs;
  }

  async _trecho(part, offset, state) {
    if (this.previas && this.previasAtivo) { const b = await this.previas.ler(this._chavePrev(part), offset); if (b) { if (offset === 0) this._anotarRegiao(part, b); return b; } }
    const buf = await this._getChunk(part, offset, state);
    if (offset === 0 && this.previas && this.previasAtivo) this._anotarRegiao(part, buf);
    if (this._cacheavel(part, offset)) this.previas.gravar(this._chavePrev(part), offset, buf).catch(() => {});
    return buf;
  }

  /**
   * Ao abrir uma pasta: busca de uma vez os dados das mensagens e baixa em segundo plano o começo
   * dos arquivos que o Windows lê para miniaturas/propriedades (fotos, vídeos, músicas, PDF, Office, .exe).
   */
  preaquecer(arquivos) {
    if (!this.previas || !this.previasAtivo) return;
    const RE = /\.(jpe?g|png|gif|webp|bmp|heic|tiff?|mp4|mkv|mov|avi|wmv|webm|m4v|3gp|mp3|m4a|flac|wav|ogg|opus|pdf|docx?|xlsx?|pptx?|exe|dll|epub|psd|zip|apk)$/i;
    const FIM = /\.(mp4|mov|m4v|3gp|mkv|webm|avi|pdf|docx|xlsx|pptx|epub|zip|apk)$/i; // índice/sumário no fim do arquivo
    const novos = [];
    for (const f of arquivos.slice(0, 300)) {
      if (!RE.test(f.path) || !f.parts || !f.parts.length) continue;
      const pts = [{ part: f.parts[0], o: 0 }];
      const ult = f.parts[f.parts.length - 1];
      if (FIM.test(f.path) && ult.size > CHUNK) pts.push({ part: ult, o: Math.floor((ult.size - 1) / CHUNK) * CHUNK });
      for (const x of pts) {
        const k = this._chavePrev(x.part) + '@' + x.o;
        if (this._naFila.has(k)) continue;
        this._naFila.add(k);
        novos.push({ ...x, k });
      }
    }
    if (!novos.length) return;
    this._filaPrev = novos.concat(this._filaPrev).slice(0, 600); // pasta aberta agora tem prioridade
    this._aquecerMensagens(novos.map((x) => x.part)).catch(() => {}).finally(() => this._rodarFila());
  }

  async _aquecerMensagens(partes) {
    const grupos = new Map();
    for (const pt of partes) {
      const ref = pt.chat || null;
      const ck = (ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + pt.msgId;
      const c = this._msgCache.get(ck);
      if (c && Date.now() - c.at < 30 * 60 * 1000) continue;
      const g = JSON.stringify(ref);
      if (!grupos.has(g)) grupos.set(g, { ref, ids: [] });
      grupos.get(g).ids.push(pt.msgId);
    }
    for (const { ref, ids } of grupos.values()) {
      for (let i = 0; i < ids.length; i += 100) {
        const lote = ids.slice(i, i + 100);
        const msgs = await this.client.getMessages(this._peerDe(ref), { ids: lote });
        msgs.forEach((m) => {
          if (m && m.media && (m.media.document || m.media.photo)) this._msgCache.set((ref ? `${ref.type}${ref.id || ''}` : 'tdc') + ':' + m.id, { msg: m, at: Date.now() });
        });
      }
    }
  }

  _rodarFila() {
    while (this._trabalhando < 3 && this._filaPrev.length) {
      const x = this._filaPrev.shift();
      this._trabalhando++;
      (async () => {
        const buf = await this._trecho(x.part, x.o, {});
        if (x.o === 0) { // .exe: já busca também o pedaço onde ficam os ícones
          const extra = this._anotarRegiao(x.part, buf).map((o) => ({ part: x.part, o, k: this._chavePrev(x.part) + '@' + o }))
            .filter((y) => !this._naFila.has(y.k));
          extra.forEach((y) => this._naFila.add(y.k));
          this._filaPrev = extra.concat(this._filaPrev);
        }
      })().catch(() => {}).finally(() => { this._trabalhando--; this._naFila.delete(x.k); this._rodarFila(); });
    }
  }

  /** Lê bytes [start, end] (inclusivo) de uma parte. Gerador assíncrono de Buffers, com downloads em paralelo. */
  async *readRange(part, start, end) {
    if (end < start) return;
    const first = Math.floor(start / CHUNK) * CHUNK;
    const offsets = [];
    for (let o = first; o <= end; o += CHUNK) offsets.push(o);
    const state = {};
    const pending = [];
    let next = 0;
    // O Windows lê só o começo de dezenas de arquivos para montar ícones/miniaturas: 1 pedaço por vez
    // até ficar claro que é uma leitura contínua (cópia/vídeo), aí baixa 4 em paralelo.
    let paralelo = 1, lidos = 0;
    const launch = () => { while (pending.length < paralelo && next < offsets.length) { const o = offsets[next++]; pending.push({ o, p: this._trecho(part, o, state) }); } };
    launch();
    while (pending.length) {
      const { o, p } = pending.shift();
      let buf = await p;
      if (++lidos >= 2) paralelo = this.downloadParallel || PARALLEL;
      launch();
      const s = Math.max(start - o, 0);
      const e = Math.min(end - o + 1, buf.length);
      if (s < e) yield buf.subarray(s, e);
      if (buf.length < CHUNK) break; // fim do arquivo
    }
  }

  // ---------- Sincronização: conversas e mídia ----------
  /** Mensagens Salvas + canais e grupos da conta (menos o canal do próprio TeleDisco). */
  async listarConversas() {
    const meuCanal = this.peer && this.peer.channelId ? this.peer.channelId.toString() : null;
    const lista = [{ key: 'self', title: 'Mensagens Salvas', kind: 'salvas', ref: { type: 'self' }, criador: true }];
    for await (const d of this.client.iterDialogs({ limit: 2000 })) {
      const e = d.entity;
      if (e instanceof Api.Channel) {
        if (e.left || e.id.toString() === meuCanal || String(e.title || '').startsWith('🔗 Partilha TD')) continue;
        lista.push({ key: 'c' + e.id, title: e.title || 'Sem nome', kind: e.megagroup ? 'grupo' : 'canal', ref: { type: 'channel', id: e.id.toString(), hash: e.accessHash.toString() }, criador: !!e.creator, admin: !!e.adminRights, privado: !e.username });
      } else if (e instanceof Api.Chat) {
        if (e.deactivated || e.left || e.migratedTo) continue;
        lista.push({ key: 'g' + e.id, title: e.title || 'Sem nome', kind: 'grupo', ref: { type: 'chat', id: e.id.toString() }, criador: !!e.creator, admin: !!e.adminRights, privado: true });
      }
    }
    return lista;
  }

  /** Percorre fotos, vídeos, arquivos e músicas de uma conversa com id > minId. Gera {msg, info}. */
  async *varrerMidia(ref, minId) {
    const peer = ref.type === 'self' ? 'me' : this._peerDe(ref);
    const vistos = new Set();
    const filtros = [new Api.InputMessagesFilterPhotoVideo(), new Api.InputMessagesFilterDocument(), new Api.InputMessagesFilterMusic()];
    for (const filter of filtros) {
      for await (const msg of this.client.iterMessages(peer, { filter, minId: minId || 0, waitTime: 0 })) {
        if (!msg || vistos.has(msg.id)) continue;
        vistos.add(msg.id);
        yield { msg, info: infoMidia(msg) };
      }
    }
  }

  // ---------- Backup do índice dentro do próprio canal ----------
  async backupIndex(json, tmpDir) {
    const p = path.join(tmpDir, INDEX_FILE_NAME);
    fs.writeFileSync(p, JSON.stringify(json));
    const { msgId } = await this.uploadFile(p, INDEX_FILE_NAME, `${CHANNEL_MARK} índice rev ${json.rev}`);
    try { await this.client.invoke(new Api.messages.UpdatePinnedMessage({ peer: this.peer, id: msgId, silent: true })); } catch {}
    try { fs.unlinkSync(p); } catch {}
    return msgId;
  }

  /** Procura o backup de índice mais recente no canal (fixado + recentes + busca). Se for o mesmo de 'conhecido', não baixa. */
  async findLatestIndex(conhecido) {
    const candidatos = [];
    try {
      const pinned = await this.client.getMessages(this.peer, { ids: [new Api.InputMessagePinned()] });
      if (pinned && pinned[0]) candidatos.push(pinned[0]);
    } catch {}
    try {
      const recent = await this.client.getMessages(this.peer, { limit: 20 });
      if (recent) candidatos.push(...recent);
    } catch {}
    try {
      const searched = await this.client.getMessages(this.peer, { limit: 30, search: INDEX_FILE_NAME });
      if (searched) candidatos.push(...searched);
    } catch {}
    let best = null;
    for (const m of candidatos) {
      if (!m || !m.id) continue;
      const name = m.media?.document?.attributes?.find((a) => a.fileName)?.fileName;
      if (name !== INDEX_FILE_NAME) continue;
      if (!best || m.id > best.id) best = m;
    }
    if (!best) return null;
    if (conhecido && best.id === conhecido) return { msgId: best.id, igual: true };
    const buf = await this.client.downloadMedia(best, {});
    const data = JSON.parse(Buffer.from(buf).toString('utf8'));
    return { msgId: best.id, data };
  }

  async disconnect() { try { await this.client.disconnect(); } catch {} }
}

function maiorFoto(ph) {
  let melhor = { type: 'x', size: 0 };
  for (const sz of ph.sizes || []) {
    if (sz instanceof Api.PhotoStrippedSize || sz instanceof Api.PhotoPathSize || sz instanceof Api.PhotoCachedSize) continue;
    const tam = sz.sizes ? Math.max(...sz.sizes) : sz.size || 0;
    if (sz.type && tam >= melhor.size) melhor = { type: sz.type, size: tam };
  }
  return melhor;
}

const EXT_MIME = { 'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/x-matroska': '.mkv', 'video/webm': '.webm', 'audio/mpeg': '.mp3', 'audio/ogg': '.ogg', 'audio/mp4': '.m4a', 'audio/x-flac': '.flac', 'audio/flac': '.flac', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf', 'application/zip': '.zip', 'application/vnd.android.package-archive': '.apk' };

function dataNome(msg) {
  const d = new Date((msg.date || 0) * 1000);
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
}

/** Nome, tamanho e tipo do arquivo de uma mensagem; null se não for arquivo (figurinha, GIF, voz, vídeo redondo). */
function infoMidia(msg) {
  const m = msg.media;
  if (!m) return null;
  if (m.photo && m.photo.sizes) {
    const f = maiorFoto(m.photo);
    if (!f.size) return null;
    return { name: `foto_${dataNome(msg)}_${msg.id}.jpg`, size: f.size, mime: 'image/jpeg', thumb: f.type };
  }
  const doc = m.document;
  if (!doc || !doc.attributes) return null;
  const at = (cls) => doc.attributes.find((a) => a instanceof cls);
  if (at(Api.DocumentAttributeSticker) || at(Api.DocumentAttributeAnimated)) return null;
  const audio = at(Api.DocumentAttributeAudio);
  if (audio && audio.voice) return null;
  const video = at(Api.DocumentAttributeVideo);
  if (video && video.roundMessage) return null;
  const mime = doc.mimeType || '';
  let name = at(Api.DocumentAttributeFilename)?.fileName;
  if (!name && audio && (audio.performer || audio.title)) name = [audio.performer, audio.title].filter(Boolean).join(' - ') + (EXT_MIME[mime] || '.mp3');
  if (!name) name = `${video ? 'video' : audio ? 'audio' : 'arquivo'}_${dataNome(msg)}_${msg.id}${EXT_MIME[mime] || ''}`;
  return { name, size: Number(doc.size), mime };
}

module.exports = { regiaoIconesPE, infoMidia, TelegramStorage, CHANNEL_TITLE, INDEX_FILE_NAME };
