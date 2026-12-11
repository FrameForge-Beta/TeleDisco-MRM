'use strict';
// Histórico leve de versões antigas separado do indice.json para não pesar na unidade nem no backup principal.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { norm, keyOf, tagParte } = require('./index-store');

class VersoesStore {
  constructor(file) {
    this.file = file;
    this.loaded = false;
    this.files = new Map(); // keyOf(path) -> { path, versoes: [...] }
    this._saveTimer = null;
  }

  _ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const obj = data && data.files && typeof data.files === 'object' ? data.files : {};
      for (const [k, v] of Object.entries(obj)) {
        if (v && Array.isArray(v.versoes) && v.versoes.length) {
          this.files.set(k, { path: v.path || k, versoes: v.versoes });
        }
      }
    } catch {}
  }

  _scheduleSave() {
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.saveNow(), 600);
  }

  saveNow() {
    if (!this.loaded) return;
    clearTimeout(this._saveTimer);
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const obj = {};
      for (const [k, v] of this.files) {
        if (v.versoes && v.versoes.length) obj[k] = v;
      }
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, savedAt: Date.now(), files: obj }));
      fs.renameSync(tmp, this.file);
    } catch {}
  }

  usedTags() {
    this._ensureLoaded();
    const used = new Set();
    for (const entry of this.files.values()) {
      for (const v of entry.versoes || []) {
        for (const pt of v.parts || []) used.add(tagParte(pt));
      }
    }
    return used;
  }

  _podarLista(versoes, retencao) {
    if (!retencao || retencao.tipo === 'sempre') return { kept: versoes, removedParts: [] };
    const kept = [];
    const removedParts = [];
    if (retencao.tipo === 'dias') {
      const maxAgeMs = Math.max(1, Number(retencao.valor) || 30) * 86400 * 1000;
      const now = Date.now();
      for (const v of versoes) {
        if (now - (v.savedAt || 0) <= maxAgeMs) kept.push(v);
        else removedParts.push(...(v.parts || []));
      }
    } else if (retencao.tipo === 'ultimas') {
      const max = Math.max(1, Number(retencao.valor) || 5);
      versoes.forEach((v, idx) => {
        if (idx < max) kept.push(v);
        else removedParts.push(...(v.parts || []));
      });
    } else {
      for (const v of versoes) removedParts.push(...(v.parts || []));
    }
    return { kept, removedParts };
  }

  /**
   * Regista a versão antiga de um nó antes de ser substituído.
   * Retorna as partes que devem ser apagadas do Telegram (expiradas ou se retenção === 'nenhuma').
   */
  registrar(filePath, oldNode, retencao) {
    if (!oldNode || !oldNode.parts || !oldNode.parts.length) return [];
    if (!retencao || retencao.tipo === 'nenhuma') return oldNode.parts;

    this._ensureLoaded();
    const clean = norm(filePath);
    const k = keyOf(clean);
    let entry = this.files.get(k);
    if (!entry) {
      entry = { path: clean, versoes: [] };
      this.files.set(k, entry);
    }
    entry.path = clean;
    entry.versoes.unshift({
      id: crypto.randomBytes(5).toString('hex'),
      savedAt: Date.now(),
      size: oldNode.size || 0,
      mtime: oldNode.mtime || Date.now(),
      parts: oldNode.parts,
      enc: oldNode.enc || undefined,
    });

    const { kept, removedParts } = this._podarLista(entry.versoes, retencao);
    if (kept.length) entry.versoes = kept;
    else this.files.delete(k);

    this._scheduleSave();
    return removedParts;
  }

  listarPorPrefixo(prefixPath) {
    this._ensureLoaded();
    const pref = keyOf(norm(prefixPath || '/'));
    const out = [];
    for (const entry of this.files.values()) {
      const ek = keyOf(entry.path);
      if (pref !== '/' && ek !== pref && !ek.startsWith(pref + '/')) continue;
      if (!entry.versoes || !entry.versoes.length) continue;
      out.push({
        path: entry.path,
        versoes: entry.versoes.map((v) => ({
          id: v.id,
          savedAt: v.savedAt,
          size: v.size,
          mtime: v.mtime,
          enc: !!v.enc,
        })),
      });
    }
    out.sort((a, b) => (b.versoes[0]?.savedAt || 0) - (a.versoes[0]?.savedAt || 0));
    return out;
  }

  contarPorPrefixo(prefixPath) {
    this._ensureLoaded();
    const pref = keyOf(norm(prefixPath || '/'));
    let arquivos = 0;
    let versoes = 0;
    let tamanhoTotal = 0;
    for (const entry of this.files.values()) {
      const ek = keyOf(entry.path);
      if (pref !== '/' && ek !== pref && !ek.startsWith(pref + '/')) continue;
      if (!entry.versoes || !entry.versoes.length) continue;
      arquivos++;
      versoes += entry.versoes.length;
      for (const v of entry.versoes) tamanhoTotal += Number(v.size) || 0;
    }
    return { arquivos, versoes, tamanhoTotal };
  }

  removerVersao(filePath, versionId) {
    this._ensureLoaded();
    const k = keyOf(norm(filePath));
    const entry = this.files.get(k);
    if (!entry || !Array.isArray(entry.versoes)) return [];
    const idx = entry.versoes.findIndex((x) => x.id === versionId);
    if (idx === -1) return [];
    const [removed] = entry.versoes.splice(idx, 1);
    if (!entry.versoes.length) this.files.delete(k);
    this._scheduleSave();
    return (removed && removed.parts) ? removed.parts : [];
  }

  limparPorPrefixo(prefixPath) {
    this._ensureLoaded();
    const pref = keyOf(norm(prefixPath || '/'));
    const removedParts = [];
    let mudou = false;
    for (const [k, entry] of [...this.files.entries()]) {
      const ek = keyOf(entry.path);
      if (pref !== '/' && ek !== pref && !ek.startsWith(pref + '/')) continue;
      for (const v of entry.versoes || []) {
        removedParts.push(...(v.parts || []));
      }
      this.files.delete(k);
      mudou = true;
    }
    if (mudou) this._scheduleSave();
    return removedParts;
  }

  aplicarRetencao(prefixPath, retencao) {
    this._ensureLoaded();
    if (!retencao || retencao.tipo === 'sempre') return [];
    const pref = keyOf(norm(prefixPath || '/'));
    const removedParts = [];
    let mudou = false;
    for (const [k, entry] of [...this.files.entries()]) {
      const ek = keyOf(entry.path);
      if (pref !== '/' && ek !== pref && !ek.startsWith(pref + '/')) continue;
      const { kept, removedParts: rem } = this._podarLista(entry.versoes || [], retencao);
      if (rem.length) {
        removedParts.push(...rem);
        mudou = true;
        if (kept.length) entry.versoes = kept;
        else this.files.delete(k);
      }
    }
    if (mudou) this._scheduleSave();
    return removedParts;
  }

  obterVersao(filePath, versionId) {
    this._ensureLoaded();
    const entry = this.files.get(keyOf(norm(filePath)));
    if (!entry) return null;
    const v = (entry.versoes || []).find((x) => x.id === versionId);
    return v ? { path: entry.path, versao: v } : null;
  }

  limparExpiradas(regras) {
    this._ensureLoaded();
    if (!this.files.size) return [];
    const rulesByPrefix = (regras || [])
      .filter((r) => r && r.remoteDir && r.retencaoTipo === 'dias')
      .map((r) => ({ pref: keyOf(norm(r.remoteDir)), tipo: 'dias', valor: Number(r.retencaoValor) || 30 }));
    if (!rulesByPrefix.length) return [];

    let mudou = false;
    const removedParts = [];
    for (const [k, entry] of [...this.files.entries()]) {
      const match = rulesByPrefix.find((r) => r.pref === '/' || k === r.pref || k.startsWith(r.pref + '/'));
      if (!match) continue;
      const { kept, removedParts: rem } = this._podarLista(entry.versoes, match);
      if (rem.length) {
        removedParts.push(...rem);
        mudou = true;
        if (kept.length) entry.versoes = kept;
        else this.files.delete(k);
      }
    }
    if (mudou) this._scheduleSave();
    return removedParts;
  }
}

module.exports = { VersoesStore };
