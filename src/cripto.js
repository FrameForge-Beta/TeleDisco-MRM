'use strict';
// Criptografia ponta-a-ponta multi-algoritmo (Leve, ChaCha20, AES-256, Cascata Dupla e Pós-Quântica NIST ML-KEM-1024 / Kyber)
// Todos os algoritmos suportam leitura parcial (HTTP Range / seek instantâneo em vídeos) sem alterar o tamanho do arquivo.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { ml_kem1024 } = require('@noble/post-quantum/ml-kem.js');
const { chacha20 } = require('@noble/ciphers/chacha.js');
const { keyOf, norm } = require('./index-store');

const ALGORITMOS = {
  'aes-128-ctr': {
    nome: 'AES-128-CTR (Leve e Ultra-rápida)',
    scryptN: 4096,
  },
  'chacha20': {
    nome: 'ChaCha20-256 (Rápida em qualquer CPU)',
    scryptN: 8192,
  },
  'aes-256-ctr': {
    nome: 'AES-256-CTR (Equilibrada / Padrão)',
    scryptN: 16384,
  },
  'cascade-aes256-chacha20': {
    nome: 'Cascata Dupla AES-256 + ChaCha20 (Pesada)',
    scryptN: 32768,
  },
  'pqc-mlkem1024-aes256': {
    nome: 'Pós-Quântica Híbrida (NIST ML-KEM-1024 + AES-256)',
    scryptN: 16384,
  },
  'pqc-mlkem1024-cascade': {
    nome: 'Pós-Quântica Extrema (ML-KEM-1024 + AES-256 + ChaCha20)',
    scryptN: 32768,
  },
};

const keyCache = new Map();
const pqcKeypairCache = new Map();
const ZERO_64 = new Uint8Array(64);

function normalizarAlg(alg) {
  return ALGORITMOS[alg] ? alg : 'aes-256-ctr';
}

function derivarMaterial(senha, saltHex, alg) {
  const s = String(senha || '');
  if (!s) throw Object.assign(new Error('Senha de criptografia não configurada em Configurações.'), { code: 'EPERM' });
  const a = normalizarAlg(alg);
  const ck = `${a}\0${s}\0${saltHex}`;
  let mat = keyCache.get(ck);
  if (!mat) {
    const N = ALGORITMOS[a].scryptN;
    // Compatibilidade total com arquivos antigos 'aes-256-ctr' (scrypt padrão N=16384, 32 bytes quando não precisa de 64)
    const len = (a === 'aes-256-ctr') ? 32 : 96;
    mat = crypto.scryptSync(s, Buffer.from(saltHex, 'hex'), len, { N, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
    if (keyCache.size > 150) keyCache.clear();
    keyCache.set(ck, mat);
  }
  return mat;
}

function obterParPosQuantico(kemSeed64, cacheKey) {
  let kp = pqcKeypairCache.get(cacheKey);
  if (!kp) {
    kp = ml_kem1024.keygen(new Uint8Array(kemSeed64));
    if (pqcKeypairCache.size > 50) pqcKeypairCache.clear();
    pqcKeypairCache.set(cacheKey, kp);
  }
  return kp;
}

function hkdfExpand64(ikm, saltHex, info) {
  return Buffer.from(crypto.hkdfSync('sha512', ikm, Buffer.from(saltHex, 'hex'), Buffer.from(info, 'utf8'), 64));
}

function verificador(keyBuf, saltHex, alg) {
  if (!alg || alg === 'aes-256-ctr') {
    return crypto.createHmac('sha256', keyBuf.subarray(0, 32)).update('teledisco-enc-v1:' + saltHex).digest('hex').slice(0, 16);
  }
  return crypto.createHmac('sha256', keyBuf.subarray(0, 32)).update(`teledisco-enc-v2:${alg}:${saltHex}`).digest('hex').slice(0, 16);
}

function _ksNome(keyBuf, saltHex, len) {
  const k = keyBuf.subarray(0, Math.min(32, keyBuf.length));
  const out = Buffer.alloc(Math.ceil(len / 32) * 32);
  for (let b = 0; b * 32 < len; b++) {
    const h = crypto.createHmac('sha256', k).update(`tdmrm-name:${saltHex}:${b}`).digest();
    h.copy(out, b * 32);
  }
  return out.subarray(0, len);
}

function cifrarNome(keyBuf, saltHex, nomeOriginal) {
  const raw = Buffer.from(String(nomeOriginal || 'arquivo'), 'utf8');
  const ks = _ksNome(keyBuf, saltHex, raw.length);
  for (let i = 0; i < raw.length; i++) raw[i] ^= ks[i];
  return raw.toString('hex');
}

function decifrarNome(keyBuf, saltHex, nomeHex) {
  if (!nomeHex) return null;
  try {
    const raw = Buffer.from(String(nomeHex), 'hex');
    const ks = _ksNome(keyBuf, saltHex, raw.length);
    for (let i = 0; i < raw.length; i++) raw[i] ^= ks[i];
    return raw.toString('utf8') || null;
  } catch { return null; }
}

const TRAILER_MAGIC = Buffer.from('TDMRM1', 'ascii');

/** Gera o rodapé auto-contido (anexado ao fim do .enc no Telegram, fora do range lido pelo WebDAV). */
function gerarTrailerCripto(meta, keyBuf, { origName, partIdx = 0, totalParts = 1, partOffset = 0 } = {}) {
  const obj = {
    v: 1,
    alg: meta.alg,
    salt: meta.salt,
    iv: meta.iv || undefined,
    nonce: meta.nonce || undefined,
    kemCt: meta.kemCt || undefined,
    check: meta.check,
    nameEnc: origName ? cifrarNome(keyBuf, meta.salt, origName) : undefined,
    partIdx,
    totalParts,
    partOffset,
  };
  const jsonBuf = Buffer.from(JSON.stringify(obj), 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(jsonBuf.length, 0);
  return Buffer.concat([jsonBuf, lenBuf, TRAILER_MAGIC]);
}

/** Lê o rodapé TDMRM1 do fim de um arquivo .enc local, se existir. Retorna { meta, cipherSize } ou null. */
function lerTrailerArquivoLocal(filePath) {
  const st = fs.statSync(filePath);
  if (st.size < 16) return null;
  const fd = fs.openSync(filePath, 'r');
  try {
    const tail = Buffer.alloc(10);
    fs.readSync(fd, tail, 0, 10, st.size - 10);
    if (!tail.subarray(4, 10).equals(TRAILER_MAGIC)) return null;
    const jsonLen = tail.readUInt32LE(0);
    if (jsonLen < 2 || jsonLen > 65536 || st.size < 10 + jsonLen) return null;
    const jsonBuf = Buffer.alloc(jsonLen);
    fs.readSync(fd, jsonBuf, 0, jsonLen, st.size - 10 - jsonLen);
    const meta = JSON.parse(jsonBuf.toString('utf8'));
    if (!meta || !meta.alg || !meta.salt) return null;
    return { meta, cipherSize: st.size - 10 - jsonLen };
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function novoMetaCripto(senha, algSolicitado) {
  const alg = normalizarAlg(algSolicitado);
  const salt = crypto.randomBytes(16).toString('hex');
  const iv = crypto.randomBytes(16).toString('hex');
  const nonce12 = crypto.randomBytes(12).toString('hex');
  const mat = derivarMaterial(senha, salt, alg);

  if (alg === 'aes-256-ctr') {
    const key = mat.subarray(0, 32);
    return { meta: { alg, salt, iv, check: verificador(key, salt, alg) }, key };
  }

  if (alg === 'aes-128-ctr') {
    const key = mat.subarray(0, 16);
    return { meta: { alg, salt, iv, check: verificador(mat, salt, alg) }, key };
  }

  if (alg === 'chacha20') {
    const key = mat.subarray(0, 32);
    return { meta: { alg, salt, nonce: nonce12, check: verificador(mat, salt, alg) }, key };
  }

  if (alg === 'cascade-aes256-chacha20') {
    const key = mat.subarray(0, 64); // 32B AES-256 + 32B ChaCha20
    return { meta: { alg, salt, iv, nonce: nonce12, check: verificador(mat, salt, alg) }, key };
  }

  // Pós-Quântica (NIST FIPS 203 ML-KEM-1024 Híbrida)
  const classicKey = mat.subarray(0, 32);
  const kemSeed = mat.subarray(32, 96); // 64 bytes para ML-KEM-1024 keygen
  const kp = obterParPosQuantico(kemSeed, `${alg}:${salt}:${classicKey.toString('hex').slice(0, 16)}`);
  const { cipherText, sharedSecret } = ml_kem1024.encapsulate(kp.publicKey);
  const hybridIkm = Buffer.concat([classicKey, Buffer.from(sharedSecret)]);
  const hybrid64 = hkdfExpand64(hybridIkm, salt, alg);
  const key = alg === 'pqc-mlkem1024-aes256' ? hybrid64.subarray(0, 32) : hybrid64;
  const meta = {
    alg,
    salt,
    iv,
    kemCt: Buffer.from(cipherText).toString('base64'),
    check: verificador(mat, salt, alg),
  };
  if (alg === 'pqc-mlkem1024-cascade') meta.nonce = nonce12;
  return { meta, key };
}

function validarChave(senha, enc) {
  const alg = normalizarAlg(enc && enc.alg);
  const mat = derivarMaterial(senha, enc.salt, alg);
  const chk = verificador(alg === 'aes-256-ctr' ? mat.subarray(0, 32) : mat, enc.salt, alg);
  if (enc.check && chk !== enc.check) {
    throw Object.assign(new Error('Senha de criptografia incorreta para abrir este arquivo.'), { code: 'EPERM' });
  }
  if (alg === 'aes-256-ctr') return mat.subarray(0, 32);
  if (alg === 'aes-128-ctr') return mat.subarray(0, 16);
  if (alg === 'chacha20') return mat.subarray(0, 32);
  if (alg === 'cascade-aes256-chacha20') return mat.subarray(0, 64);

  // Decapsulamento Pós-Quântico ML-KEM-1024
  if (!enc.kemCt) throw Object.assign(new Error('Metadados pós-quânticos ausentes no arquivo.'), { code: 'EINVAL' });
  const classicKey = mat.subarray(0, 32);
  const kemSeed = mat.subarray(32, 96);
  const kp = obterParPosQuantico(kemSeed, `${alg}:${enc.salt}:${classicKey.toString('hex').slice(0, 16)}`);
  const ctBuf = Buffer.from(enc.kemCt, 'base64');
  const sharedSecret = ml_kem1024.decapsulate(new Uint8Array(ctBuf), kp.secretKey);
  const hybrid64 = hkdfExpand64(Buffer.concat([classicKey, Buffer.from(sharedSecret)]), enc.salt, alg);
  return alg === 'pqc-mlkem1024-aes256' ? hybrid64.subarray(0, 32) : hybrid64;
}

function incrementarIV(ivBuf, blocks) {
  const out = Buffer.from(ivBuf);
  let carry = BigInt(blocks);
  for (let i = 15; i >= 0 && carry > 0n; i--) {
    const sum = BigInt(out[i]) + (carry & 0xffn);
    out[i] = Number(sum & 0xffn);
    carry = (carry >> 8n) + (sum >> 8n);
  }
  return out;
}

function criarStreamAES(aesAlg, keyBuf, ivHex, byteOffset = 0) {
  const off = Number(byteOffset) || 0;
  const blockIndex = BigInt(Math.floor(off / 16));
  const skip = off % 16;
  const counterIv = incrementarIV(Buffer.from(ivHex, 'hex'), blockIndex);
  const cipher = crypto.createCipheriv(aesAlg, keyBuf, counterIv);
  if (skip > 0) cipher.update(Buffer.alloc(skip));
  return cipher;
}

function criarStreamChaCha20(keyBuf, nonceHex, byteOffset = 0) {
  const keyU8 = new Uint8Array(keyBuf.buffer, keyBuf.byteOffset, 32);
  const nonceBuf = Buffer.from(nonceHex, 'hex');
  const nonceU8 = new Uint8Array(nonceBuf.buffer, nonceBuf.byteOffset, 12);
  const off = Number(byteOffset) || 0;
  let nextBlock = Math.floor(off / 64);
  const skip = off % 64;
  let ksLeft = null;
  if (skip > 0) {
    const ks = chacha20(keyU8, nonceU8, ZERO_64, undefined, nextBlock++);
    ksLeft = ks.subarray(skip);
  }
  return {
    update(chunk) {
      const inBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const len = inBuf.length;
      if (!len) return Buffer.alloc(0);
      const out = Buffer.allocUnsafe(len);
      let inOff = 0;

      if (ksLeft && ksLeft.length > 0) {
        const take = Math.min(ksLeft.length, len);
        for (let i = 0; i < take; i++) out[i] = inBuf[i] ^ ksLeft[i];
        ksLeft = take < ksLeft.length ? ksLeft.subarray(take) : null;
        inOff += take;
      }

      const rem = len - inOff;
      const fullBlocks = Math.floor(rem / 64);
      if (fullBlocks > 0) {
        const fullLen = fullBlocks * 64;
        const srcU8 = new Uint8Array(inBuf.buffer, inBuf.byteOffset + inOff, fullLen);
        const dstU8 = new Uint8Array(out.buffer, out.byteOffset + inOff, fullLen);
        chacha20(keyU8, nonceU8, srcU8, dstU8, nextBlock);
        nextBlock += fullBlocks;
        inOff += fullLen;
      }

      const tail = len - inOff;
      if (tail > 0) {
        const ks = chacha20(keyU8, nonceU8, ZERO_64, undefined, nextBlock++);
        for (let i = 0; i < tail; i++) out[inOff + i] = inBuf[inOff + i] ^ ks[i];
        ksLeft = ks.subarray(tail);
      }

      return out;
    },
  };
}

/**
 * Cria transform de criptografia/descriptografia em qualquer byteOffset.
 * Aceita (key, encMetaOuIvHex, byteOffset) mantendo retrocompatibilidade.
 */
function criarTransformCripto(key, encOrIvHex, byteOffset = 0) {
  const enc = typeof encOrIvHex === 'string' ? { alg: 'aes-256-ctr', iv: encOrIvHex } : encOrIvHex;
  const alg = normalizarAlg(enc && enc.alg);

  if (alg === 'aes-128-ctr') return criarStreamAES('aes-128-ctr', key.subarray(0, 16), enc.iv, byteOffset);
  if (alg === 'aes-256-ctr' || alg === 'pqc-mlkem1024-aes256') return criarStreamAES('aes-256-ctr', key.subarray(0, 32), enc.iv, byteOffset);
  if (alg === 'chacha20') return criarStreamChaCha20(key.subarray(0, 32), enc.nonce, byteOffset);

  // Cascatas Duplas (AES-256-CTR + ChaCha20-256)
  const aes = criarStreamAES('aes-256-ctr', key.subarray(0, 32), enc.iv, byteOffset);
  const cha = criarStreamChaCha20(key.subarray(32, 64), enc.nonce, byteOffset);
  return {
    update(chunk) {
      return cha.update(aes.update(chunk));
    },
  };
}

function deveCriptografar(filePath, cfg) {
  if (!cfg || !cfg.senha) return false;
  if (cfg.modo === 'tudo') return true;
  if (cfg.modo === 'pastas') {
    const kp = keyOf(filePath);
    const lista = String(cfg.pastas || '/Cofre').split(/[;,]/).map((s) => s.trim()).filter(Boolean);
    for (const item of lista) {
      const prefix = keyOf(norm(item.startsWith('/') ? item : '/' + item));
      if (prefix === '/') return true;
      if (kp === prefix || kp.startsWith(prefix + '/')) return true;
    }
  }
  return false;
}

/**
 * Descriptografa um ou mais arquivos .enc locais (ou partes .p001.enc, .p002.enc) para destDir usando apenas a senha
 * (lê o trailer TDMRM1 embutido ou usa um teledisco-indice.json opcional para arquivos antigos sem trailer).
 */
async function descriptografarArquivosLocais({ arquivos, senha, destDir, indicePath, onProgress }) {
  if (!arquivos || !arquivos.length) throw new Error('Selecione pelo menos um arquivo (.enc ou .parte001, .parte002...).');
  if (!destDir) throw new Error('Escolha a pasta onde salvar os arquivos recuperados.');
  fs.mkdirSync(destDir, { recursive: true });

  let nodesIndice = [];
  if (indicePath && fs.existsSync(indicePath)) {
    try {
      const idx = JSON.parse(fs.readFileSync(indicePath, 'utf8'));
      nodesIndice = (idx.nodes || []).filter((n) => n.type === 'file' && n.enc);
    } catch {
      throw new Error('O arquivo de índice selecionado não é um JSON válido.');
    }
  }

  // Analisa cada arquivo selecionado e agrupa partes de um mesmo arquivo grande (.enc ou .parte001 normais)
  const grupos = new Map();
  for (const arq of arquivos) {
    if (!fs.existsSync(arq)) throw new Error(`Arquivo não encontrado: ${arq}`);
    const tr = lerTrailerArquivoLocal(arq);
    if (tr) {
      if (!senha) throw new Error('Digite a senha de criptografia para abrir os arquivos .enc.');
      const gk = `${tr.meta.salt}:${tr.meta.iv || tr.meta.nonce || ''}`;
      if (!grupos.has(gk)) grupos.set(gk, { meta: tr.meta, partes: [] });
      grupos.get(gk).partes.push({
        file: arq,
        cipherSize: tr.cipherSize,
        partIdx: Number(tr.meta.partIdx) || 0,
        partOffset: Number(tr.meta.partOffset) || 0,
      });
    } else {
      const st = fs.statSync(arq);
      const base = path.basename(arq);
      // Parte normal sem criptografia (ex.: MeuVideo.mp4.parte001, .parte002)
      const mParte = base.match(/^(.+)\.parte(\d+)$/i);
      if (mParte) {
        const nomeOrig = mParte[1];
        const idxNum = parseInt(mParte[2], 10) || 1;
        const gk = `plain:${nomeOrig.toLowerCase()}`;
        if (!grupos.has(gk)) grupos.set(gk, { plain: true, origNameClaro: nomeOrig, partes: [] });
        grupos.get(gk).partes.push({ file: arq, cipherSize: st.size, partIdx: idxNum, partOffset: 0 });
        continue;
      }
      // Arquivo .enc antigo sem trailer: tenta localizar pelo tamanho no teledisco-indice.json
      let achou = null;
      if (senha) {
        for (const nd of nodesIndice) {
          if (nd.size === st.size || (nd.parts || []).some((pt) => pt.size === st.size)) {
            try {
              validarChave(senha, nd.enc);
              achou = nd;
              break;
            } catch {}
          }
        }
      }
      if (!achou) {
        throw new Error(`O arquivo "${base}" não tem cabeçalho embutido nem é ".parte001". Se for um .enc antigo, anexe o teledisco-indice.json e digite a senha.`);
      }
      const partIdx = (achou.parts || []).findIndex((pt) => pt.size === st.size);
      let partOffset = 0;
      for (let i = 0; i < Math.max(0, partIdx); i++) partOffset += achou.parts[i].size || 0;
      const gk = `idx:${achou.path}`;
      if (!grupos.has(gk)) grupos.set(gk, { meta: achou.enc, origNameClaro: path.posix.basename(achou.path), partes: [] });
      grupos.get(gk).partes.push({
        file: arq,
        cipherSize: st.size,
        partIdx: Math.max(0, partIdx),
        partOffset,
      });
    }
  }

  let bytesTotais = 0, bytesFeitos = 0;
  for (const g of grupos.values()) for (const p of g.partes) bytesTotais += p.cipherSize;

  const salvos = [];
  for (const g of grupos.values()) {
    g.partes.sort((a, b) => a.partIdx - b.partIdx);
    const key = g.plain ? null : validarChave(senha, g.meta);
    let nomeSaida = g.origNameClaro || (key ? decifrarNome(key, g.meta.salt, g.meta.nameEnc) : null);
    if (!nomeSaida) {
      nomeSaida = path.basename(g.partes[0].file).replace(/\.p\d{3}\.enc$/i, '').replace(/\.enc$/i, '') || 'arquivo_recuperado';
    }
    nomeSaida = nomeSaida.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim() || 'arquivo_recuperado';
    let outPath = path.join(destDir, nomeSaida);
    if (fs.existsSync(outPath)) {
      const ext = path.extname(nomeSaida);
      const base = nomeSaida.slice(0, nomeSaida.length - ext.length);
      for (let i = 2; fs.existsSync(outPath); i++) outPath = path.join(destDir, `${base} (${i})${ext}`);
    }

    const ws = fs.createWriteStream(outPath);
    try {
      let offsetEsperado = g.partes[0].partOffset || 0;
      let decipher = g.plain ? null : criarTransformCripto(key, g.meta, offsetEsperado);
      let posAtual = offsetEsperado;
      for (const pt of g.partes) {
        if (!g.plain && pt.partOffset && pt.partOffset !== posAtual) {
          decipher = criarTransformCripto(key, g.meta, pt.partOffset);
          posAtual = pt.partOffset;
        }
        if (pt.cipherSize > 0) {
          await new Promise((resolve, reject) => {
            const rs = fs.createReadStream(pt.file, { start: 0, end: pt.cipherSize - 1, highWaterMark: 1024 * 1024 });
            rs.on('error', reject);
            ws.on('error', reject);
            rs.on('data', (chunk) => {
              const plain = decipher ? decipher.update(chunk) : chunk;
              posAtual += chunk.length;
              bytesFeitos += chunk.length;
              if (onProgress) onProgress({ done: bytesFeitos, total: bytesTotais, atual: nomeSaida });
              if (!ws.write(plain)) {
                rs.pause();
                ws.once('drain', () => rs.resume());
              }
            });
            rs.on('end', resolve);
          });
        }
      }
      await new Promise((r, rej) => { ws.on('error', rej); ws.end(r); });
      salvos.push(outPath);
    } catch (e) {
      ws.destroy();
      try { fs.rmSync(outPath, { force: true }); } catch {}
      throw e;
    }
  }
  return { salvos, totalBytes: bytesTotais };
}

module.exports = {
  ALGORITMOS,
  TRAILER_MAGIC,
  normalizarAlg,
  novoMetaCripto,
  validarChave,
  criarTransformCripto,
  deveCriptografar,
  cifrarNome,
  decifrarNome,
  gerarTrailerCripto,
  lerTrailerArquivoLocal,
  descriptografarArquivosLocais,
};
