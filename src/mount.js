'use strict';
// Monta o servidor WebDAV local como letra de unidade.
// Modo principal: rclone + WinFsp (rápido, com cache, sem limite de tamanho).
// Modo reserva: cliente WebDAV nativo do Windows (net use) — limite de 50 MB por arquivo.
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

function winfspInstalled() {
  const candidates = [
    'C:\\Program Files (x86)\\WinFsp\\bin\\winfsp-x64.dll',
    'C:\\Program Files\\WinFsp\\bin\\winfsp-x64.dll',
  ];
  return candidates.some((p) => fs.existsSync(p));
}

// IMPORTANTE: nunca usar fs.*Sync em letras de unidade — este mesmo processo serve
// os arquivos da unidade montada e uma chamada síncrona trava tudo (deadlock).
const driveExists = (L) => new Promise((resolve) => {
  let done = false;
  const finish = (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } };
  const t = setTimeout(() => finish(true), 3000); // sem resposta = considera ocupada
  fs.promises.access(`${L}:\\`).then(() => finish(true), (e) => finish(e.code !== 'ENOENT'));
});

async function freeLetters(skip) {
  const letters = [];
  for (let c = 68; c <= 90; c++) letters.push(String.fromCharCode(c));
  const used = await Promise.all(letters.map((L) => (L === skip ? true : driveExists(L))));
  return letters.filter((L, i) => !used[i]);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Mounter {
  constructor({ rclonePath, cacheDir, log }) {
    this.rclonePath = rclonePath;
    this.cacheDir = cacheDir;
    this.log = log || (() => {});
    this.proc = null;
    this.mode = null;
    this.letter = null;
  }

  _writeConf(port, token) {
    fs.mkdirSync(this.cacheDir, { recursive: true });
    const p = path.join(this.cacheDir, 'rclone.conf');
    const content = `[teledisco]\ntype = webdav\nurl = http://127.0.0.1:${port}/\nvendor = other\nbearer_token = ${token}\n`;
    fs.writeFileSync(p, content, 'utf8');
    return p;
  }

  /** Remove em segundo plano pastas antigas abandonadas (:webdav{hash}) sem travar a interface. */
  async _limparCachesOrfaos() {
    const fsp = fs.promises;
    for (const sub of ['vfs', 'vfsMeta']) {
      const dir = path.join(this.cacheDir, sub);
      let itens;
      try { itens = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
      for (const it of itens) {
        if (it.isDirectory() && it.name !== 'teledisco' && /webdav\{/i.test(it.name)) {
          try { await fsp.rm(path.join(dir, it.name), { recursive: true, force: true }); } catch {}
        }
      }
    }
  }

  hasRclone() { return fs.existsSync(this.rclonePath); }

  async mount({ letter, port, token, label, cacheSizeGB, transfers, cacheMode }) {
    letter = String(letter || 'T').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1) || 'T';
    if (await driveExists(letter)) throw new Error(`A letra ${letter}: já está em uso. Escolha outra.`);
    if (this.hasRclone() && winfspInstalled()) return this._mountRclone({ letter, port, token, label, cacheSizeGB, transfers, cacheMode });
    if (!winfspInstalled()) this.log('WinFsp não encontrado — usando modo nativo do Windows (limite de 50 MB por arquivo).');
    return this._mountNetUse({ letter, port });
  }

  async _mountRclone({ letter, port, token, label, cacheSizeGB, transfers, cacheMode }) {
    fs.mkdirSync(this.cacheDir, { recursive: true });
    this._limparCachesOrfaos().catch(() => {});
    const confPath = this._writeConf(port, token);
    const safeLabel = String(label || 'TeleDisco').replace(/[<>:"/\\|?*\x00-\x1f]/g, '').trim().slice(0, 32) || 'TeleDisco';
    const vfsMode = cacheMode === 'full' ? 'full' : 'writes';
    const args = [
      'mount', 'teledisco:', `${letter}:`,
      `--vfs-cache-mode=${vfsMode}`,
      `--vfs-cache-max-size=${cacheSizeGB || 10}G`,
      '--vfs-cache-max-age=24h',
      '--vfs-cache-poll-interval=30s',
      '--vfs-write-back=3s',
      '--vfs-read-chunk-size=16M',
      '--vfs-read-chunk-size-limit=256M',
      '--buffer-size=1M', // ícones/miniaturas leem pouco: não puxar 16 MB adiantados de cada arquivo
      '--dir-cache-time=10s',
      '--poll-interval=0',
      '--timeout=2h',
      '--contimeout=30s',
      '--low-level-retries=20',
      `--transfers=${Math.max(1, Math.min(16, Number(transfers) || 6))}`,
      `--cache-dir=${this.cacheDir}`,
      `--volname=${safeLabel}`,
      '-o', `FileSystemName=${safeLabel}`,
      '--log-level=NOTICE',
      '--no-checksum',
      `--config=${confPath}`,
    ];
    this.log('Montando com rclone em', `${letter}:`);
    const proc = spawn(this.rclonePath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = proc;
    let lastErr = '';
    const onData = (d) => { const s = d.toString().trim(); if (s) { lastErr = s; this.log('[rclone]', s); } };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    let exited = false;
    proc.on('exit', (code) => { exited = true; this.log('rclone saiu com código', code); if (this.proc === proc) { this.proc = null; this.mode = null; this.letter = null; if (this.onUnexpectedExit) this.onUnexpectedExit(code); } });
    for (let i = 0; i < 60; i++) {
      if (exited) throw new Error('rclone não conseguiu montar: ' + lastErr);
      if (await driveExists(letter)) { this.mode = 'rclone'; this.letter = letter; return { mode: 'rclone', letter }; }
      await sleep(500);
    }
    this.unmount();
    throw new Error('Tempo esgotado esperando a unidade aparecer. ' + lastErr);
  }

  _run(cmd, args) {
    return new Promise((resolve) => execFile(cmd, args, { windowsHide: true }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout) + String(stderr) })));
  }

  async _mountNetUse({ letter, port }) {
    await this._run('sc', ['start', 'WebClient']);
    const r = await this._run('net', ['use', `${letter}:`, `http://127.0.0.1:${port}/`, '/persistent:no']);
    if (!r.ok) throw new Error('Falha no modo nativo (net use): ' + r.out.trim() + '\nInstale o WinFsp (winfsp.dev) para o modo completo.');
    this.mode = 'netuse'; this.letter = letter;
    return { mode: 'netuse', letter };
  }

  async unmount() {
    const letter = this.letter;
    if (this.mode === 'netuse' && letter) await this._run('net', ['use', `${letter}:`, '/delete', '/y']);
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      let exited = p.exitCode !== null;
      const waitExit = exited ? Promise.resolve() : new Promise((resolve) => {
        const done = () => { exited = true; clearTimeout(t); resolve(); };
        const t = setTimeout(resolve, 5000);
        p.once('exit', done);
      });
      // tenta encerrar de forma limpa primeiro para o rclone concluir o flush do cache VFS
      try { p.kill('SIGTERM'); } catch {}
      await waitExit;
      if (!exited && p.pid) {
        await this._run('taskkill', ['/PID', String(p.pid), '/T', '/F']);
      }
    }
    this.mode = null; this.letter = null;
  }
}

module.exports = { Mounter, winfspInstalled, freeLetters, driveExists };
