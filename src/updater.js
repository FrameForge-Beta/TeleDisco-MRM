'use strict';
// Atualizador automático via GitHub Releases (FrameForge-Beta/TeleDisco-MRM).
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const REPO = 'FrameForge-Beta/TeleDisco-MRM';
const RELEASE_API = `https://api.github.com/repos/${REPO}/releases/latest`;

function parseVer(v) {
  return String(v || '0').replace(/^[^0-9]*/, '').split('.').map((x) => parseInt(x, 10) || 0);
}

function isNewer(remoteTag, currentVer) {
  const r = parseVer(remoteTag);
  const c = parseVer(currentVer);
  const len = Math.max(r.length, c.length, 3);
  for (let i = 0; i < len; i++) {
    const rv = r[i] || 0;
    const cv = c[i] || 0;
    if (rv > cv) return true;
    if (rv < cv) return false;
  }
  return false;
}

function httpsGetJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { 'User-Agent': 'TeleDisco-MRM-Updater', Accept: 'application/vnd.github+json' },
      timeout: 15000,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(httpsGetJson(res.headers.location));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`GitHub API HTTP ${res.statusCode}`));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Tempo esgotado ao verificar atualização.')); });
  });
}

function downloadFile(url, destPath) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { 'User-Agent': 'TeleDisco-MRM-Updater' },
      timeout: 120000,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(downloadFile(res.headers.location, destPath));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`Falha ao baixar atualização (HTTP ${res.statusCode})`));
      }
      const tmp = destPath + '.part';
      const ws = fs.createWriteStream(tmp);
      res.pipe(ws);
      ws.on('finish', () => {
        ws.close(() => {
          try {
            if (fs.existsSync(destPath)) fs.rmSync(destPath, { force: true });
            fs.renameSync(tmp, destPath);
            resolve(destPath);
          } catch (e) { reject(e); }
        });
      });
      ws.on('error', (e) => {
        try { fs.rmSync(tmp, { force: true }); } catch {}
        reject(e);
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Tempo esgotado ao baixar atualização.')); });
  });
}

async function verificarAtualizacao({ currentVersion, isPortable, log }) {
  const rel = await httpsGetJson(RELEASE_API);
  const latestTag = String(rel.tag_name || '').trim();
  const releaseUrl = rel.html_url || `https://github.com/${REPO}/releases/latest`;
  if (!latestTag || !isNewer(latestTag, currentVersion)) {
    return { hasUpdate: false, currentVersion, latestTag: latestTag || currentVersion, releaseUrl };
  }
  const assets = Array.isArray(rel.assets) ? rel.assets : [];
  const setupAsset = assets.find((a) => /setup\.exe$/i.test(String(a.name || '')));
  if (log) log(`Nova versão disponível no GitHub: ${latestTag} (atual: v${currentVersion}).`);
  return {
    hasUpdate: true,
    currentVersion,
    latestTag,
    releaseUrl,
    isPortable: !!isPortable,
    setupUrl: setupAsset ? setupAsset.browser_download_url : null,
    setupName: setupAsset ? setupAsset.name : null,
  };
}

async function baixarEInstalarAtualizacao({ setupUrl, latestTag, log, onBeforeInstall }) {
  if (!setupUrl) throw new Error('Instalador não encontrado na Release.');
  const safeTag = String(latestTag || 'latest').replace(/[^a-zA-Z0-9._-]/g, '_');
  const dest = path.join(os.tmpdir(), `TeleDisco-MRM-Update-${safeTag}.exe`);
  if (log) log(`Baixando atualização ${latestTag}...`);
  await downloadFile(setupUrl, dest);
  if (log) log(`Instalando atualização ${latestTag} automaticamente...`);
  if (onBeforeInstall) await onBeforeInstall();
  const child = spawn(dest, ['/SILENT', '/CLOSEAPPLICATIONS', '/RESTARTAPPLICATIONS'], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  return true;
}

module.exports = { verificarAtualizacao, baixarEInstalarAtualizacao, isNewer };
