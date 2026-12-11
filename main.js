'use strict';
const { app, BrowserWindow, ipcMain, Tray, Menu, shell, safeStorage, nativeImage, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { Engine } = require('./src/engine');
const { verificarAtualizacao, baixarEInstalarAtualizacao } = require('./src/updater');
const { descriptografarArquivosLocais } = require('./src/cripto');
const { spawn, execFile } = require('child_process');
const { winfspInstalled } = require('./src/mount');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

// Versão portátil: guarda tudo ao lado do .exe se tiver PORTABLE_EXECUTABLE_DIR ou portable.flag
const exeDir = path.dirname(process.execPath);
const portableDir = process.env.PORTABLE_EXECUTABLE_DIR || (app.isPackaged && fs.existsSync(path.join(exeDir, 'portable.flag')) ? exeDir : null);
const installedDataDir = path.join(app.getPath('userData'), 'dados');
const dataDir = portableDir ? path.join(portableDir, 'TeleDisco-dados') : installedDataDir;
fs.mkdirSync(dataDir, { recursive: true });
const legacyDataDir = installedDataDir !== dataDir ? installedDataDir : null;
const configFile = path.join(dataDir, 'config.json');
const rclonePath = app.isPackaged ? path.join(process.resourcesPath, 'vendor', 'rclone.exe') : path.join(__dirname, 'vendor', 'rclone.exe');
const cloudflaredPath = app.isPackaged ? path.join(process.resourcesPath, 'vendor', 'cloudflared.exe') : path.join(__dirname, 'vendor', 'cloudflared.exe');
const iconPath = path.join(__dirname, 'assets', 'icon.ico');
const winfspMsi = app.isPackaged ? path.join(process.resourcesPath, 'vendor', 'winfsp.msi') : path.join(__dirname, 'vendor', 'winfsp.msi');

// ---------- Config com segredos cifrados (safeStorage / DPAPI do Windows) ----------
const SECRET_KEYS = ['apiHash', 'session', 'cryptoSenha'];
// Registro em arquivo (dados\registro.log) — ajuda a entender problemas sem precisar de console.
const arqRegistro = path.join(dataDir, 'registro.log');
function registrar(line) {
  try {
    const st = fs.statSync(arqRegistro);
    if (st.size > 1024 * 1024) fs.renameSync(arqRegistro, arqRegistro + '.1');
  } catch {}
  try { fs.appendFileSync(arqRegistro, line + '\r\n'); } catch {}
}

function loadConfig() {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') registrar('config.json ilegível: ' + e.message); }
  const cfg = { ...raw };
  registrar(`--- Iniciando v${app.getVersion()} (${app.isPackaged ? 'instalado' : 'dev'}) dados=${dataDir} cifra=${safeStorage.isEncryptionAvailable()}`);
  for (const k of SECRET_KEYS) {
    if (raw[k + 'Enc']) {
      try { cfg[k] = safeStorage.decryptString(Buffer.from(raw[k + 'Enc'], 'base64')); registrar(`${k}: lido (${cfg[k].length})`); }
      catch (e) { cfg[k] = ''; registrar(`${k}: NÃO consegui decifrar (pasta movida de outro PC/usuário?): ${e.message}`); }
      delete cfg[k + 'Enc'];
    } else registrar(`${k}: ${raw[k] ? 'em texto' : 'não salvo'}`);
  }
  return cfg;
}
function saveConfig(cfg) {
  const out = { ...cfg };
  for (const k of SECRET_KEYS) {
    if (out[k] && safeStorage.isEncryptionAvailable()) { out[k + 'Enc'] = safeStorage.encryptString(out[k]).toString('base64'); delete out[k]; }
  }
  const tmp = configFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2));
  fs.renameSync(tmp, configFile);
}

let win = null;
let tray = null;
let engine = null;
let quitting = false;
let config = {};
const caminhosPcSelecionadosParaPartilha = new Set();

function send(ch, data) { if (win && !win.isDestroyed()) win.webContents.send(ch, data); }

function createWindow() {
  win = new BrowserWindow({
    width: 1040, height: 700, minWidth: 760, minHeight: 540,
    backgroundColor: '#0e1621',
    title: 'TeleDisco MRM',
    icon: iconPath,
    autoHideMenuBar: true,
    show: !process.argv.includes('--oculto'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  if (process.env.TELEDISCO_SHOT && !app.isPackaged) { // teste: salva print da janela e fecha
    win.webContents.on('did-finish-load', () => setTimeout(async () => {
      fs.writeFileSync(process.env.TELEDISCO_SHOT, (await win.webContents.capturePage()).toPNG());
      quitting = true; app.exit(0);
    }, 2500));
  }
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (!config.trayHintShown && tray) {
      tray.displayBalloon({ title: 'TeleDisco MRM', content: 'Continua rodando aqui na bandeja. A unidade segue montada.', iconType: 'info' });
      config.trayHintShown = true; saveConfig(config);
    }
  });
}

function updateTray(state) {
  if (!tray) return;
  const m = state && state.mounted;
  tray.setToolTip(m ? `TeleDisco MRM — unidade ${m.letter}: montada` : 'TeleDisco MRM');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Abrir TeleDisco MRM', click: () => { win.show(); win.focus(); } },
    m ? { label: `Abrir unidade ${m.letter}:`, click: () => shell.openPath(`${m.letter}:\\`) } : { label: 'Montar unidade', enabled: state && state.status === 'conectado', click: () => doMount() },
    m ? { label: 'Desmontar', click: () => engine.unmount() } : { type: 'separator' },
    { type: 'separator' },
    { label: 'Sair', click: () => quitApp() },
  ]));
}

// ---------- WinFsp (vem junto no app): sem ele a unidade fica limitada a arquivos de 50 MB ----------
let instalandoWinfsp = null;
function instalarWinfsp() {
  if (winfspInstalled()) return Promise.resolve(true);
  if (!fs.existsSync(winfspMsi)) return Promise.resolve(false);
  if (instalandoWinfsp) return instalandoWinfsp;
  engine.log('Instalando o WinFsp (componente da unidade). Confirme a permissão do Windows...');
  instalandoWinfsp = new Promise((resolve) => {
    const p = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'msiexec.exe'), ['/i', winfspMsi, '/passive', '/norestart'], { windowsHide: false });
    p.on('error', () => resolve(-1));
    p.on('exit', (code) => resolve(code));
  }).then((code) => {
    const ok = winfspInstalled();
    engine.log(ok ? 'WinFsp instalado: unidade sem limite de tamanho.' : `O WinFsp não foi instalado (código ${code}). A unidade vai funcionar no modo limitado.`);
    instalandoWinfsp = null;
    engine._emit();
    return ok;
  });
  return instalandoWinfsp;
}

async function doMount(letter) {
  if (engine.mounter.letter) return engine.state();
  // primeira montagem sem WinFsp: instala sozinho (uma vez; depois só pelo botão)
  if (!winfspInstalled() && !config.winfspPerguntado) {
    config.winfspPerguntado = true; saveConfig(config);
    await instalarWinfsp();
  }
  try { return await engine.mount(letter); }
  catch (e) { engine.log('Erro ao montar:', e.message); throw e; }
}

async function quitApp() {
  const busy = engine && engine.server && [...engine.server.active.values()].some((a) => a.type === 'enviando' || a.type === 'recebendo');
  if (busy) {
    const r = await dialog.showMessageBox(win, { type: 'warning', buttons: ['Esperar', 'Sair mesmo assim'], defaultId: 0, cancelId: 0, title: 'Envio em andamento', message: 'Há arquivos sendo enviados ao Telegram. Se sair agora, eles serão reenviados na próxima vez que a unidade for montada.' });
    if (r.response === 0) return;
  }
  quitting = true;
  try { await engine.shutdown(); } catch {}
  app.quit();
}

app.whenReady().then(async () => {
  app.setAppUserModelId('mrm.teledisco');
  config = loadConfig();
  engine = new Engine({
    dataDir, legacyDataDir: legacyDataDir && legacyDataDir !== dataDir ? legacyDataDir : null, rclonePath, cloudflaredPath, config,
    saveConfig: (c) => { config = c; saveConfig(c); },
    log: (line) => { console.log(line); registrar(line); },
    onState: (s) => { send('estado', s); updateTray(s); },
    trashItem: (p) => shell.trashItem(p),
  });
  // depois de qualquer login (QR, telefone ou reconexão) monta a unidade sozinho
  engine.onLoggedIn = () => { if (config.autoMount !== false) doMount().then(() => engine.refreshLetters()).catch(() => {}); };
  createWindow();
  // Verificação silenciosa de atualização automática ao iniciar (ligada por padrão)
  setTimeout(async () => {
    if (config.autoUpdate === false || !app.isPackaged) return;
    try {
      const isPortable = fs.existsSync(path.join(path.dirname(process.execPath), 'portable.flag'));
      const info = await verificarAtualizacao({ currentVersion: app.getVersion(), isPortable, log: (m) => engine && engine.log(m) });
      if (info.hasUpdate && !isPortable && info.setupUrl) {
        await baixarEInstalarAtualizacao({
          setupUrl: info.setupUrl,
          latestTag: info.latestTag,
          log: (m) => engine && engine.log(m),
          onBeforeInstall: async () => { quitting = true; if (engine) await engine.shutdown().catch(() => {}); },
        });
        app.quit();
      }
    } catch {}
  }, 10000);
  tray = new Tray(nativeImage.createFromPath(iconPath));
  tray.on('click', () => { win.show(); win.focus(); });
  updateTray(engine.state());
  engine.refreshLetters();

  // reconecta sozinho e monta se estava configurado
  try {
    await engine.resume();
  } catch (e) { engine.log('Não reconectou:', e.message); }
  engine.refreshLetters();
});

app.on('second-instance', () => { if (win) { win.show(); win.focus(); } });
app.on('before-quit', (e) => { if (!quitting) { e.preventDefault(); quitApp(); } });

// ---------- IPC (só invoke; o renderer não tem Node) ----------
const wrap = (fn) => async (_e, ...args) => {
  try { return { ok: true, data: await fn(...args) }; }
  catch (e) { const m = traduz(e); if (engine) engine.log('Erro:', m); return { ok: false, error: m }; }
};
function traduz(e) {
  const m = e.errorMessage || e.message || String(e);
  const map = {
    PHONE_NUMBER_INVALID: 'Número de telefone inválido. Digite com DDD, ex.: +55 00 00000-0000',
    PHONE_CODE_INVALID: 'Código incorreto.',
    PHONE_CODE_EXPIRED: 'Código expirou. Peça outro.',
    PASSWORD_HASH_INVALID: 'Senha de verificação em duas etapas incorreta.',
    API_ID_INVALID: 'Esta cópia do TeleDisco está com a chave do app inválida. Baixe a versão mais nova.',
    FLOOD_WAIT: 'Muitas tentativas. Aguarde alguns minutos.',
    PHONE_NUMBER_BANNED: 'Esse número está banido pelo Telegram.',
  };
  for (const k of Object.keys(map)) if (m.includes(k)) return map[k];
  return m;
}

ipcMain.handle('estado', wrap(async () => engine.state()));
ipcMain.handle('enviarCodigo', wrap((phone) => engine.sendCode(phone)));
ipcMain.handle('entrar', wrap((code) => engine.signIn(code)));
ipcMain.handle('senha', wrap((pw) => engine.checkPassword(pw)));
ipcMain.handle('qrIniciar', wrap(() => { engine.startQr().catch((e) => send('erro', traduz(e))); return true; }));
ipcMain.handle('qrCancelar', wrap(() => engine.cancelQr()));
ipcMain.handle('pararReconexao', wrap(() => engine.pararReconexao()));
ipcMain.handle('limparPrevias', wrap(() => engine.limparPrevias()));
ipcMain.handle('limparCacheTemp', wrap(() => engine.limparCacheETemp(false)));
ipcMain.handle('montar', wrap((letter) => doMount(letter)));
ipcMain.handle('desmontar', wrap(() => engine.unmount()));
ipcMain.handle('instalarWinfsp', wrap(async () => {
  const ok = await instalarWinfsp();
  if (!ok) throw new Error('O WinFsp não foi instalado. Tente de novo e clique em "Sim" quando o Windows pedir permissão.');
  // estava no modo limitado: remonta no modo completo
  if (engine.mounter.letter && engine.mounter.mode !== 'rclone') { const L = engine.mounter.letter; await engine.unmount(); await doMount(L); }
  return true;
}));
ipcMain.handle('abrirUnidade', wrap(() => { if (engine.mounter.letter) shell.openPath(`${engine.mounter.letter}:\\`); }));
ipcMain.handle('letras', wrap(() => engine.refreshLetters()));
ipcMain.handle('backup', wrap(() => engine.backupNow()));
ipcMain.handle('conversas', wrap(() => engine.listarConversas()));
ipcMain.handle('salvarSync', wrap((o) => engine.salvarSync(o)));
ipcMain.handle('sincronizar', wrap(() => { engine.sincronizar(false).catch((e) => send('erro', traduz(e))); return true; }));
ipcMain.handle('cancelarSync', wrap(() => engine.cancelarSync()));
ipcMain.handle('buscarMudancas', wrap(() => engine.buscarMudancas()));
ipcMain.handle('reativarPasta', wrap((k) => engine.reativarPasta(k)));
ipcMain.handle('migrarPastasSupergrupo', wrap((apagarAntigos) => engine.migrarPastasParaSupergrupo(!!apagarAntigos)));
ipcMain.handle('sair', wrap(async () => { await engine.logout(); }));
ipcMain.handle('abrirDados', wrap(() => shell.openPath(dataDir)));
ipcMain.handle('escolherPasta', wrap(async (atual) => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Escolher pasta',
    defaultPath: atual && fs.existsSync(atual) ? atual : dataDir,
    properties: ['openDirectory', 'createDirectory'],
  });
  return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
}));
ipcMain.handle('exportarGuiaRecuperacao', wrap(async () => {
  const r = await dialog.showSaveDialog(win, {
    title: 'Salvar guia de recuperação de criptografia',
    defaultPath: path.join(app.getPath('desktop'), 'Guia-Recuperacao-TeleDisco-MRM.txt'),
    filters: [{ name: 'Texto', extensions: ['txt'] }],
  });
  if (r.canceled || !r.filePath) return null;
  const guia = [
    '====================================================================',
    '  GUIA DE RECUPERAÇÃO DE ARQUIVOS CRIPTOGRAFADOS — TeleDisco MRM',
    '====================================================================',
    '',
    'Se o TeleDisco MRM for descontinuado ou você quiser recuperar seus',
    'arquivos manualmente usando apenas o Telegram e sua senha:',
    '',
    '1. O QUE VOCÊ PRECISA:',
    '   - Sua senha de criptografia (guarde em Bitwarden, KeePassXC ou cofre).',
    '   - O arquivo "teledisco-indice.json" (fica FIXADO no seu canal principal',
    '     do Telegram; ele contém o nome original e o campo "enc" de cada arquivo).',
    '   - Os arquivos .enc baixados do canal (se um arquivo tiver várias partes',
    '     .p001.enc, .p002.enc..., junte-as na ordem antes de descriptografar).',
    '',
    '2. PROGRAMAS RECOMENDADOS PARA DESCRIPTOGRAFAR:',
    '   - OpenSSL (Windows/Linux/Mac) ou CyberChef (navegador offline):',
    '     Compatíveis diretamente com AES-128-CTR e AES-256-CTR.',
    '   - Node.js (https://nodejs.org) + src/cripto.js:',
    '     Compatível com TODOS os 6 algoritmos (AES-128-CTR, ChaCha20-256,',
    '     AES-256-CTR, Cascata Dupla e Pós-Quântica NIST ML-KEM-1024).',
    '',
    '3. PARÂMETROS TÉCNICOS EXATOS (PADRÕES ABERTOS):',
    '   - KDF (derivação da senha): scrypt(senha, Buffer.from(enc.salt, "hex"), len, { N, r: 8, p: 1 })',
    '     * aes-128-ctr:             N=4096,  len=96 (chave = bytes 0..16), IV = enc.iv',
    '     * chacha20:                N=8192,  len=96 (chave = bytes 0..32), Nonce12 = enc.nonce (RFC 8439)',
    '     * aes-256-ctr:             N=16384, len=32 (chave = bytes 0..32), IV = enc.iv',
    '     * cascade-aes256-chacha20: N=32768, len=96 (AES-256 bytes 0..32 + ChaCha20 bytes 32..64)',
    '     * pqc-mlkem1024-aes256:    N=16384, len=96 -> classicKey=0..32, kemSeed=32..96;',
    '                                ML-KEM-1024 (FIPS 203) decapsulate(enc.kemCt) -> sharedSecret;',
    '                                HKDF-SHA512(classicKey || sharedSecret, enc.salt, enc.alg, 64) -> AES-256 (0..32)',
    '     * pqc-mlkem1024-cascade:   N=32768, igual acima -> AES-256 (0..32) + ChaCha20 (32..64)',
    '',
    '4. EXEMPLO RÁPIDO COM OPENSSL (para arquivos AES-256-CTR):',
    '   Depois de derivar a chave hexadecimal (K) via scrypt(senha, salt):',
    '   openssl enc -d -aes-256-ctr -K <CHAVE_HEX> -iv <ENC_IV_HEX> -in arquivo.enc -out arquivo_original.ext',
    '',
    '====================================================================',
  ].join('\r\n');
  fs.writeFileSync(r.filePath, guia, 'utf8');
  return r.filePath;
}));
ipcMain.handle('listarArquivosCripto', wrap((o) => engine.listarArquivosCripto(o)));
ipcMain.handle('explorarPastaCripto', wrap((o) => engine.explorarPastaCripto(o)));
ipcMain.handle('converterCriptoArquivo', wrap((filePath, criptografar) => engine.converterCriptoArquivo(filePath, !!criptografar)));
ipcMain.handle('converterPastaCripto', wrap((dirPath, criptografar) => engine.converterPastaCripto(dirPath, !!criptografar)));
ipcMain.handle('cancelarCriptoJob', wrap(() => engine.cancelarCriptoJob()));
ipcMain.handle('baixarParaPc', wrap(async (alvoPath) => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Escolher pasta do PC para salvar o download',
    defaultPath: app.getPath('downloads'),
    properties: ['openDirectory', 'createDirectory'],
  });
  if (r.canceled || !r.filePaths.length) return null;
  return engine.baixarParaPc(alvoPath, r.filePaths[0]);
}));
ipcMain.handle('cancelarDownloadDireto', wrap(() => engine.cancelarDownloadDireto()));

ipcMain.handle('listarPastasTeleDisco', wrap(() => engine.listarPastasTeleDisco()));
ipcMain.handle('criarPastaTeleDisco', wrap((caminho) => engine.criarPastaTeleDisco(caminho)));
ipcMain.handle('apagarPastaTeleDisco', wrap((caminho, apagarNoTelegram) => engine.apagarPastaTeleDisco(caminho, !!apagarNoTelegram)));
ipcMain.handle('pastaSyncAdicionar', wrap((o) => engine.pastaSync.adicionarRegra(o)));
ipcMain.handle('pastaSyncAtualizar', wrap((id, patch) => engine.pastaSync.atualizarRegra(id, patch)));
ipcMain.handle('pastaSyncRemover', wrap((id) => engine.pastaSync.removerRegra(id)));
ipcMain.handle('pastaSyncSetAtivo', wrap((ativo) => engine.pastaSync.setAtivo(!!ativo)));
ipcMain.handle('pastaSyncVerificar', wrap((id) => engine.pastaSync.verificarAgora(id, true)));
ipcMain.handle('pastaSyncRestaurar', wrap((id, apenasFaltantes) => engine.pastaSync.restaurarParaPc(id, apenasFaltantes !== false)));
ipcMain.handle('pastaSyncListarVersoes', wrap((id) => engine.pastaSync.listarVersoesRegra(id)));
ipcMain.handle('pastaSyncRestaurarVersao', wrap((filePath, versionId, ruleId) => engine.pastaSync.restaurarVersao(filePath, versionId, ruleId)));
ipcMain.handle('pastaSyncRemoverVersao', wrap((filePath, versionId) => engine.pastaSync.removerVersao(filePath, versionId)));
ipcMain.handle('pastaSyncLimparVersoes', wrap((id) => engine.pastaSync.limparVersoesRegra(id)));

ipcMain.handle('driveListar', wrap((o) => engine.listarDrive(o)));
ipcMain.handle('driveUpload', wrap((pasta, caminhos) => engine.driveUploadArquivos(pasta, caminhos)));
ipcMain.handle('driveCancelarUpload', wrap(() => engine.cancelarDriveJob()));
ipcMain.handle('driveRenomear', wrap((antigo, novoNome) => engine.driveRenomear(antigo, novoNome)));
ipcMain.handle('driveMover', wrap((origem, destPasta) => engine.driveMover(origem, destPasta)));
ipcMain.handle('driveApagarArquivo', wrap((caminho) => engine.driveApagarArquivo(caminho)));
ipcMain.handle('driveEscolherArquivos', wrap(async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Escolher arquivos para enviar ao Meu Drive',
    properties: ['openFile', 'multiSelections'],
  });
  return r.canceled ? [] : r.filePaths;
}));
ipcMain.handle('driveEscolherPastaUpload', wrap(async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Escolher pasta do PC para enviar ao Meu Drive',
    properties: ['openDirectory'],
  });
  return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
}));
ipcMain.handle('conectarSteamToolkit', wrap(async (remoteDir) => {
  const r = await engine.bridge.conectarSteamToolkit(remoteDir);
  if (r && r.needInstall && r.githubUrl) shell.openExternal(r.githubUrl);
  return r;
}));
ipcMain.handle('verificarAtualizacao', wrap(async (instalarAgora) => {
  const isPortable = fs.existsSync(path.join(path.dirname(process.execPath), 'portable.flag'));
  const info = await verificarAtualizacao({ currentVersion: app.getVersion(), isPortable, log: (m) => engine && engine.log(m) });
  if (info.hasUpdate && instalarAgora) {
    if (!isPortable && info.setupUrl) {
      await baixarEInstalarAtualizacao({
        setupUrl: info.setupUrl,
        latestTag: info.latestTag,
        log: (m) => engine && engine.log(m),
        onBeforeInstall: async () => { quitting = true; if (engine) await engine.shutdown().catch(() => {}); },
      });
      setTimeout(() => app.quit(), 400);
      return { ...info, installing: true };
    }
    shell.openExternal(info.releaseUrl);
    return { ...info, openedRelease: true };
  }
  return info;
}));

ipcMain.handle('criarPartilha', wrap(async (o) => {
  if (o && o.origem === 'pc') {
    const caminho = path.resolve(String(o.path || ''));
    if (!caminhosPcSelecionadosParaPartilha.has(caminho)) {
      throw new Error('Escolha o arquivo ou a pasta do PC pelos botões de seleção.');
    }
    const partilha = await engine.partilha.criarPartilha(o);
    caminhosPcSelecionadosParaPartilha.delete(caminho);
    return partilha;
  }
  return engine.partilha.criarPartilha(o);
}));
ipcMain.handle('escolherArquivoPartilha', wrap(async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Escolher arquivo para partilhar',
    defaultPath: app.getPath('documents'),
    properties: ['openFile'],
  });
  if (r.canceled || !r.filePaths.length) return null;
  caminhosPcSelecionadosParaPartilha.add(path.resolve(r.filePaths[0]));
  return r.filePaths[0];
}));
ipcMain.handle('escolherPastaPartilha', wrap(async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Escolher pasta para partilhar',
    defaultPath: app.getPath('documents'),
    properties: ['openDirectory'],
  });
  if (r.canceled || !r.filePaths.length) return null;
  caminhosPcSelecionadosParaPartilha.add(path.resolve(r.filePaths[0]));
  return r.filePaths[0];
}));
ipcMain.handle('revogarPartilha', wrap((id) => engine.partilha.revogar(id)));
ipcMain.handle('receberPasse', wrap((o) => {
  const pastaPadrao = path.join(app.getPath('downloads'), 'TeleDisco-Partilhas');
  return engine.partilha.receberPasse({ ...o, pastaLocal: o.pastaLocal || pastaPadrao });
}));
ipcMain.handle('salvarArquivoTdShare', wrap(async ({ nome, codigo }) => {
  const safe = String(nome || 'partilha').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  const r = await dialog.showSaveDialog(win, {
    title: 'Salvar Passe de Partilha (.tdshare)',
    defaultPath: path.join(app.getPath('desktop'), `${safe}.tdshare`),
    filters: [{ name: 'Passe TeleDisco (.tdshare)', extensions: ['tdshare'] }],
  });
  if (r.canceled || !r.filePath) return null;
  fs.writeFileSync(r.filePath, String(codigo || ''), 'utf8');
  return r.filePath;
}));
ipcMain.handle('abrirArquivoTdShare', wrap(async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Abrir Passe de Partilha (.tdshare)',
    defaultPath: app.getPath('downloads'),
    properties: ['openFile'],
    filters: [{ name: 'Passe TeleDisco (.tdshare)', extensions: ['tdshare', 'txt'] }, { name: 'Todos', extensions: ['*'] }],
  });
  if (r.canceled || !r.filePaths.length) return null;
  return { path: r.filePaths[0], codigo: fs.readFileSync(r.filePaths[0], 'utf8').trim() };
}));

ipcMain.handle('escolherArquivosEnc', wrap(async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Selecionar arquivos criptografados (.enc)',
    defaultPath: app.getPath('downloads'),
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Arquivos TeleDisco (.enc / .parte*)', extensions: ['*'] },
    ],
  });
  if (r.canceled || !r.filePaths.length) return null;
  return r.filePaths.map((p) => {
    let size = 0;
    try { size = fs.statSync(p).size; } catch {}
    return { path: p, name: path.basename(p), size };
  });
}));

ipcMain.handle('escolherIndiceJson', wrap(async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Selecionar teledisco-indice.json (opcional para arquivos antigos)',
    defaultPath: app.getPath('downloads'),
    properties: ['openFile'],
    filters: [{ name: 'Índice JSON', extensions: ['json'] }],
  });
  return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
}));

ipcMain.handle('descriptografarLocal', wrap(async ({ arquivos, senha, destDir, indicePath }) => {
  const destino = destDir && String(destDir).trim() ? String(destDir).trim() : path.join(app.getPath('downloads'), 'TeleDisco-Descriptografados');
  let ultimoEnvio = 0;
  const res = await descriptografarArquivosLocais({
    arquivos,
    senha,
    destDir: destino,
    indicePath,
    onProgress: (p) => {
      if (Date.now() - ultimoEnvio > 120) {
        ultimoEnvio = Date.now();
        send('progressoDescripto', p);
      }
    },
  });
  send('progressoDescripto', { done: res.totalBytes, total: res.totalBytes, concluido: true });
  return { ...res, destDir: destino };
}));

ipcMain.handle('abrirPastaLocal', wrap((p) => { if (p && fs.existsSync(p)) shell.openPath(p); }));

ipcMain.handle('exportarDescriptografadorHtml', wrap(async () => {
  const srcHtml = path.join(__dirname, 'assets', 'descriptografador-offline.html');
  if (!fs.existsSync(srcHtml)) throw new Error('Arquivo do descriptografador offline não encontrado.');
  const r = await dialog.showSaveDialog(win, {
    title: 'Salvar Descriptografador Portátil (.html offline)',
    defaultPath: path.join(app.getPath('desktop'), 'Descriptografador-TeleDisco-MRM.html'),
    filters: [{ name: 'Página HTML Offline', extensions: ['html'] }],
  });
  if (r.canceled || !r.filePath) return null;
  fs.copyFileSync(srcHtml, r.filePath);
  return r.filePath;
}));

function autoStartTarget() {
  return process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
}
function getAutoStart() {
  try {
    const res = app.getLoginItemSettings({ path: autoStartTarget(), args: ['--oculto'] });
    if (res && res.openAtLogin) return true;
  } catch {}
  return !!config.autoStart;
}
function setAutoStart(enabled) {
  const on = !!enabled;
  config.autoStart = on;
  const target = autoStartTarget();
  try { app.setLoginItemSettings({ openAtLogin: on, path: target, args: ['--oculto'] }); } catch {}
  if (!on) {
    // Remove também eventual chave antiga do Registro para não iniciar por engano
    execFile('reg.exe', ['delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'TeleDisco MRM', '/f'], { windowsHide: true }, () => {});
  }
}

ipcMain.handle('opcoes', wrap(() => ({
  autoMount: config.autoMount !== false,
  autoStart: getAutoStart(),
  autoUpdate: config.autoUpdate !== false,
  appVersion: app.getVersion(),
  letter: config.letter || 'T',
  cacheSizeGB: config.cacheSizeGB || 10,
  tempMaxGB: config.tempMaxGB || 5,
  ramUploadKB: Number(config.ramUploadKB) || 131072,
  downloadParallel: Number(config.downloadParallel) || 8,
  vfsCacheMode: config.vfsCacheMode === 'full' ? 'full' : 'writes',
  cacheDirCustom: config.cacheDirCustom || '',
  tempDirCustom: config.tempDirCustom || '',
  cacheDirPadrao: path.join(dataDir, 'cache'),
  tempDirPadrao: path.join(dataDir, 'temp'),
  miniaturas: config.miniaturas !== false,
  previas: config.previas !== false,
  usarTemp: config.usarTemp !== false,
  modoPastas: config.modoPastas || 'canais',
  limpezaAutoHoras: Number(config.limpezaAutoHoras) || 0,
  cryptoModo: config.cryptoModo || 'desligada',
  cryptoAlg: config.cryptoAlg || 'aes-256-ctr',
  cryptoPastas: config.cryptoPastas || '/Cofre',
  cryptoTemSenha: !!config.cryptoSenha,
  volumeLabel: config.volumeLabel || 'TeleDisco MRM',
  portable: !!portableDir,
})));
ipcMain.handle('salvarOpcoes', wrap((o) => {
  if ('autoMount' in o) config.autoMount = !!o.autoMount;
  if ('autoUpdate' in o) config.autoUpdate = !!o.autoUpdate;
  if ('cacheSizeGB' in o) engine.setCacheSize(o.cacheSizeGB);
  if ('tempMaxGB' in o) engine.setTempMaxGB(o.tempMaxGB);
  if ('ramUploadKB' in o) engine.setRamUploadKB(o.ramUploadKB);
  if ('downloadParallel' in o) engine.setDownloadParallel(o.downloadParallel);
  if ('vfsCacheMode' in o) engine.setVfsCacheMode(o.vfsCacheMode);
  if ('cacheDirCustom' in o || 'tempDirCustom' in o) engine.setPastasCustom({ cacheDirCustom: o.cacheDirCustom, tempDirCustom: o.tempDirCustom });
  if ('miniaturas' in o) engine.setMiniaturas(o.miniaturas);
  if ('previas' in o) engine.setPrevias(o.previas);
  if ('usarTemp' in o) engine.setUsarTemp(o.usarTemp);
  if ('modoPastas' in o) engine.setModoPastas(o.modoPastas);
  if ('limpezaAutoHoras' in o) engine.setLimpezaAutoHoras(o.limpezaAutoHoras);
  if ('cryptoModo' in o || 'cryptoAlg' in o || 'cryptoPastas' in o || 'cryptoSenha' in o) {
    if (o.cryptoModo && o.cryptoModo !== 'desligada' && !config.cryptoSenha && !String(o.cryptoSenha || '').trim()) {
      throw new Error('Defina uma senha de criptografia antes de ativar a criptografia.');
    }
    engine.setCripto({ modo: o.cryptoModo, alg: o.cryptoAlg, pastas: o.cryptoPastas, senha: o.cryptoSenha });
  }
  if ('volumeLabel' in o) {
    const label = String(o.volumeLabel || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '').trim().slice(0, 32) || 'TeleDisco MRM';
    config.volumeLabel = label;
    if (engine && engine.config) engine.config.volumeLabel = label;
  }
  if ('letter' in o && o.letter) {
    const L = String(o.letter).replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1);
    if (L) config.letter = L;
  }
  if ('autoStart' in o) setAutoStart(o.autoStart);
  saveConfig(config);
  if (engine) engine._emit();
  return true;
}));
