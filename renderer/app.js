// Interface do TeleDisco MRM (sem Node: só window.api via preload)
const $ = (id) => document.getElementById(id);
const api = window.api;
let estado = null;
let telaAtual = 'unidade';
let aba = 'qr';
let qrPedido = false;

const fmt = (b) => {
  if (!b) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(Math.floor(Math.log(b) / Math.log(1024)), u.length - 1);
  return (b / 1024 ** i).toFixed(i ? 1 : 0).replace('.', ',') + ' ' + u[i];
};

function toast(msg, erro) {
  const t = $('toast');
  t.textContent = msg; t.className = 'toast' + (erro ? ' erro' : '');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('oculto'), erro ? 7000 : 3500);
}

async function chamar(botao, fn, ...args) {
  if (botao) botao.disabled = true;
  const erroEl = botao && botao.closest('.cartao') ? botao.closest('.cartao').querySelector('.erro-inline') : null;
  if (erroEl) erroEl.classList.add('oculto');
  try {
    const r = await api[fn](...args);
    if (!r.ok) { toast(r.error, true); if (erroEl) { erroEl.textContent = r.error; erroEl.classList.remove('oculto'); } return null; }
    return r.data === undefined ? true : r.data;
  } finally { if (botao) botao.disabled = false; }
}

function mostrar(id) {
  for (const s of document.querySelectorAll('.tela')) s.classList.toggle('oculto', s.id !== id);
}

function render(s) {
  estado = s;
  const logado = s.status === 'conectado' || s.status === 'montado';
  document.querySelector('nav').classList.remove('oculto');
  document.querySelectorAll('nav .nav:not(.nav-sempre)').forEach((b) => b.classList.toggle('oculto', !logado));
  $('usuario').innerHTML = s.user ? `Conectado como<br><b></b>` : '';
  if (s.user) $('usuario').querySelector('b').textContent = s.user.name || s.user.phone;

  $('semChave').classList.toggle('oculto', !!s.hasApi);
  if (!logado) {
    if (telaAtual === 'descripto') {
      mostrar('telaDescripto');
    } else {
      mostrar('telaLogin');
      const reconectando = s.status === 'reconectando';
      $('passoReconectando').classList.toggle('oculto', !reconectando);
      $('dicaReconectando').textContent = s.semRede ? 'Sem internet ou o Telegram não respondeu. Tentando de novo sozinho... (o login continua salvo)' : 'Usando o login salvo. Não precisa escanear de novo.';
      const inicio = s.status === 'desconectado' || s.status === 'aguardando-qr';
      $('abas').classList.toggle('oculto', !inicio);
      $('passoQr').classList.toggle('oculto', !(inicio && aba === 'qr'));
      $('passoTel').classList.toggle('oculto', !(inicio && aba === 'tel'));
      $('passoCod').classList.toggle('oculto', s.status !== 'aguardando-codigo');
      $('passoSenha').classList.toggle('oculto', s.status !== 'aguardando-senha');
      document.querySelectorAll('.aba').forEach((x) => x.classList.toggle('ativo', x.dataset.aba === aba));
      if (s.qr) { $('qrImg').src = s.qr.dataUrl; $('qrCarregando').classList.add('oculto'); }
      else { $('qrImg').removeAttribute('src'); $('qrCarregando').classList.remove('oculto'); }
      if (s.hasApi && aba === 'qr' && s.status === 'desconectado' && !qrPedido) { qrPedido = true; api.qrIniciar(); }
      if (s.status === 'aguardando-qr') qrPedido = true;
    }
  } else {
    qrPedido = false;
    mostrar({ unidade: 'telaUnidade', drive: 'telaDrive', sync: 'telaSync', pastaSync: 'telaPastaSync', partilha: 'telaPartilha', cripto: 'telaCripto', descripto: 'telaDescripto', opcoes: 'telaOpcoes', registro: 'telaRegistro' }[telaAtual] || 'telaUnidade');
    renderSync(s.sync);
    renderPastaSync(s.pastaSync);
    renderBridge(s.bridge);
    renderDriveJob(s.driveJob);
    renderCriptoJob(s.criptoJob);
    renderPartilha(s.partilha);
  }

  // painel da unidade
  const m = s.mounted;
  $('disco').classList.toggle('montado', !!m);
  const volLabel = (s.volumeLabel || 'TeleDisco MRM');
  $('discoTitulo').textContent = m ? `${volLabel} (${m.letter}:)` : volLabel;
  $('discoSub').textContent = m ? 'Montado — abra pelo Explorador de Arquivos como um HD comum' : (logado ? 'Pronto para montar' : 'Desconectado');
  $('discoUso').textContent = `${fmt(s.stats.bytes)} usados · espaço ilimitado`;
  $('btMontar').classList.toggle('oculto', !!m);
  $('btAbrir').classList.toggle('oculto', !m);
  $('btDesmontar').classList.toggle('oculto', !m);
  if ($('btDesmontarOpc')) $('btDesmontarOpc').classList.toggle('oculto', !m);
  if ($('btMontarOpc')) $('btMontarOpc').classList.toggle('oculto', !!m || !logado);
  if ($('dicaLetraOpc')) {
    $('dicaLetraOpc').textContent = m
      ? `Unidade montada em ${m.letter}: — desmontar antes para trocar a letra.`
      : 'Só é possível trocar a letra se a unidade estiver desmontada.';
    $('dicaLetraOpc').style.color = m ? '#f5c344' : '';
  }
  $('letra').disabled = !!m;
  const sel = $('letra');
  const letras = [...new Set([...(m ? [m.letter] : []), ...s.freeLetters])].sort();
  const atual = m ? m.letter : (sel.value || s.letter);
  if (sel.dataset.l !== letras.join()) {
    sel.innerHTML = letras.map((L) => `<option value="${L}">${L}:</option>`).join('');
    sel.dataset.l = letras.join();
  }
  sel.value = letras.includes(atual) ? atual : (letras.includes(s.letter) ? s.letter : letras[letras.length - 1] || '');
  $('nArq').textContent = s.stats.files.toLocaleString('pt-BR');
  $('nPastas').textContent = s.stats.dirs.toLocaleString('pt-BR');
  $('nUso').textContent = fmt(s.stats.bytes);
  $('nModo').textContent = m ? (m.mode === 'rclone' ? 'Completo' : 'Nativo') : '—';
  $('avisoWinfsp').classList.toggle('oculto', s.winfsp);
  if (s.channel) $('nomeCanal').textContent = s.channel.title;
  const mi = s.miniaturas;
  $('infoMiniaturas').textContent = !mi || !mi.ligado ? 'Desligado.' : !s.mounted ? 'Começa quando a unidade estiver montada.'
    : mi.total ? `${mi.feitos.toLocaleString('pt-BR')} de ${mi.total.toLocaleString('pt-BR')} prontos${mi.rodando ? ' — preparando...' : mi.feitos >= mi.total ? ' ✓' : ''}` : (mi.ativo ? 'Começando...' : '');
  $('infoPrevias').textContent = s.previasAtivo === false ? 'Desativado.' : (s.previas ? `Em uso: ${fmt(s.previas.bytes)} (${s.previas.arquivos.toLocaleString('pt-BR')} prévias)` : '');
  if ($('infoCacheTemp')) {
    const ct = s.cacheTemp;
    $('infoCacheTemp').textContent = ct ? `Em uso agora: ${fmt(ct.bytes)} (${ct.arquivos.toLocaleString('pt-BR')} arquivos)${ct.ultimaLimpeza ? ' · Última limpeza: ' + quando(ct.ultimaLimpeza) : ''}` : '';
  }

  const at = $('atividade');
  if (!s.activity.length) at.innerHTML = '<p class="vazio">Nenhuma transferência agora.</p>';
  else {
    at.innerHTML = '';
    for (const a of s.activity) {
      const pct = a.total ? Math.min(100, (a.done / a.total) * 100) : 0;
      const el = document.createElement('div');
      el.className = 'item';
      el.innerHTML = `<span class="tipo"></span><span class="nome"></span><span></span><div class="barra"><i style="width:${pct.toFixed(1)}%"></i></div>`;
      el.children[0].textContent = a.type;
      el.children[1].textContent = a.name;
      const partes = [a.total ? `${fmt(a.done)} / ${fmt(a.total)} (${pct.toFixed(0)}%)` : fmt(a.done)];
      if (a.speed > 0) partes.push(`${fmt(a.speed)}/s`);
      if (a.etaSec !== null && a.etaSec !== undefined) {
        const s = a.etaSec;
        const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), seg = s % 60;
        partes.push(h ? `~${h}h ${m}m` : m ? `~${m}m ${seg}s` : `~${seg}s`);
      }
      el.children[2].textContent = partes.join(' · ');
      at.appendChild(el);
    }
  }
  const log = $('log');
  const fim = log.scrollTop + log.clientHeight >= log.scrollHeight - 10;
  log.textContent = s.log.join('\n');
  if (fim) log.scrollTop = log.scrollHeight;
}

// ---------- eventos ----------
document.querySelectorAll('.nav').forEach((b) => b.addEventListener('click', async () => {
  document.querySelectorAll('.nav').forEach((x) => x.classList.toggle('ativo', x === b));
  telaAtual = b.dataset.tela;
  if (telaAtual === 'opcoes') carregarOpcoes();
  if (telaAtual === 'drive') carregarDrive();
  if (telaAtual === 'sync' && !conversas) carregarConversas();
  if (telaAtual === 'pastaSync' && $('boxExploradorPastaSync') && !$('boxExploradorPastaSync').classList.contains('oculto')) carregarExploradorPastaSync();
  if (telaAtual === 'cripto') carregarArquivosCripto();
  if (telaAtual === 'partilha') carregarSeletorPartilha();
  if (estado) render(estado);
}));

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
    if (resto.length !== 10 && resto.length !== 11) return null;
  }
  if (d.length < 8) return null;
  return '+' + d;
}

const previa = () => { const v = $('tel').value.trim(); const n = normalizaTelefone(v); $('telPrevia').textContent = v ? (n ? 'O código vai para: ' + n : 'Número incompleto: digite DDD + número.') : ''; };
$('tel').addEventListener('input', previa);
document.querySelectorAll('.aba').forEach((b) => b.addEventListener('click', () => {
  aba = b.dataset.aba;
  document.querySelectorAll('.aba').forEach((x) => x.classList.toggle('ativo', x === b));
  if (aba === 'tel') { api.qrCancelar(); setTimeout(() => $('tel').focus(), 50); }
  else qrPedido = false; // volta a gerar o QR
  if (estado) render(estado);
}));
api.aoErro((m) => { toast(m, true); qrPedido = aba === 'qr'; setTimeout(() => { qrPedido = false; if (estado) render(estado); }, 5000); });
$('btCodigo').onclick = async () => {
  const r = await chamar($('btCodigo'), 'enviarCodigo', $('tel').value);
  if (r) { $('dicaCod').textContent = r.viaApp ? 'O código chegou no app do Telegram (conversa "Telegram").' : 'O código foi enviado por SMS.'; setTimeout(() => $('cod').focus(), 50); }
};
$('btVoltarTel').onclick = () => { aba = 'tel'; render({ ...estado, status: 'desconectado' }); };
$('btEntrar').onclick = async () => {
  const r = await chamar($('btEntrar'), 'entrar', $('cod').value);
  if (r && !r.needPassword) toast('Conectado! Montando a unidade...');
  if (r && r.needPassword) setTimeout(() => $('senha').focus(), 50);
};
$('btSenha').onclick = async () => {
  const r = await chamar($('btSenha'), 'senha', $('senha').value);
  $('senha').value = '';
  if (r) toast('Conectado! Montando a unidade...');
};
for (const [inp, bt] of [['tel', 'btCodigo'], ['cod', 'btEntrar'], ['senha', 'btSenha']]) {
  $(inp).addEventListener('keydown', (e) => { if (e.key === 'Enter') $(bt).click(); });
}

$('btMontar').onclick = async () => {
  toast('Montando a unidade...');
  if (await chamar($('btMontar'), 'montar', $('letra').value)) toast('Unidade montada! Abra o Explorador de Arquivos.');
};
$('btAbrir').onclick = () => api.abrirUnidade();
$('btOutraConta').onclick = () => { qrPedido = false; api.pararReconexao(); };
$('btWinfsp').onclick = async () => { toast('Instalando o WinFsp... confirme a permissão do Windows.'); if (await chamar($('btWinfsp'), 'instalarWinfsp')) toast('WinFsp instalado! A unidade agora aceita arquivos de qualquer tamanho.'); };
$('btDesmontar').onclick = () => chamar($('btDesmontar'), 'desmontar');
if ($('btDesmontarOpc')) $('btDesmontarOpc').onclick = async () => {
  if (await chamar($('btDesmontarOpc'), 'desmontar')) toast('Unidade desmontada. Já pode escolher outra letra.');
};
if ($('btMontarOpc')) $('btMontarOpc').onclick = async () => {
  toast('Montando a unidade...');
  if (await chamar($('btMontarOpc'), 'montar', $('letra').value)) toast('Unidade montada!');
};
$('letra').addEventListener('focus', () => api.letras());

function atualizarAvisoTemp() {
  const aviso = $('avisoSemTemp');
  if (aviso && $('optUsarTemp')) {
    aviso.style.color = $('optUsarTemp').checked ? '' : '#f5c344';
  }
  const infoRam = $('infoRamUpload');
  const selRam = $('optRamUpload');
  if (infoRam && selRam) {
    const kb = parseInt(selRam.value, 10) || 131072;
    const label = kb < 1024 ? `${kb} KB` : kb < 1048576 ? `${Math.round(kb / 1024)} MB` : `${(kb / 1048576).toFixed(kb % 1048576 ? 1 : 0).replace('.', ',')} GB`;
    const conns = kb <= 512 ? 1 : kb <= 32768 ? 4 : kb <= 131072 ? 8 : kb <= 524288 ? 10 : 12;
    infoRam.innerHTML = kb >= 1048576
      ? `<b>Aviso de RAM:</b> pode reservar até <b>${label}</b> da memória RAM (${conns} conexões simultâneas) enquanto estiver enviando arquivos sem usar o disco. A memória é liberada assim que o envio termina.`
      : `Reserva no máximo <b>${label}</b> da memória RAM (${conns} ${conns === 1 ? 'conexão' : 'conexões simultâneas'}) apenas durante envios diretos sem disco, liberando tudo ao concluir.`;
  }
}
if ($('optUsarTemp')) $('optUsarTemp').addEventListener('change', atualizarAvisoTemp);
if ($('optRamUpload')) $('optRamUpload').addEventListener('change', atualizarAvisoTemp);

const DESC_CRIPTO = {
  'aes-128-ctr': '<b>Velocidade máxima / Mais leve:</b> usa chaves de 128 bits aceleradas pelo processador e derivação leve. Ideal para PCs fracos ou arquivos gigantes onde a rapidez é prioridade.',
  'chacha20': '<b>Leve e moderna:</b> cifra de fluxo ChaCha20 (256 bits, usada no TLS 1.3 e WireGuard). Muito rápida mesmo em processadores sem aceleração de hardware AES.',
  'aes-256-ctr': '<b>Equilibrada (Recomendada):</b> padrão militar AES de 256 bits com aceleração por hardware. Excelente proteção sem perder velocidade perceptível.',
  'cascade-aes256-chacha20': '<b>Pesada (Dupla Camada):</b> criptografa cada bloco duas vezes com algoritmos e chaves diferentes (AES-256 + ChaCha20). Exige mais CPU e deixa a transferência um pouco mais lenta, mas resiste mesmo se um dos algoritmos for quebrado.',
  'pqc-mlkem1024-aes256': '<b>Pós-Quântica Híbrida (NIST FIPS 203):</b> usa o novo padrão quântico oficial <b>ML-KEM-1024 (Kyber-1024, nível 5 máximo)</b> combinado com AES-256 por arquivo. Protege contra ataques futuros de computadores quânticos com ótima velocidade de leitura.',
  'pqc-mlkem1024-cascade': '<b>Pós-Quântica Extrema (Mais pesada):</b> combina encapsulamento quântico <b>ML-KEM-1024</b> + dupla camada <b>AES-256 + ChaCha20</b> + derivação pesada. Maior consumo de CPU/RAM, indicada para arquivos ultra-confidenciais.',
};

function atualizarUiCripto() {
  const modo = $('optCryptoModo') ? $('optCryptoModo').value : 'desligada';
  if ($('wrapCryptoPastas')) $('wrapCryptoPastas').classList.toggle('oculto', modo !== 'pastas');
  const alg = $('optCryptoAlg') ? $('optCryptoAlg').value : 'aes-256-ctr';
  if ($('infoCryptoAlg')) $('infoCryptoAlg').innerHTML = DESC_CRIPTO[alg] || DESC_CRIPTO['aes-256-ctr'];
}
if ($('optCryptoModo')) $('optCryptoModo').addEventListener('change', atualizarUiCripto);
if ($('optCryptoAlg')) $('optCryptoAlg').addEventListener('change', atualizarUiCripto);

if ($('btVerSenha')) $('btVerSenha').onclick = () => {
  const inp = $('optCryptoSenha');
  if (!inp) return;
  const mostrando = inp.type === 'text';
  inp.type = mostrando ? 'password' : 'text';
  $('btVerSenha').textContent = mostrando ? 'Ver' : 'Ocultar';
};

if ($('btExportarGuia')) $('btExportarGuia').onclick = async () => {
  const salvo = await chamar($('btExportarGuia'), 'exportarGuiaRecuperacao');
  if (salvo) toast('Guia de recuperação salvo com sucesso.');
};

// ---------- Gerador de palavra-passe forte (CSPRNG) ----------
let senhaGeradaAtual = '';
function randInt(max) {
  const buf = new Uint32Array(1);
  const limit = Math.floor(0x100000000 / max) * max;
  let r;
  do { crypto.getRandomValues(buf); r = buf[0]; } while (r >= limit);
  return r % max;
}
function gerarPalavraPasse() {
  const semAmb = $('genSemAmbiguos') && $('genSemAmbiguos').checked;
  const f = (s) => (semAmb ? s.replace(/[lI1O0]/g, '') : s);
  const U = f('ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  const L = f('abcdefghijklmnopqrstuvwxyz');
  const N = f('0123456789');
  const S = '!@#$%^&*';

  let len = parseInt($('genComprimento').value, 10) || 40;
  len = Math.max(12, Math.min(128, len));

  const useU = $('genMaiusc').checked;
  const useL = $('genMinusc').checked;
  const useN = $('genNums').checked;
  const useS = $('genSimb').checked;

  let minN = useN ? Math.max(0, parseInt($('genMinNums').value, 10) || 0) : 0;
  let minS = useS ? Math.max(0, parseInt($('genMinSimb').value, 10) || 0) : 0;

  let pool = '';
  if (useU) pool += U;
  if (useL) pool += L;
  if (useN) pool += N;
  if (useS) pool += S;
  if (!pool) { $('genMinusc').checked = true; pool = L; }

  const chars = [];
  const reservaLetras = (useU ? 1 : 0) + (useL ? 1 : 0);
  if (minN + minS + reservaLetras > len) {
    const disp = Math.max(0, len - reservaLetras);
    const totalReq = minN + minS || 1;
    minN = Math.floor((minN / totalReq) * disp);
    minS = disp - minN;
  }
  if (useU) chars.push(U[randInt(U.length)]);
  if (useL) chars.push(L[randInt(L.length)]);
  for (let i = 0; i < minN; i++) chars.push(N[randInt(N.length)]);
  for (let i = 0; i < minS; i++) chars.push(S[randInt(S.length)]);
  while (chars.length < len) chars.push(pool[randInt(pool.length)]);

  // Embaralhamento Fisher-Yates criptográfico
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randInt(i + 1);
    const tmp = chars[i]; chars[i] = chars[j]; chars[j] = tmp;
  }
  senhaGeradaAtual = chars.join('');

  // Renderização colorida por tipo de caractere (números em azul, símbolos em rosa)
  const out = $('genSaida');
  out.innerHTML = '';
  for (const ch of senhaGeradaAtual) {
    const sp = document.createElement('span');
    if (/[0-9]/.test(ch)) sp.className = 'ch-num';
    else if (/[^A-Za-z0-9]/.test(ch)) sp.className = 'ch-sym';
    sp.textContent = ch;
    out.appendChild(sp);
  }
}

function fecharModalGerador() { if ($('modalGerador')) $('modalGerador').classList.add('oculto'); }
if ($('btAbrirGerador')) $('btAbrirGerador').onclick = () => {
  gerarPalavraPasse();
  $('modalGerador').classList.remove('oculto');
};
if ($('btFecharGerador')) $('btFecharGerador').onclick = fecharModalGerador;
if ($('btFecharGeradorX')) $('btFecharGeradorX').onclick = fecharModalGerador;
if ($('modalGerador')) $('modalGerador').addEventListener('click', (e) => { if (e.target === $('modalGerador')) fecharModalGerador(); });
if ($('btGenNovo')) $('btGenNovo').onclick = gerarPalavraPasse;
if ($('btGenCopiar')) $('btGenCopiar').onclick = async () => {
  if (!senhaGeradaAtual) return;
  try { await navigator.clipboard.writeText(senhaGeradaAtual); toast('Palavra-passe copiada! Guarde-a num local seguro.'); }
  catch { toast('Selecione e copie a palavra-passe acima.', true); }
};
if ($('btUsarSenhaGerada')) $('btUsarSenhaGerada').onclick = () => {
  if (!senhaGeradaAtual) return;
  $('optCryptoSenha').value = senhaGeradaAtual;
  $('optCryptoSenha').type = 'text';
  if ($('btVerSenha')) $('btVerSenha').textContent = 'Ocultar';
  fecharModalGerador();
  toast('Senha aplicada! Clique em "Salvar configurações" e guarde uma cópia da senha.');
};
for (const id of ['genComprimento', 'genMaiusc', 'genMinusc', 'genNums', 'genSimb', 'genMinNums', 'genMinSimb', 'genSemAmbiguos']) {
  if ($(id)) $(id).addEventListener('change', gerarPalavraPasse);
}

function atualizarCardsModo() {
  let selTopicos = false;
  document.querySelectorAll('.modo-card').forEach((card) => {
    const inp = card.querySelector('input[type="radio"]');
    const chk = !!(inp && inp.checked);
    card.classList.toggle('selecionado', chk);
    if (chk && inp.value === 'topicos') selTopicos = true;
  });
  if ($('wrapMigrarSupergrupo')) $('wrapMigrarSupergrupo').classList.toggle('oculto', !selTopicos);
}
document.querySelectorAll('input[name="optModoPastas"]').forEach((el) => el.addEventListener('change', atualizarCardsModo));
if ($('btMigrarSupergrupo')) $('btMigrarSupergrupo').onclick = async () => {
  const apagar = !!($('optApagarCanaisMigracao') && $('optApagarCanaisMigracao').checked);
  const avisoApagar = apagar ? ' Os canais antigos vazios serão apagados do Telegram após a transferência.' : ' Os canais antigos serão mantidos no Telegram.';
  if (!confirm(`Transferir as pastas antigas (canais separados) para tópicos dentro do Supergrupo único? Os arquivos serão encaminhados sem precisar reenviar.${avisoApagar}`)) return;
  const r = await chamar($('btMigrarSupergrupo'), 'migrarPastasSupergrupo', apagar);
  if (r) toast(r.total ? `${r.migradas} de ${r.total} pasta(s) transferida(s)${r.apagados ? ` e ${r.apagados} canal(is) antigo(s) apagado(s)` : ''}!` : 'Não há pastas antigas para transferir.');
};

document.querySelectorAll('.subaba').forEach((btn) => btn.addEventListener('click', () => {
  const alvo = btn.dataset.subaba;
  document.querySelectorAll('.subaba').forEach((b) => b.classList.toggle('ativo', b === btn));
  document.querySelectorAll('.painel-subaba').forEach((p) => p.classList.toggle('oculto', p.dataset.painel !== alvo));
}));

if ($('btEscolherCache')) $('btEscolherCache').onclick = async () => {
  const p = await chamar(null, 'escolherPasta', $('optCacheDir').value);
  if (p) $('optCacheDir').value = p;
};
if ($('btPadraoCache')) $('btPadraoCache').onclick = () => { $('optCacheDir').value = ''; };
if ($('btEscolherTemp')) $('btEscolherTemp').onclick = async () => {
  const p = await chamar(null, 'escolherPasta', $('optTempDir').value);
  if (p) $('optTempDir').value = p;
};
if ($('btPadraoTemp')) $('btPadraoTemp').onclick = () => { $('optTempDir').value = ''; };

async function carregarOpcoes() {
  const o = await chamar(null, 'opcoes');
  if (!o) return;
  $('optAutoMount').checked = o.autoMount;
  $('optAutoStart').checked = o.autoStart;
  if ($('optAutoUpdate')) $('optAutoUpdate').checked = o.autoUpdate !== false;
  if ($('infoVersaoApp') && o.appVersion) $('infoVersaoApp').textContent = `Versão atual: v${o.appVersion}`;
  $('optCache').value = o.cacheSizeGB;
  if ($('optTempMaxGB')) $('optTempMaxGB').value = o.tempMaxGB || 5;
  if ($('optRamUpload')) $('optRamUpload').value = String(o.ramUploadKB || 131072);
  if ($('optDownloadParallel')) $('optDownloadParallel').value = String(o.downloadParallel || 8);
  if ($('optVfsCacheMode')) $('optVfsCacheMode').value = o.vfsCacheMode === 'full' ? 'full' : 'writes';
  if ($('optCacheDir')) {
    $('optCacheDir').value = o.cacheDirCustom || '';
    $('optCacheDir').placeholder = `Padrão (${o.cacheDirPadrao || 'cache'})`;
  }
  if ($('optTempDir')) {
    $('optTempDir').value = o.tempDirCustom || '';
    $('optTempDir').placeholder = `Padrão (${o.tempDirPadrao || 'temp'})`;
  }
  $('optMiniaturas').checked = o.miniaturas;
  if ($('optPrevias')) $('optPrevias').checked = o.previas !== false;
  if ($('optUsarTemp')) $('optUsarTemp').checked = o.usarTemp !== false;
  const modo = o.modoPastas || 'canais';
  document.querySelectorAll('input[name="optModoPastas"]').forEach((el) => { el.checked = el.value === modo; });
  if ($('optLimpezaAuto')) $('optLimpezaAuto').value = String(o.limpezaAutoHoras || 0);
  if ($('optCryptoModo')) $('optCryptoModo').value = o.cryptoModo || 'desligada';
  if ($('optCryptoAlg')) $('optCryptoAlg').value = o.cryptoAlg || 'aes-256-ctr';
  if ($('optCryptoPastas')) $('optCryptoPastas').value = o.cryptoPastas || '/Cofre';
  if ($('optCryptoSenha')) {
    $('optCryptoSenha').value = '';
    $('optCryptoSenha').placeholder = o.cryptoTemSenha ? 'Senha já definida (deixe vazio para manter)' : 'Digite uma senha forte';
  }
  if ($('optVolumeLabel')) $('optVolumeLabel').value = o.volumeLabel || 'TeleDisco MRM';
  if ($('letra') && o.letter) $('letra').value = o.letter;
  atualizarAvisoTemp();
  atualizarUiCripto();
  atualizarCardsModo();
}
$('btSalvarOpc').onclick = async () => {
  const modoEl = document.querySelector('input[name="optModoPastas"]:checked');
  if (await chamar($('btSalvarOpc'), 'salvarOpcoes', {
    autoMount: $('optAutoMount').checked,
    autoStart: $('optAutoStart').checked,
    autoUpdate: $('optAutoUpdate') ? $('optAutoUpdate').checked : true,
    cacheSizeGB: parseInt($('optCache').value, 10) || 10,
    tempMaxGB: $('optTempMaxGB') ? parseInt($('optTempMaxGB').value, 10) || 5 : 5,
    ramUploadKB: $('optRamUpload') ? parseInt($('optRamUpload').value, 10) || 131072 : 131072,
    downloadParallel: $('optDownloadParallel') ? parseInt($('optDownloadParallel').value, 10) || 8 : 8,
    vfsCacheMode: $('optVfsCacheMode') ? $('optVfsCacheMode').value : 'writes',
    cacheDirCustom: $('optCacheDir') ? $('optCacheDir').value.trim() : '',
    tempDirCustom: $('optTempDir') ? $('optTempDir').value.trim() : '',
    miniaturas: $('optMiniaturas').checked,
    previas: $('optPrevias') ? $('optPrevias').checked : true,
    usarTemp: $('optUsarTemp') ? $('optUsarTemp').checked : true,
    modoPastas: modoEl ? modoEl.value : 'canais',
    limpezaAutoHoras: $('optLimpezaAuto') ? parseInt($('optLimpezaAuto').value, 10) || 0 : 0,
    cryptoModo: $('optCryptoModo') ? $('optCryptoModo').value : 'desligada',
    cryptoAlg: $('optCryptoAlg') ? $('optCryptoAlg').value : 'aes-256-ctr',
    cryptoPastas: $('optCryptoPastas') ? $('optCryptoPastas').value : '/Cofre',
    cryptoSenha: $('optCryptoSenha') ? $('optCryptoSenha').value : '',
    volumeLabel: ($('optVolumeLabel') ? $('optVolumeLabel').value : 'TeleDisco MRM'),
    letter: ($('letra') ? $('letra').value : undefined),
  })) {
    if ($('optCryptoSenha')) $('optCryptoSenha').value = '';
    toast('Configurações salvas.');
    carregarOpcoes();
  }
};
$('btBackup').onclick = async () => { if (await chamar($('btBackup'), 'backup')) toast('Índice salvo no canal.'); };
$('btDados').onclick = () => api.abrirDados();
$('btLimparPrevias').onclick = async () => { if (await chamar($('btLimparPrevias'), 'limparPrevias')) toast('Cache de carregamento limpo.'); };
if ($('btLimparCacheTemp')) $('btLimparCacheTemp').onclick = async () => {
  const r = await chamar($('btLimparCacheTemp'), 'limparCacheTemp');
  if (r) toast(`Limpeza concluída: ${fmt(r.bytes)} liberados (${r.removidos} arquivo(s)).`);
};
$('btSair').onclick = async () => {
  if (!confirm('Sair da conta? A unidade será desmontada. Os arquivos continuam no canal do Telegram.')) return;
  await chamar($('btSair'), 'sair');
};

// ---------- sincronização ----------
let conversas = null;
const quando = (t) => (t ? new Date(t).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '');
function renderSync(sy) {
  if (!sy) return;
  const st = $('syncStatus');
  if (sy.rodando) {
    const p = sy.progresso;
    st.textContent = p ? (p.etapa || `Sincronizando "${p.conversa}"... ${p.vistos} verificados, ${p.novos} novos`) : 'Sincronizando...';
  } else if (sy.ultimo) st.textContent = `Última sincronização: ${quando(sy.ultimo)} · ${sy.marcadas} conversa(s) marcada(s)`;
  else st.textContent = sy.marcadas ? `${sy.marcadas} conversa(s) marcada(s). Clique em Sincronizar agora.` : 'Ainda não sincronizado. Marque as conversas abaixo e clique em Sincronizar agora.';
  $('syncBarra').classList.toggle('oculto', !sy.rodando);
  $('btSincronizar').disabled = !!sy.rodando;
  if ($('btPararSync')) $('btPararSync').classList.toggle('oculto', !sy.rodando);
  if (document.activeElement !== $('optSyncAuto')) $('optSyncAuto').checked = sy.auto;
  if ($('optSyncMinutos') && document.activeElement !== $('optSyncMinutos')) $('optSyncMinutos').value = String(sy.intervaloMin || 15);
  desenharPastas(sy.pastas || []);
}
let pastasAssin = '';
function desenharPastas(lista) {
  const assin = JSON.stringify(lista);
  if (assin === pastasAssin) return;
  pastasAssin = assin;
  const el = $('listaPastas');
  if (!lista.length) { el.innerHTML = '<p class="vazio">Nenhuma pasta ainda. Crie uma pasta na unidade ou um canal privado no Telegram.</p>'; return; }
  el.innerHTML = '';
  for (const p of lista) {
    const row = document.createElement('div');
    row.className = 'conv';
    row.innerHTML = '<span class="t"></span><span class="tag"></span>';
    row.querySelector('.t').textContent = p.path.slice(1) + (p.title && p.title !== p.path.slice(1) ? `  (canal "${p.title}")` : '');
    row.querySelector('.tag').textContent = p.apagado ? 'canal apagado no Telegram' : p.off ? 'fora da unidade' : `${p.arquivos} arquivo(s) · sincronizada`;
    if (p.off && !p.apagado) {
      const b = document.createElement('button');
      b.className = 'sec'; b.textContent = 'Trazer de volta';
      b.onclick = async () => { if (await chamar(b, 'reativarPasta', p.chave)) toast('Pasta de volta na unidade. Os arquivos vão aparecendo.'); };
      row.appendChild(b);
    }
    el.appendChild(row);
  }
}
const rotulo = { salvas: 'Mensagens Salvas', canal: 'Canal', grupo: 'Grupo' };
function desenharConversas() {
  const lista = $('listaConv');
  const f = $('filtroConv').value.trim().toLowerCase();
  const tipo = $('filtroTipoConv') ? $('filtroTipoConv').value : 'todos';
  const ordem = $('ordemConv') ? $('ordemConv').value : 'padrao';
  lista.innerHTML = '';
  let mostrar = conversas.filter((c) => {
    if (f && !c.title.toLowerCase().includes(f)) return false;
    if (tipo === 'teledisco') return !!c.criadoTeleDisco;
    if (tipo === 'marcados') return !!c.on;
    if (tipo === 'desmarcados') return !c.on;
    return true;
  });
  const rankPadrao = (c) => (c.criadoTeleDisco ? 0 : c.on ? 1 : 2);
  if (ordem === 'padrao') {
    mostrar = [...mostrar].sort((a, b) => rankPadrao(a) - rankPadrao(b));
  } else if (ordem === 'marcados') {
    mostrar = [...mostrar].sort((a, b) => (b.on ? 1 : 0) - (a.on ? 1 : 0));
  } else if (ordem === 'az') {
    mostrar = [...mostrar].sort((a, b) => (a.title || '').localeCompare(b.title || '', 'pt', { sensitivity: 'base' }));
  }
  if (!mostrar.length) { lista.innerHTML = '<p class="vazio">Nenhuma conversa encontrada.</p>'; return; }
  for (const c of mostrar) {
    const el = document.createElement('label');
    el.className = 'conv' + (c.criadoTeleDisco ? ' teledisco' : '');
    el.innerHTML = c.criadoTeleDisco
      ? '<input type="checkbox" class="td-chk-hidden"><span class="td-chk"></span><span class="t"></span><span class="tag"></span>'
      : '<input type="checkbox"><span class="t"></span><span class="tag"></span>';
    el.querySelector('input').checked = c.on;
    el.querySelector('input').onchange = (e) => { c.on = e.target.checked; };
    el.querySelector('.t').textContent = c.title;
    el.querySelector('.tag').textContent = [rotulo[c.kind], c.kind !== 'salvas' && c.criador ? 'seu' : '', c.criadoTeleDisco ? 'criado pelo TeleDisco' : '', c.jaSincronizada ? 'sincronizada' : ''].filter(Boolean).join(' · ');
    lista.appendChild(el);
  }
}
async function carregarConversas() {
  $('listaConv').innerHTML = '<p class="vazio">Carregando suas conversas...</p>';
  const r = await chamar(null, 'conversas');
  if (!r) { $('listaConv').innerHTML = '<p class="vazio">Não consegui carregar as conversas.</p>'; return; }
  conversas = r;
  desenharConversas();
}
const escolha = () => (conversas || []).map(({ key, title, kind, ref, on }) => ({ key, title, kind, ref, on }));
$('filtroConv').addEventListener('input', () => conversas && desenharConversas());
if ($('filtroTipoConv')) $('filtroTipoConv').addEventListener('change', () => conversas && desenharConversas());
if ($('ordemConv')) $('ordemConv').addEventListener('change', () => conversas && desenharConversas());
$('btMarcarMeus').onclick = () => { if (!conversas) return; conversas.forEach((c) => { c.on = c.kind === 'salvas' || c.criador; }); desenharConversas(); };
$('btDesmarcar').onclick = () => { if (!conversas) return; conversas.forEach((c) => { c.on = false; }); desenharConversas(); };
$('btSalvarConv').onclick = async () => { if (conversas && await chamar($('btSalvarConv'), 'salvarSync', { conversas: escolha() })) toast('Escolha salva.'); };
$('optSyncAuto').onchange = () => chamar(null, 'salvarSync', { conversas: [], auto: $('optSyncAuto').checked });
if ($('optSyncMinutos')) $('optSyncMinutos').onchange = async () => {
  if (await chamar(null, 'salvarSync', { conversas: [], intervaloMin: parseInt($('optSyncMinutos').value, 10) || 15 })) {
    toast('Intervalo de sincronização atualizado.');
  }
};
$('btSincronizar').onclick = async () => {
  if (conversas && !(await chamar($('btSincronizar'), 'salvarSync', { conversas: escolha() }))) return;
  if (conversas && !conversas.some((c) => c.on)) return toast('Marque pelo menos uma conversa.', true);
  if (await chamar($('btSincronizar'), 'sincronizar')) toast('Sincronizando... os arquivos vão aparecendo na pasta Telegram da unidade.');
};
if ($('btPararSync')) $('btPararSync').onclick = async () => {
  await chamar($('btPararSync'), 'cancelarSync');
  toast('Parando sincronização...');
};
$('btBuscar').onclick = async () => {
  const r = await chamar($('btBuscar'), 'buscarMudancas');
  if (r !== null) toast(r === true ? 'Mudanças do outro computador aplicadas.' : 'Já está tudo igual.');
};

// ---------- Aba exclusiva de Criptografia (Explorador visual estilo pastas do Windows) ----------
let criptoPastaAtual = '/';
let criptoJobAtivo = false;
const NOME_ALG_CURTO = {
  'aes-128-ctr': 'AES-128',
  'chacha20': 'ChaCha20',
  'aes-256-ctr': 'AES-256',
  'cascade-aes256-chacha20': 'Cascata',
  'pqc-mlkem1024-aes256': 'PQC ML-KEM',
  'pqc-mlkem1024-cascade': 'PQC Extrema',
};

function iconeDoArquivo(nome) {
  const ext = (nome.split('.').pop() || '').toLowerCase();
  if (/^(mp4|mkv|avi|mov|wmv|webm|m4v)$/.test(ext)) return '🎬';
  if (/^(jpe?g|png|gif|webp|bmp|heic|svg|psd)$/.test(ext)) return '🖼️';
  if (/^(mp3|wav|flac|aac|ogg|opus|m4a)$/.test(ext)) return '🎵';
  if (/^(zip|rar|7z|tar|gz|iso|img)$/.test(ext)) return '📦';
  if (/^(exe|msi|apk|bat|ps1)$/.test(ext)) return '⚙️';
  if (/^(pdf|docx?|xlsx?|pptx?|txt|md|epub)$/.test(ext)) return '📄';
  return '📄';
}

const SVG_PASTA = '<svg viewBox="0 0 24 24"><path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"/></svg>';

function confirmarDownloadDireto(rotulo) {
  return confirm(
    `Baixar ${rotulo} direto para o seu PC?\n\n` +
    `• Durante o download, o arquivo é salvo temporariamente na sua "Pasta dos arquivos temporários" (configurada em Configurações → Cache e Temporários) e apagado automaticamente logo em seguida.\n` +
    `• Aviso: se a pasta de cache/temporários estiver num SSD, essas gravações e exclusões frequentes consomem ciclos de escrita do SSD.`
  );
}

function renderCriptoJob(job) {
  const card = $('cartaoCriptoJob');
  const estava = criptoJobAtivo;
  criptoJobAtivo = !!job;
  if (!card) return;
  card.classList.toggle('oculto', !job);
  if (job) {
    const pct = job.total ? Math.min(100, (job.done / job.total) * 100) : 0;
    const prefixoLote = job.totalLote && job.totalLote > 1 ? ` (${job.idxAtual}/${job.totalLote})` : '';
    $('criptoJobTitulo').textContent = `${job.acao}${prefixoLote}: ${job.name}`;
    $('criptoJobBarra').style.width = `${pct.toFixed(1)}%`;
    $('criptoJobInfo').textContent = `${fmt(job.done)} de ${fmt(job.total)} (${pct.toFixed(0)}%)`;
  } else if (estava && telaAtual === 'cripto') {
    carregarArquivosCripto();
  }
}

function desenharTrilhaCripto(pasta) {
  const tr = $('criptoTrilha');
  if (!tr) return;
  tr.innerHTML = '';
  const segs = pasta === '/' ? [] : pasta.split('/').filter(Boolean);
  const addCrumb = (rotulo, caminho, atual) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'crumb' + (atual ? ' atual' : '');
    b.textContent = rotulo;
    b.onclick = () => {
      criptoPastaAtual = caminho;
      if ($('filtroCripto')) $('filtroCripto').value = '';
      carregarArquivosCripto();
    };
    tr.appendChild(b);
  };
  addCrumb('🏠 Meu Disco', '/', segs.length === 0);
  let acum = '';
  segs.forEach((s, idx) => {
    const sep = document.createElement('span');
    sep.className = 'crumb-sep';
    sep.textContent = '›';
    tr.appendChild(sep);
    acum += '/' + s;
    addCrumb(s, acum, idx === segs.length - 1);
  });
  if ($('btCriptoSubir')) $('btCriptoSubir').disabled = pasta === '/';
}

async function carregarArquivosCripto() {
  const el = $('listaCripto');
  if (!el) return;
  const busca = $('filtroCripto') ? $('filtroCripto').value.trim() : '';
  const est = $('estadoCripto') ? $('estadoCripto').value : 'todos';
  const r = await chamar(null, 'explorarPastaCripto', { pasta: criptoPastaAtual, busca, estado: est });
  if (!r) return;
  criptoPastaAtual = r.pastaAtual || '/';
  desenharTrilhaCripto(criptoPastaAtual);
  if ($('criptoResumo')) {
    $('criptoResumo').textContent = `${r.pastaEnc.toLocaleString('pt-BR')} de ${r.pastaArqs.toLocaleString('pt-BR')} criptografado(s) aqui`;
  }
  if ($('btCriptoPastaInteira')) $('btCriptoPastaInteira').disabled = criptoJobAtivo || r.pastaArqs === 0 || r.pastaEnc === r.pastaArqs;
  if ($('btDescriptoPastaInteira')) $('btDescriptoPastaInteira').disabled = criptoJobAtivo || r.pastaEnc === 0;

  el.innerHTML = '';
  if (!r.pastas.length && !r.arquivos.length) {
    el.innerHTML = '<p class="vazio">Esta pasta está vazia (ou nenhum item corresponde ao filtro).</p>';
    return;
  }

  if (r.pastas.length) {
    const wrapP = document.createElement('div');
    const tit = document.createElement('div');
    tit.className = 'exp-secao-tit';
    tit.textContent = `Pastas (${r.pastas.length})`;
    const grid = document.createElement('div');
    grid.className = 'pasta-grid';

    for (const p of r.pastas) {
      const tudoEnc = p.totalArqs > 0 && p.totalEnc === p.totalArqs;
      const parcial = p.totalEnc > 0 && p.totalEnc < p.totalArqs;
      const card = document.createElement('div');
      card.className = 'pasta-card' + (tudoEnc ? ' protegida' : '');

      const corpo = document.createElement('div');
      corpo.className = 'pasta-corpo';
      corpo.title = 'Clique para abrir a pasta ' + p.name;
      corpo.onclick = () => {
        criptoPastaAtual = p.path;
        if ($('filtroCripto')) $('filtroCripto').value = '';
        carregarArquivosCripto();
      };

      const ico = document.createElement('div');
      ico.className = 'pasta-ico';
      ico.innerHTML = SVG_PASTA;

      const txt = document.createElement('div');
      txt.className = 'pasta-txt';
      const nm = document.createElement('div');
      nm.className = 'pasta-nome';
      nm.textContent = p.name;
      const sub = document.createElement('div');
      sub.className = 'pasta-sub';
      sub.textContent = `${p.totalArqs.toLocaleString('pt-BR')} item(ns) · ${fmt(p.bytes)}`;
      txt.append(nm, sub);
      corpo.append(ico, txt);

      const rodape = document.createElement('div');
      rodape.className = 'pasta-rodape';
      const badge = document.createElement('span');
      badge.className = tudoEnc ? 'badge-enc' : parcial ? 'badge-parcial' : 'badge-normal';
      badge.textContent = tudoEnc ? '🔒 Protegida' : parcial ? `◐ ${p.totalEnc}/${p.totalArqs}` : 'Aberta';

      const bt = document.createElement('button');
      bt.type = 'button';
      bt.className = tudoEnc ? 'sec' : 'prim';
      bt.textContent = tudoEnc ? 'Descriptografar' : 'Criptografar pasta';
      bt.disabled = criptoJobAtivo || p.totalArqs === 0;
      bt.onclick = async (ev) => {
        ev.stopPropagation();
        const acaoCripto = !tudoEnc;
        const msg = acaoCripto
          ? `Criptografar todos os arquivos da pasta "${p.name}"?`
          : `Descriptografar todos os arquivos da pasta "${p.name}"?`;
        if (!confirm(msg)) return;
        const res = await chamar(bt, 'converterPastaCripto', p.path, acaoCripto);
        if (res) {
          toast(`${res.convertidos} arquivo(s) processado(s) na pasta "${p.name}".`);
          carregarArquivosCripto();
        }
      };

      rodape.append(badge, bt);
      card.append(corpo, rodape);
      grid.appendChild(card);
    }
    wrapP.append(tit, grid);
    el.appendChild(wrapP);
  }

  if (r.arquivos.length) {
    const wrapA = document.createElement('div');
    const tit = document.createElement('div');
    tit.className = 'exp-secao-tit';
    tit.textContent = `Arquivos (${r.arquivos.length})`;
    const grid = document.createElement('div');
    grid.className = 'arq-grid';

    for (const item of r.arquivos) {
      const card = document.createElement('div');
      card.className = 'arq-card' + (item.enc ? ' protegido' : '');

      const ico = document.createElement('div');
      ico.className = 'arq-ico';
      ico.textContent = iconeDoArquivo(item.name);

      const info = document.createElement('div');
      info.className = 'arq-info';
      const nm = document.createElement('div');
      nm.className = 'arq-nome';
      nm.title = item.name;
      nm.textContent = item.name;

      const meta = document.createElement('div');
      meta.className = 'arq-meta';
      const tam = document.createElement('span');
      tam.textContent = fmt(item.size);
      const badge = document.createElement('span');
      badge.className = item.enc ? 'badge-enc' : 'badge-normal';
      badge.textContent = item.enc ? `🔒 ${NOME_ALG_CURTO[item.enc] || item.enc}` : 'Normal';
      meta.append(tam, badge);
      info.append(nm, meta);

      const bt = document.createElement('button');
      bt.type = 'button';
      bt.className = item.enc ? 'sec' : 'prim';
      bt.textContent = item.enc ? 'Descriptografar' : 'Criptografar';
      bt.disabled = criptoJobAtivo;
      bt.onclick = async () => {
        const ok = await chamar(bt, 'converterCriptoArquivo', item.path, !item.enc);
        if (ok) {
          toast(item.enc ? `"${item.name}" descriptografado.` : `"${item.name}" criptografado.`);
          carregarArquivosCripto();
        }
      };

      const btDl = document.createElement('button');
      btDl.type = 'button';
      btDl.className = 'sec';
      btDl.title = 'Baixar direto para o PC (já descriptografado, sem lixo no disco)';
      btDl.textContent = '⬇';
      btDl.onclick = async () => {
        if (!confirmarDownloadDireto(`"${item.name}"`)) return;
        toast(`Iniciando download de "${item.name}"... (veja o progresso na aba Unidade)`);
        const res = await chamar(btDl, 'baixarParaPc', item.path);
        if (res && res.destino) toast(`Download concluído em: ${res.destino}`);
      };

      card.append(ico, info, btDl, bt);
      grid.appendChild(card);
    }
    wrapA.append(tit, grid);
    el.appendChild(wrapA);
  }
}

let filtroCriptoT = null;
if ($('filtroCripto')) $('filtroCripto').addEventListener('input', () => {
  clearTimeout(filtroCriptoT);
  filtroCriptoT = setTimeout(() => carregarArquivosCripto(), 180);
});
if ($('estadoCripto')) $('estadoCripto').addEventListener('change', () => carregarArquivosCripto());
if ($('btCriptoRecarregar')) $('btCriptoRecarregar').onclick = () => carregarArquivosCripto();
if ($('btCriptoSubir')) $('btCriptoSubir').onclick = () => {
  if (criptoPastaAtual === '/') return;
  const i = criptoPastaAtual.lastIndexOf('/');
  criptoPastaAtual = i <= 0 ? '/' : criptoPastaAtual.slice(0, i);
  carregarArquivosCripto();
};
if ($('btCriptoPastaInteira')) $('btCriptoPastaInteira').onclick = async () => {
  const nomeP = criptoPastaAtual === '/' ? 'toda a unidade' : `a pasta "${criptoPastaAtual.split('/').pop()}"`;
  if (!confirm(`Criptografar todos os arquivos de ${nomeP}?`)) return;
  const res = await chamar($('btCriptoPastaInteira'), 'converterPastaCripto', criptoPastaAtual, true);
  if (res) { toast(`${res.convertidos} arquivo(s) criptografado(s).`); carregarArquivosCripto(); }
};
if ($('btDescriptoPastaInteira')) $('btDescriptoPastaInteira').onclick = async () => {
  const nomeP = criptoPastaAtual === '/' ? 'toda a unidade' : `a pasta "${criptoPastaAtual.split('/').pop()}"`;
  if (!confirm(`Descriptografar todos os arquivos criptografados de ${nomeP}?`)) return;
  const res = await chamar($('btDescriptoPastaInteira'), 'converterPastaCripto', criptoPastaAtual, false);
  if (res) { toast(`${res.convertidos} arquivo(s) descriptografado(s).`); carregarArquivosCripto(); }
};
if ($('btBaixarPastaPc')) $('btBaixarPastaPc').onclick = async () => {
  const nomeP = criptoPastaAtual === '/' ? 'toda a unidade' : `a pasta "${criptoPastaAtual.split('/').pop()}"`;
  if (!confirmarDownloadDireto(nomeP)) return;
  toast('Escolha a pasta do PC... O progresso aparece na aba Unidade.');
  const res = await chamar($('btBaixarPastaPc'), 'baixarParaPc', criptoPastaAtual);
  if (res && res.destino) toast(`Pasta baixada (${res.arquivos} arquivo(s)) em: ${res.destino}`);
};
if ($('btPararCriptoJob')) $('btPararCriptoJob').onclick = () => chamar($('btPararCriptoJob'), 'cancelarCriptoJob');
if ($('btCriptoConfig')) $('btCriptoConfig').onclick = () => {
  const navOpc = document.querySelector('.nav[data-tela="opcoes"]');
  if (navOpc) navOpc.click();
  const subSeg = document.querySelector('.subaba[data-subaba="seguranca"]');
  if (subSeg) subSeg.click();
};

// ---------- Aba Descriptografar (100% Offline, funciona sem login/internet) ----------
let arqsEncSelecionados = [];
let ultimaPastaRecuperada = '';

if ($('btIrDescriptoOffline')) $('btIrDescriptoOffline').onclick = () => {
  const b = document.querySelector('.nav[data-tela="descripto"]');
  if (b) b.click();
};
document.querySelector('.marca').addEventListener('click', () => {
  if (estado && estado.status !== 'conectado' && estado.status !== 'montado' && telaAtual === 'descripto') {
    telaAtual = 'unidade';
    document.querySelectorAll('.nav').forEach((x) => x.classList.remove('ativo'));
    render(estado);
  }
});

function desenharArqsLocal() {
  const el = $('listaArqsLocal');
  if (!el) return;
  if ($('btLimparArqsEnc')) $('btLimparArqsEnc').classList.toggle('oculto', !arqsEncSelecionados.length);
  if (!arqsEncSelecionados.length) {
    el.innerHTML = '<p class="vazio">Nenhum arquivo selecionado (.enc ou .parte001...).</p>';
    return;
  }
  el.innerHTML = '';
  for (const f of arqsEncSelecionados) {
    const row = document.createElement('div');
    row.className = 'conv';
    row.style.cursor = 'default';
    const nm = document.createElement('span');
    nm.className = 't';
    nm.textContent = '🔒 ' + f.name;
    const tam = document.createElement('span');
    tam.className = 'tag';
    tam.textContent = fmt(f.size);
    row.append(nm, tam);
    el.appendChild(row);
  }
}

if ($('btEscolherArqsEnc')) $('btEscolherArqsEnc').onclick = async () => {
  const r = await chamar($('btEscolherArqsEnc'), 'escolherArquivosEnc');
  if (r && r.length) { arqsEncSelecionados = r; desenharArqsLocal(); }
};
if ($('btLimparArqsEnc')) $('btLimparArqsEnc').onclick = () => { arqsEncSelecionados = []; desenharArqsLocal(); };
if ($('btVerSenhaLocal')) $('btVerSenhaLocal').onclick = () => {
  const inp = $('inpSenhaLocal');
  const m = inp.type === 'text';
  inp.type = m ? 'password' : 'text';
  $('btVerSenhaLocal').textContent = m ? 'Ver' : 'Ocultar';
};
if ($('btEscolherDestinoLocal')) $('btEscolherDestinoLocal').onclick = async () => {
  const p = await chamar(null, 'escolherPasta', $('inpDestinoLocal').value);
  if (p) $('inpDestinoLocal').value = p;
};
if ($('btEscolherIndiceLocal')) $('btEscolherIndiceLocal').onclick = async () => {
  const p = await chamar(null, 'escolherIndiceJson');
  if (p) $('inpIndiceLocal').value = p;
};
if ($('btLimparIndiceLocal')) $('btLimparIndiceLocal').onclick = () => { $('inpIndiceLocal').value = ''; };
if ($('btExportarHtmlOffline')) $('btExportarHtmlOffline').onclick = async () => {
  const salvo = await chamar($('btExportarHtmlOffline'), 'exportarDescriptografadorHtml');
  if (salvo) toast('Descriptografador portátil (.html) salvo! Abre em qualquer navegador sem internet.');
};
if ($('btAbrirPastaRecuperada')) $('btAbrirPastaRecuperada').onclick = () => {
  if (ultimaPastaRecuperada) api.abrirPastaLocal(ultimaPastaRecuperada);
};

api.aoProgressoDescripto((p) => {
  if (!$('barraDescriptoLocal')) return;
  $('barraDescriptoLocal').classList.remove('oculto');
  const pct = p.total ? Math.min(100, (p.done / p.total) * 100) : 100;
  $('barraDescriptoFill').style.width = `${pct.toFixed(1)}%`;
  if ($('statusDescriptoLocal') && !p.concluido) {
    $('statusDescriptoLocal').textContent = `Recuperando / Descriptografando ${p.atual || ''}... ${fmt(p.done)} de ${fmt(p.total)} (${pct.toFixed(0)}%)`;
  }
});

if ($('btExecutarDescriptoLocal')) $('btExecutarDescriptoLocal').onclick = async () => {
  if (!arqsEncSelecionados.length) return toast('Selecione pelo menos um arquivo (.enc ou .parte001) primeiro.', true);
  const temEnc = arqsEncSelecionados.some((x) => !/\.parte\d+$/i.test(x.name));
  const senha = $('inpSenhaLocal').value;
  if (temEnc && !senha) return toast('Digite a senha usada na criptografia.', true);
  if ($('btAbrirPastaRecuperada')) $('btAbrirPastaRecuperada').classList.add('oculto');
  $('barraDescriptoLocal').classList.remove('oculto');
  $('barraDescriptoFill').style.width = '2%';
  $('statusDescriptoLocal').textContent = temEnc ? 'Verificando senha e recuperando arquivos...' : 'Juntando partes do arquivo...';
  const r = await chamar($('btExecutarDescriptoLocal'), 'descriptografarLocal', {
    arquivos: arqsEncSelecionados.map((x) => x.path),
    senha,
    destDir: $('inpDestinoLocal').value.trim(),
    indicePath: $('inpIndiceLocal').value.trim() || null,
  });
  if (r && r.salvos) {
    ultimaPastaRecuperada = r.destDir;
    $('barraDescriptoFill').style.width = '100%';
    $('statusDescriptoLocal').textContent = `Concluído! ${r.salvos.length} arquivo(s) recuperado(s) em: ${r.destDir}`;
    if ($('btAbrirPastaRecuperada')) $('btAbrirPastaRecuperada').classList.remove('oculto');
    toast(`${r.salvos.length} arquivo(s) recuperado(s) com sucesso!`);
  } else {
    $('statusDescriptoLocal').textContent = '';
    $('barraDescriptoLocal').classList.add('oculto');
  }
};

// ---------- Aba Partilha de Arquivos (P2P Web + Passe TeleDisco) ----------
let partPastaAtual = '/';
let partAlvoEscolhido = null; // { path, label }
let partilhasAssin = '';

function irSubAbaPartilha(alvo) {
  document.querySelectorAll('.subaba-part').forEach((b) => b.classList.toggle('ativo', b.dataset.subpart === alvo));
  document.querySelectorAll('[data-painelpart]').forEach((p) => p.classList.toggle('oculto', p.dataset.painelpart !== alvo));
}
document.querySelectorAll('.subaba-part').forEach((b) => b.addEventListener('click', () => irSubAbaPartilha(b.dataset.subpart)));

document.querySelectorAll('input[name="optModoPartilha"]').forEach((el) => el.addEventListener('change', () => {
  if ($('cardModoPartWeb')) $('cardModoPartWeb').classList.toggle('selecionado', $('cardModoPartWeb').querySelector('input').checked);
  if ($('cardModoPartTd')) $('cardModoPartTd').classList.toggle('selecionado', $('cardModoPartTd').querySelector('input').checked);
}));

function selecionarAlvoPartilha(caminho, rotulo, origem = 'td') {
  partAlvoEscolhido = { path: caminho, label: rotulo, origem };
  if ($('txtAlvoPartilha')) $('txtAlvoPartilha').textContent = rotulo;
}

async function escolherAlvoPc(metodo, tipo) {
  const caminho = await chamar(null, metodo);
  if (!caminho) return;
  const nome = caminho.split(/[\\/]/).filter(Boolean).pop() || caminho;
  const rotulo = tipo === 'pasta' ? `📁 Pasta do PC "${nome}"` : `📄 Arquivo do PC "${nome}"`;
  selecionarAlvoPartilha(caminho, rotulo, 'pc');
}

async function carregarSeletorPartilha() {
  const el = $('listaSeletorPartilha');
  if (!el) return;
  const busca = $('filtroPartilha') ? $('filtroPartilha').value.trim() : '';
  const r = await chamar(null, 'explorarPastaCripto', { pasta: partPastaAtual, busca, estado: 'todos' });
  if (!r) return;
  partPastaAtual = r.pastaAtual || '/';

  // Breadcrumb
  const tr = $('partTrilha');
  if (tr) {
    tr.innerHTML = '';
    const segs = partPastaAtual === '/' ? [] : partPastaAtual.split('/').filter(Boolean);
    const addC = (lbl, pth, atual) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'crumb' + (atual ? ' atual' : '');
      b.textContent = lbl;
      b.onclick = () => { partPastaAtual = pth; if ($('filtroPartilha')) $('filtroPartilha').value = ''; carregarSeletorPartilha(); };
      tr.appendChild(b);
    };
    addC('🏠 Meu Disco', '/', segs.length === 0);
    let ac = '';
    segs.forEach((s, i) => {
      const sp = document.createElement('span'); sp.className = 'crumb-sep'; sp.textContent = '›'; tr.appendChild(sp);
      ac += '/' + s;
      addC(s, ac, i === segs.length - 1);
    });
  }
  if ($('btPartSubir')) $('btPartSubir').disabled = partPastaAtual === '/';
  if ($('btPartilhaUsarPastaAtual')) {
    $('btPartilhaUsarPastaAtual').disabled = r.pastaArqs === 0;
    $('btPartilhaUsarPastaAtual').onclick = () => {
      const nm = partPastaAtual === '/' ? 'Disco Completo' : partPastaAtual.split('/').pop();
      selecionarAlvoPartilha(partPastaAtual, `📁 Pasta "${nm}" (${r.pastaArqs} arquivo(s))`);
    };
  }

  el.innerHTML = '';
  if (!r.pastas.length && !r.arquivos.length) {
    el.innerHTML = '<p class="vazio">Pasta vazia.</p>';
    return;
  }

  if (r.pastas.length) {
    const grid = document.createElement('div');
    grid.className = 'pasta-grid';
    for (const p of r.pastas) {
      const card = document.createElement('div');
      card.className = 'pasta-card';
      const corpo = document.createElement('div');
      corpo.className = 'pasta-corpo';
      corpo.onclick = () => { partPastaAtual = p.path; if ($('filtroPartilha')) $('filtroPartilha').value = ''; carregarSeletorPartilha(); };
      const ico = document.createElement('div'); ico.className = 'pasta-ico'; ico.innerHTML = SVG_PASTA;
      const txt = document.createElement('div'); txt.className = 'pasta-txt';
      const nm = document.createElement('div'); nm.className = 'pasta-nome'; nm.textContent = p.name;
      const sub = document.createElement('div'); sub.className = 'pasta-sub'; sub.textContent = `${p.totalArqs} item(ns) · ${fmt(p.bytes)}`;
      txt.append(nm, sub); corpo.append(ico, txt);

      const rod = document.createElement('div'); rod.className = 'pasta-rodape';
      const sp = document.createElement('span'); sp.className = 'badge-normal'; sp.textContent = 'Pasta';
      const bt = document.createElement('button'); bt.type = 'button'; bt.className = 'sec'; bt.textContent = 'Escolher pasta';
      bt.disabled = p.totalArqs === 0;
      bt.onclick = (ev) => { ev.stopPropagation(); selecionarAlvoPartilha(p.path, `📁 Pasta "${p.name}" (${p.totalArqs} arquivo(s) · ${fmt(p.bytes)})`); };
      rod.append(sp, bt);
      card.append(corpo, rod);
      grid.appendChild(card);
    }
    el.appendChild(grid);
  }

  if (r.arquivos.length) {
    const grid = document.createElement('div');
    grid.className = 'arq-grid';
    for (const a of r.arquivos) {
      const card = document.createElement('div');
      card.className = 'arq-card';
      card.style.cursor = 'pointer';
      const escolher = () => selecionarAlvoPartilha(a.path, `${iconeDoArquivo(a.name)} ${a.name} (${fmt(a.size)})`);
      card.onclick = escolher;
      const ico = document.createElement('div'); ico.className = 'arq-ico'; ico.textContent = iconeDoArquivo(a.name);
      const inf = document.createElement('div'); inf.className = 'arq-info';
      const nm = document.createElement('div'); nm.className = 'arq-nome'; nm.title = a.name; nm.textContent = a.name;
      const mt = document.createElement('div'); mt.className = 'arq-meta'; mt.textContent = fmt(a.size);
      inf.append(nm, mt);
      const bt = document.createElement('button'); bt.type = 'button'; bt.className = 'prim'; bt.textContent = 'Escolher';
      bt.onclick = (ev) => { ev.stopPropagation(); escolher(); };
      card.append(ico, inf, bt);
      grid.appendChild(card);
    }
    el.appendChild(grid);
  }
}

let filtroPartT = null;
if ($('filtroPartilha')) $('filtroPartilha').addEventListener('input', () => {
  clearTimeout(filtroPartT);
  filtroPartT = setTimeout(() => carregarSeletorPartilha(), 180);
});
if ($('btPartSubir')) $('btPartSubir').onclick = () => {
  if (partPastaAtual === '/') return;
  const i = partPastaAtual.lastIndexOf('/');
  partPastaAtual = i <= 0 ? '/' : partPastaAtual.slice(0, i);
  carregarSeletorPartilha();
};
if ($('btPartilhaArquivoPc')) $('btPartilhaArquivoPc').onclick = () => escolherAlvoPc('escolherArquivoPartilha', 'arquivo');
if ($('btPartilhaPastaPc')) $('btPartilhaPastaPc').onclick = () => escolherAlvoPc('escolherPastaPartilha', 'pasta');

if ($('btCriarPartilha')) $('btCriarPartilha').onclick = async () => {
  if (!partAlvoEscolhido) return toast('Escolha primeiro um arquivo ou pasta na lista acima.', true);
  const modoEl = document.querySelector('input[name="optModoPartilha"]:checked');
  const modo = modoEl ? modoEl.value : 'web';
  const expiraHoras = parseFloat($('optPartExpira').value) || 0;
  const maxDownloads = parseInt($('optPartMaxDl').value, 10) || 0;
  const pin = $('optPartPin').value.trim();

  const criada = await chamar($('btCriarPartilha'), 'criarPartilha', {
    path: partAlvoEscolhido.path,
    origem: partAlvoEscolhido.origem,
    modo,
    expiraHoras,
    maxDownloads,
    pin,
  });
  if (criada) {
    $('optPartPin').value = '';
    irSubAbaPartilha('ativas');
    const copiar = criada.modo === 'web' ? (criada.urlPublica || criada.urlLocal) : criada.codigoTdShare;
    if (copiar) {
      try { await navigator.clipboard.writeText(copiar); toast('Partilha criada e link/código copiado para a área de transferência!'); }
      catch { toast('Partilha criada com sucesso!'); }
    } else {
      toast('Partilha criada! Aguardando link do túnel público...');
    }
  }
};

function tempoRestanteStr(exp) {
  if (!exp) return 'Sem expiração';
  const d = exp - Date.now();
  if (d <= 0) return 'Expirada';
  const h = Math.floor(d / 3600000);
  const m = Math.floor((d % 3600000) / 60000);
  if (h >= 24) return `Expira em ${Math.floor(h / 24)}d ${h % 24}h`;
  return `Expira em ${h ? h + 'h ' : ''}${m}min`;
}

function renderPartilha(pt) {
  if (!pt) return;
  if ($('numPartilhasAtivas')) $('numPartilhasAtivas').textContent = String((pt.ativas || []).length);
  const bTun = $('badgeStatusTunel');
  if (bTun) {
    if (pt.tunnelStatus === 'ativo') { bTun.className = 'badge-enc'; bTun.textContent = '🟢 Túnel HTTPS Público Ativo'; }
    else if (pt.tunnelStatus === 'iniciando') { bTun.className = 'badge-parcial'; bTun.textContent = '🟡 Conectando túnel P2P...'; }
    else if (pt.tunnelStatus === 'erro') { bTun.className = 'badge-parcial'; bTun.textContent = '🟠 Rede Local Wi-Fi'; bTun.title = pt.tunnelErro || ''; }
    else { bTun.className = 'badge-normal'; bTun.textContent = 'Túnel P2P sob demanda'; }
  }

  const progCard = $('cartaoPartilhaProg');
  if (progCard) {
    progCard.classList.toggle('oculto', !pt.progresso);
    if (pt.progresso) {
      const pct = pt.progresso.total ? Math.min(100, (pt.progresso.done / pt.progresso.total) * 100) : 15;
      $('partilhaProgTit').textContent = pt.progresso.etapa || 'Processando partilha...';
      $('partilhaProgFill').style.width = `${pct.toFixed(1)}%`;
      $('partilhaProgInfo').textContent = pt.progresso.total ? `${fmt(pt.progresso.done)} de ${fmt(pt.progresso.total)} (${pct.toFixed(0)}%)` : '';
    }
  }

  const el = $('listaPartilhasAtivas');
  if (!el) return;
  const assin = JSON.stringify(pt.ativas.map((a) => [a.id, a.downloads, a.urlPublica, a.urlLocal, Math.floor((a.expiresAt || 0) / 60000)]));
  if (assin === partilhasAssin) return;
  partilhasAssin = assin;

  if (!pt.ativas.length) {
    el.innerHTML = '<p class="vazio">Nenhuma partilha ativa no momento. Crie uma na sub-aba "Nova Partilha".</p>';
    return;
  }
  el.innerHTML = '';
  for (const s of pt.ativas) {
    const box = document.createElement('div');
    box.className = 'partilha-item';

    const topo = document.createElement('div');
    topo.className = 'partilha-topo';
    const tit = document.createElement('div');
    tit.className = 'partilha-tit';
    tit.textContent = `${s.isDir ? '📁' : '📄'} ${s.nome} (${fmt(s.bytes)})`;

    const badges = document.createElement('div');
    badges.className = 'partilha-badges';
    const addB = (cls, txt) => { const sp = document.createElement('span'); sp.className = cls; sp.textContent = txt; badges.appendChild(sp); };
    addB('badge-enc', s.modo === 'web' ? '🌐 Link Web P2P' : '⚡ Passe TeleDisco');
    addB('badge-normal', tempoRestanteStr(s.expiresAt));
    addB('badge-normal', s.maxDownloads > 0 ? `${s.downloads}/${s.maxDownloads} downloads` : `${s.downloads} download(s)`);
    if (s.temPin) addB('badge-parcial', '🔒 Com PIN');
    topo.append(tit, badges);

    const urlBox = document.createElement('div');
    urlBox.className = 'partilha-url';
    if (s.modo === 'web') {
      urlBox.textContent = s.urlPublica || s.urlLocal || 'Gerando link do túnel...';
    } else {
      urlBox.textContent = (s.codigoTdShare || '').slice(0, 90) + '...';
    }

    const acoes = document.createElement('div');
    acoes.className = 'acoes';
    if (s.modo === 'web') {
      if (s.urlPublica) {
        const bPub = document.createElement('button');
        bPub.type = 'button'; bPub.className = 'prim'; bPub.textContent = 'Copiar Link Público (HTTPS)';
        bPub.onclick = async () => { await navigator.clipboard.writeText(s.urlPublica); toast('Link público copiado!'); };
        acoes.appendChild(bPub);
      }
      if (s.urlLocal) {
        const bLoc = document.createElement('button');
        bLoc.type = 'button'; bLoc.className = 'sec'; bLoc.textContent = 'Copiar Link Rede Local';
        bLoc.onclick = async () => { await navigator.clipboard.writeText(s.urlLocal); toast('Link de rede local copiado!'); };
        acoes.appendChild(bLoc);
      }
    } else {
      const bCod = document.createElement('button');
      bCod.type = 'button'; bCod.className = 'prim'; bCod.textContent = 'Copiar Código';
      bCod.onclick = async () => { await navigator.clipboard.writeText(s.codigoTdShare); toast('Código Passe TeleDisco copiado!'); };
      const bArq = document.createElement('button');
      bArq.type = 'button'; bArq.className = 'sec'; bArq.textContent = 'Salvar arquivo .tdshare';
      bArq.onclick = async () => {
        const ok = await chamar(bArq, 'salvarArquivoTdShare', { nome: s.nome, codigo: s.codigoTdShare });
        if (ok) toast('Arquivo .tdshare salvo!');
      };
      acoes.append(bCod, bArq);
    }

    const bRev = document.createElement('button');
    bRev.type = 'button'; bRev.className = 'perigo'; bRev.textContent = 'Revogar agora';
    bRev.onclick = async () => {
      if (!confirm(`Revogar imediatamente o acesso a "${s.nome}"?`)) return;
      if (await chamar(bRev, 'revogarPartilha', s.id)) toast('Partilha revogada e encerrada.');
    };
    acoes.appendChild(bRev);

    box.append(topo, urlBox, acoes);
    el.appendChild(box);
  }
}

if ($('optDestinoReceber')) $('optDestinoReceber').addEventListener('change', () => {
  if ($('wrapPastaReceberPc')) $('wrapPastaReceberPc').classList.toggle('oculto', $('optDestinoReceber').value !== 'pc');
});
if ($('btEscolherPastaReceber')) $('btEscolherPastaReceber').onclick = async () => {
  const p = await chamar(null, 'escolherPasta', $('inpPastaReceberPc').value);
  if (p) $('inpPastaReceberPc').value = p;
};
if ($('btCarregarArqTdShare')) $('btCarregarArqTdShare').onclick = async () => {
  const r = await chamar($('btCarregarArqTdShare'), 'abrirArquivoTdShare');
  if (r && r.codigo) { $('inpCodigoReceber').value = r.codigo; toast('Arquivo .tdshare carregado.'); }
};
if ($('btBaixarPasseAmigo')) $('btBaixarPasseAmigo').onclick = async () => {
  const codigo = $('inpCodigoReceber').value.trim();
  if (!codigo) return toast('Cole o código TDSHARE1:... ou carregue um arquivo .tdshare.', true);
  const r = await chamar($('btBaixarPasseAmigo'), 'receberPasse', {
    codigo,
    pin: $('inpPinReceber').value.trim(),
    destinoModo: $('optDestinoReceber').value,
    pastaLocal: $('inpPastaReceberPc').value.trim(),
  });
  if (r) {
    toast(`Recebido! ${r.totalArquivos} arquivo(s) salvo(s) em ${r.destino}`);
    if (r.modo === 'pc') api.abrirPastaLocal(r.destino);
  }
};

api.aoMudarEstado(render);
chamar(null, 'estado').then((s) => s && render(s));

// ---------- Sincronia de Pastas (PC -> TeleDisco) ----------
let pastaSyncExploradorAtual = '/';

function desenharTrilhaPastaSync(pasta) {
  const tr = $('pastaSyncTrilha');
  if (!tr) return;
  tr.innerHTML = '';
  const segs = pasta === '/' ? [] : pasta.split('/').filter(Boolean);
  const addC = (lbl, pth, atual) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'crumb' + (atual ? ' atual' : '');
    b.textContent = lbl;
    b.onclick = () => { pastaSyncExploradorAtual = pth; if ($('filtroExploradorPastaSync')) $('filtroExploradorPastaSync').value = ''; carregarExploradorPastaSync(); };
    tr.appendChild(b);
  };
  addC('Unidade (/)', '/', segs.length === 0);
  let acc = '';
  segs.forEach((seg, i) => {
    acc += '/' + seg;
    const sep = document.createElement('span');
    sep.className = 'sep';
    sep.textContent = '›';
    tr.appendChild(sep);
    addC(seg, acc, i === segs.length - 1);
  });
}

async function carregarExploradorPastaSync() {
  const el = $('listaExploradorPastaSync');
  if (!el) return;
  const busca = $('filtroExploradorPastaSync') ? $('filtroExploradorPastaSync').value.trim() : '';
  const r = await chamar(null, 'explorarPastaCripto', { pasta: pastaSyncExploradorAtual, busca, estado: 'todos' });
  if (!r) return;
  pastaSyncExploradorAtual = r.pastaAtual || '/';
  desenharTrilhaPastaSync(pastaSyncExploradorAtual);
  if ($('btPastaSyncSubir')) $('btPastaSyncSubir').disabled = pastaSyncExploradorAtual === '/';
  if ($('btUsarPastaAtualSync')) {
    $('btUsarPastaAtualSync').textContent = `Usar "${pastaSyncExploradorAtual}"`;
  }
  el.innerHTML = '';
  if (!r.pastas.length) {
    el.innerHTML = '<p class="vazio">Nenhuma subpasta aqui. Clique em "Usar esta pasta" ou em "+ Nova pasta".</p>';
    return;
  }
  for (const p of r.pastas) {
    const row = document.createElement('div');
    row.className = 'conv';
    row.innerHTML = '<span class="t"></span><span class="tag"></span>';
    row.querySelector('.t').textContent = '📁 ' + p.name;
    row.querySelector('.tag').textContent = `${p.totalArqs || 0} arquivo(s) · Abrir ›`;
    row.onclick = () => {
      pastaSyncExploradorAtual = p.path;
      if ($('filtroExploradorPastaSync')) $('filtroExploradorPastaSync').value = '';
      carregarExploradorPastaSync();
    };
    if (p.path.toLowerCase() !== '/telegram') {
      const bDel = document.createElement('button');
      bDel.type = 'button';
      bDel.className = 'perigo';
      bDel.style.padding = '3px 9px';
      bDel.style.fontSize = '12px';
      bDel.textContent = 'Apagar';
      bDel.onclick = async (ev) => {
        ev.stopPropagation();
        if (!confirm(`Apagar a pasta "${p.path}" da unidade TeleDisco?`)) return;
        const isRaiz = p.path.split('/').filter(Boolean).length === 1;
        let apagarTelegram = false;
        if (isRaiz) {
          apagarTelegram = confirm(`Deseja também apagar o canal/grupo de "${p.name}" no Telegram?\n\nOK = Apagar também no Telegram\nCancelar = Remover só da unidade`);
        }
        if (await chamar(bDel, 'apagarPastaTeleDisco', p.path, apagarTelegram)) {
          if ($('inpPastaRemotaSync') && $('inpPastaRemotaSync').value === p.path) $('inpPastaRemotaSync').value = '/';
          toast(`Pasta "${p.path}" apagada.`);
          carregarExploradorPastaSync();
        }
      };
      row.appendChild(bDel);
    }
    el.appendChild(row);
  }
}

let ultimoPastaSyncAssin = null;

function renderPastaSync(ps) {
  if (!ps) return;
  const badge = $('badgePastaSyncStatus');
  const btTog = $('btTogglePastaSync');
  if (btTog) {
    btTog.textContent = ps.ativo ? 'Pausar tudo' : 'Retomar';
    btTog.className = ps.ativo ? 'sec' : 'prim';
  }
  if (badge) {
    if (!ps.ativo) {
      badge.className = 'badge-normal';
      badge.textContent = '⏸ Pausada';
    } else if (ps.job) {
      badge.className = 'badge-enc';
      badge.textContent = '⬆ Enviando...';
    } else if (ps.vigiando > 0) {
      badge.className = 'badge-enc';
      badge.textContent = `🟢 Vigiando ${ps.vigiando} pasta(s)`;
    } else {
      badge.className = 'badge-normal';
      badge.textContent = 'Sem pastas ativas';
    }
  }

  const cardJob = $('cartaoPastaSyncJob');
  if (cardJob) {
    const ativoJob = !!ps.job;
    cardJob.classList.toggle('oculto', !ativoJob);
    if (ps.job) {
      const pct = ps.job.total ? Math.min(100, (ps.job.done / ps.job.total) * 100) : 100;
      const acao = ps.job.modo === 'mover' ? 'Movendo' : ps.job.modo === 'restaurar' ? 'Restaurando' : 'Sincronizando';
      $('pastaSyncJobTit').textContent = `${acao}: ${ps.job.file}`;
      $('pastaSyncJobFill').style.width = `${pct.toFixed(1)}%`;
      $('pastaSyncJobInfo').textContent = `Destino: ${ps.job.destPath} · ${fmt(ps.job.done)} de ${fmt(ps.job.total)} (${pct.toFixed(0)}%)`;
    }
  }

  if ($('pastaSyncErroMsg')) {
    $('pastaSyncErroMsg').textContent = ps.lastError ? `Último aviso: ${ps.lastError}` : '';
  }

  const lista = $('listaRegrasPastaSync');
  if (!lista) return;
  if (document.activeElement && lista.contains(document.activeElement) && document.activeElement.tagName === 'SELECT') {
    return;
  }
  const regras = ps.regras || [];
  if (!regras.length) {
    if (ultimoPastaSyncAssin !== 'vazio') {
      ultimoPastaSyncAssin = 'vazio';
      lista.innerHTML = '<p class="vazio">Nenhuma pasta configurada ainda.</p>';
    }
    return;
  }
  const assin = JSON.stringify(regras.map((r) => [
    r.id, r.localDir, r.remoteDir, r.estado || (r.ativo ? 'auto' : 'pausado'),
    r.modo, r.lixeira, r.retencaoTipo, r.retencaoValor,
    r.totalEnviados || 0, r.ultimoEnvio || 0, r.versoesCount || 0,
    r.recursivo, r.ignorarPastasDev, r.minIdadeSeg, r.minTamMB,
  ]));
  if (assin === ultimoPastaSyncAssin) return;
  ultimoPastaSyncAssin = assin;
  lista.innerHTML = '';
  for (const r of regras) {
    const stRegra = r.estado || (r.ativo ? 'auto' : 'pausado');
    const box = document.createElement('div');
    box.className = 'regra-sync' + (stRegra === 'pausado' ? ' pausada' : '');

    const topo = document.createElement('div');
    topo.className = 'regra-sync-topo';
    const titWrap = document.createElement('div');
    const rotas = document.createElement('div');
    rotas.className = 'regra-sync-rotas';
    const nomePastaLocal = r.localDir.split(/[\\/]/).filter(Boolean).pop() || r.localDir;
    const orig = document.createElement('span');
    orig.textContent = '📁 ' + nomePastaLocal;
    const seta = document.createElement('span');
    seta.className = 'seta';
    seta.textContent = '→';
    const dest = document.createElement('span');
    dest.textContent = r.remoteDir;
    rotas.append(orig, seta, dest);
    const subCaminho = document.createElement('div');
    subCaminho.className = 'regra-sync-sub';
    subCaminho.textContent = r.localDir;
    titWrap.append(rotas, subCaminho);

    const selSt = document.createElement('select');
    selSt.className = 'regra-sync-estado';
    selSt.title = 'Modo de sincronização desta pasta';
    selSt.innerHTML = '<option value="auto">🟢 Automático</option><option value="manual">🔵 Manual</option><option value="pausado">⏸ Pausado</option>';
    selSt.value = stRegra;
    selSt.onchange = () => { selSt.blur(); chamar(selSt, 'pastaSyncAtualizar', r.id, { estado: selSt.value }); };
    topo.append(titWrap, selSt);

    const meta = document.createElement('div');
    meta.className = 'regra-sync-meta';
    const modoTxt = r.modo === 'mover'
      ? (r.lixeira ? 'Mover (Lixeira)' : 'Mover (Apagar)')
      : r.modo === 'espelho'
        ? 'Espelho 1:1 (idêntico ao PC)'
        : 'Espelhar seguro';
    const retTxt = r.retencaoTipo === 'sempre' ? 'Histórico: sempre'
      : r.retencaoTipo === 'dias' ? `Histórico: ${r.retencaoValor}d`
      : r.retencaoTipo === 'ultimas' ? `Histórico: últimas ${r.retencaoValor}`
      : 'Sem histórico';
    const resumo = [
      modoTxt,
      retTxt,
      `${(r.totalEnviados || 0).toLocaleString('pt-BR')} enviado(s)`,
      r.ultimoEnvio ? `Último: ${quando(r.ultimoEnvio)}` : '',
    ].filter(Boolean);
    meta.textContent = resumo.join(' · ');
    meta.title = [
      r.recursivo ? 'Inclui subpastas' : 'Só pasta raiz',
      r.ignorarPastasDev !== false ? 'Ignora pastas de código (node_modules, .git, etc.)' : 'Inclui todas as pastas',
      `Espera de estabilidade: ${r.minIdadeSeg}s`,
      r.minTamMB > 0 ? `Tamanho mínimo: ${r.minTamMB} MB` : '',
    ].filter(Boolean).join(' · ');

    const acoes = document.createElement('div');
    acoes.className = 'regra-sync-acoes';
    const gEsq = document.createElement('div');
    gEsq.className = 'regra-sync-grupo';
    const gDir = document.createElement('div');
    gDir.className = 'regra-sync-grupo';

    const bVer = document.createElement('button');
    bVer.type = 'button'; bVer.className = 'prim';
    bVer.textContent = 'Sincronizar agora';
    bVer.onclick = async () => {
      const n = await chamar(bVer, 'pastaSyncVerificar', r.id);
      if (n !== null) toast(n ? `${n} arquivo(s) na fila para envio.` : 'Tudo atualizado!');
    };

    const bRest = document.createElement('button');
    bRest.type = 'button'; bRest.className = 'sec';
    bRest.textContent = 'Recuperar';
    bRest.title = 'Baixar de volta para o PC arquivos que faltam';
    bRest.onclick = async () => {
      const res = await chamar(bRest, 'pastaSyncRestaurar', r.id, true);
      if (res) toast(res.restaurados ? `${res.restaurados} arquivo(s) recuperado(s) para o PC!` : 'Nenhum arquivo em falta no PC.');
    };

    const bHist = document.createElement('button');
    bHist.type = 'button'; bHist.className = 'sec';
    bHist.textContent = r.versoesCount ? `🕒 Versões (${r.versoesCount})` : '🕒 Versões';
    bHist.title = 'Ver, restaurar ou limitar versões antigas desta pasta';
    bHist.onclick = () => abrirVersoesRegra(r);

    const selModo = document.createElement('select');
    selModo.className = 'regra-sync-estado';
    selModo.title = 'Comportamento da sincronia desta pasta';
    selModo.innerHTML = '<option value="mover">Mover (apaga do PC)</option><option value="copiar">Espelhar (nunca apaga na nuvem)</option><option value="espelho">Espelho 1:1 (idêntico ao PC)</option>';
    selModo.value = (r.modo === 'copiar' || r.modo === 'espelho') ? r.modo : 'mover';
    selModo.onchange = () => { selModo.blur(); chamar(selModo, 'pastaSyncAtualizar', r.id, { modo: selModo.value }); };

    const bAbrir = document.createElement('button');
    bAbrir.type = 'button'; bAbrir.className = 'sec';
    bAbrir.textContent = 'Abrir pasta';
    bAbrir.onclick = () => api.abrirPastaLocal(r.localDir);

    const bRem = document.createElement('button');
    bRem.type = 'button'; bRem.className = 'perigo';
    bRem.textContent = 'Remover';
    bRem.onclick = () => {
      if (confirm(`Parar de vigiar "${r.localDir}"? (Nenhum arquivo será apagado.)`)) {
        chamar(bRem, 'pastaSyncRemover', r.id);
      }
    };

    gEsq.append(bVer, bRest, bHist);
    gDir.append(selModo, bAbrir, bRem);
    acoes.append(gEsq, gDir);
    box.append(topo, meta, acoes);
    lista.appendChild(box);
  }
}

if ($('selModoPastaSync')) $('selModoPastaSync').addEventListener('change', () => {
  if ($('wrapLixeiraPastaSync')) $('wrapLixeiraPastaSync').classList.toggle('oculto', $('selModoPastaSync').value !== 'mover');
});
if ($('btEscolherPastaSync')) $('btEscolherPastaSync').onclick = async () => {
  const p = await chamar(null, 'escolherPasta', $('inpPastaLocalSync').value);
  if (p) $('inpPastaLocalSync').value = p;
};
if ($('btExplorarPastaTeleDiscoSync')) $('btExplorarPastaTeleDiscoSync').onclick = () => {
  const box = $('boxExploradorPastaSync');
  if (!box) return;
  const abrindo = box.classList.contains('oculto');
  box.classList.toggle('oculto', !abrindo);
  if (abrindo) {
    pastaSyncExploradorAtual = ($('inpPastaRemotaSync') && $('inpPastaRemotaSync').value) || '/';
    carregarExploradorPastaSync();
  }
};
if ($('btFecharExploradorPastaSync')) $('btFecharExploradorPastaSync').onclick = () => {
  if ($('boxExploradorPastaSync')) $('boxExploradorPastaSync').classList.add('oculto');
};
if ($('btPastaSyncSubir')) $('btPastaSyncSubir').onclick = () => {
  if (pastaSyncExploradorAtual === '/') return;
  const segs = pastaSyncExploradorAtual.split('/').filter(Boolean);
  segs.pop();
  pastaSyncExploradorAtual = segs.length ? '/' + segs.join('/') : '/';
  if ($('filtroExploradorPastaSync')) $('filtroExploradorPastaSync').value = '';
  carregarExploradorPastaSync();
};
if ($('btUsarPastaAtualSync')) $('btUsarPastaAtualSync').onclick = () => {
  if ($('inpPastaRemotaSync')) $('inpPastaRemotaSync').value = pastaSyncExploradorAtual;
  if ($('boxExploradorPastaSync')) $('boxExploradorPastaSync').classList.add('oculto');
};
if ($('filtroExploradorPastaSync')) $('filtroExploradorPastaSync').addEventListener('input', () => carregarExploradorPastaSync());

function abrirCriacaoPastaSync(baseDir) {
  const w = $('wrapNovaPastaTeleDiscoSync');
  const d = $('dicaOndeNovaPastaSync');
  if (!w) return;
  const base = baseDir || (($('inpPastaRemotaSync') && $('inpPastaRemotaSync').value) || '/');
  w.dataset.base = base;
  w.classList.remove('oculto');
  if (d) {
    d.classList.remove('oculto');
    d.textContent = base === '/'
      ? 'Será criada na Raiz (/) — cria um novo canal/tópico para a pasta.'
      : `Será criada dentro de "${base}" (subpasta, sem criar novo grupo no Telegram).`;
  }
  $('inpNovaPastaTeleDiscoSync').focus();
}
if ($('btNovaPastaTeleDiscoSync')) $('btNovaPastaTeleDiscoSync').onclick = () => {
  const box = $('boxExploradorPastaSync');
  const base = box && !box.classList.contains('oculto') ? pastaSyncExploradorAtual : (($('inpPastaRemotaSync') && $('inpPastaRemotaSync').value) || '/');
  abrirCriacaoPastaSync(base);
};
if ($('btNovaPastaAquiSync')) $('btNovaPastaAquiSync').onclick = () => abrirCriacaoPastaSync(pastaSyncExploradorAtual);
if ($('btCancelarNovaPastaSync')) $('btCancelarNovaPastaSync').onclick = () => {
  $('wrapNovaPastaTeleDiscoSync').classList.add('oculto');
  if ($('dicaOndeNovaPastaSync')) $('dicaOndeNovaPastaSync').classList.add('oculto');
  $('inpNovaPastaTeleDiscoSync').value = '';
};
async function executarCriarPastaTeleDisco() {
  let nome = $('inpNovaPastaTeleDiscoSync').value.trim();
  if (!nome) return toast('Digite o nome da nova pasta.', true);
  if (!nome.startsWith('/')) {
    const base = $('wrapNovaPastaTeleDiscoSync')?.dataset.base || (($('inpPastaRemotaSync') && $('inpPastaRemotaSync').value) || '/');
    nome = (base === '/' ? '' : base) + '/' + nome;
  }
  const r = await chamar($('btConfirmarNovaPastaSync'), 'criarPastaTeleDisco', nome);
  if (r && r.path) {
    $('inpNovaPastaTeleDiscoSync').value = '';
    $('wrapNovaPastaTeleDiscoSync').classList.add('oculto');
    if ($('dicaOndeNovaPastaSync')) $('dicaOndeNovaPastaSync').classList.add('oculto');
    if ($('inpPastaRemotaSync')) $('inpPastaRemotaSync').value = r.path;
    pastaSyncExploradorAtual = r.path;
    if ($('boxExploradorPastaSync') && !$('boxExploradorPastaSync').classList.contains('oculto')) carregarExploradorPastaSync();
    toast(`Pasta "${r.path}" criada no TeleDisco!`);
  }
}
if ($('btConfirmarNovaPastaSync')) $('btConfirmarNovaPastaSync').onclick = executarCriarPastaTeleDisco;
if ($('inpNovaPastaTeleDiscoSync')) $('inpNovaPastaTeleDiscoSync').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); executarCriarPastaTeleDisco(); }
});
let regraVersoesAtual = null;
let itensVersoesCache = [];
let versoesExpandidas = false;

function lerRetencaoSelect(selEl, customEl) {
  const [tipo, valStr] = (selEl?.value || 'ultimas:5').split(':');
  if (valStr === 'custom') {
    const n = Math.max(1, Math.min(500, Math.floor(Number(customEl?.value) || 5)));
    return { retencaoTipo: 'ultimas', retencaoValor: n };
  }
  return { retencaoTipo: tipo, retencaoValor: Number(valStr) || 5 };
}

function aplicarRetencaoNosControles(selEl, customEl, tipo, valor) {
  if (!selEl) return;
  const val = Number(valor) || 5;
  const chave = tipo === 'nenhuma' ? 'nenhuma:0'
    : tipo === 'sempre' ? 'sempre:0'
    : `${tipo}:${val}`;
  const existe = [...selEl.options].some((o) => o.value === chave);
  if (existe) {
    selEl.value = chave;
    if (customEl) customEl.classList.add('oculto');
  } else if (tipo === 'ultimas') {
    selEl.value = 'ultimas:custom';
    if (customEl) {
      customEl.value = String(val);
      customEl.classList.remove('oculto');
    }
  } else {
    selEl.value = 'ultimas:5';
    if (customEl) customEl.classList.add('oculto');
  }
}

if ($('selRetencaoPastaSync')) {
  $('selRetencaoPastaSync').onchange = () => {
    const ehCustom = $('selRetencaoPastaSync').value === 'ultimas:custom';
    if ($('inpRetencaoCustomPastaSync')) $('inpRetencaoCustomPastaSync').classList.toggle('oculto', !ehCustom);
  };
}
if ($('selRetencaoRegraAtual')) {
  $('selRetencaoRegraAtual').onchange = () => {
    const ehCustom = $('selRetencaoRegraAtual').value === 'ultimas:custom';
    if ($('inpRetencaoRegraCustom')) $('inpRetencaoRegraCustom').classList.toggle('oculto', !ehCustom);
  };
}

function renderListaVersoesAtual() {
  const lista = $('listaVersoesPastaSync');
  const resumoEl = $('resumoVersoesPastaSync');
  const btLimpar = $('btLimparVersoesPastaSync');
  if (!lista || !regraVersoesAtual) return;

  const r = regraVersoesAtual;
  const filtro = ($('filtroVersoesPastaSync')?.value || '').trim().toLowerCase();
  const base = r.remoteDir === '/' ? '/' : r.remoteDir.replace(/\/+$/, '');

  const filtrados = itensVersoesCache.filter((item) => {
    if (!filtro) return true;
    return item.path.toLowerCase().includes(filtro);
  });

  const totalVersoes = itensVersoesCache.reduce((acc, it) => acc + (it.versoes ? it.versoes.length : 0), 0);
  const totalBytes = itensVersoesCache.reduce((acc, it) => acc + (it.versoes || []).reduce((s, v) => s + (v.size || 0), 0), 0);
  if (resumoEl) {
    resumoEl.textContent = totalVersoes
      ? `${itensVersoesCache.length} arquivo(s) · ${totalVersoes} versão(ões) antiga(s) · ${fmt(totalBytes)}`
      : 'Nenhuma versão antiga salva para esta pasta.';
  }
  if (btLimpar) btLimpar.classList.toggle('oculto', totalVersoes === 0);

  if (!filtrados.length) {
    lista.innerHTML = itensVersoesCache.length
      ? '<p class="vazio">Nenhum arquivo corresponde ao filtro.</p>'
      : '<p class="vazio">Nenhuma versão antiga salva para esta pasta ainda.</p>';
    return;
  }

  // Agrupar por subpasta relativa
  const grupos = new Map();
  for (const item of filtrados) {
    let rel = item.path;
    if (base !== '/' && rel.toLowerCase().startsWith(base.toLowerCase() + '/')) {
      rel = rel.slice(base.length + 1);
    } else if (base === '/' && rel.startsWith('/')) {
      rel = rel.slice(1);
    }
    const idx = rel.lastIndexOf('/');
    const subpasta = idx >= 0 ? rel.slice(0, idx) : 'Raiz da pasta';
    const nomeArq = idx >= 0 ? rel.slice(idx + 1) : rel;
    if (!grupos.has(subpasta)) grupos.set(subpasta, []);
    grupos.get(subpasta).push({ item, nomeArq });
  }

  lista.innerHTML = '';
  for (const [subpasta, arquivos] of grupos.entries()) {
    const grp = document.createElement('div');
    grp.className = 'versao-pasta-grupo';

    const cab = document.createElement('div');
    cab.className = 'versao-pasta-cab';
    const cabNome = document.createElement('span');
    cabNome.textContent = '📁 ' + subpasta;
    const cabCont = document.createElement('span');
    cabCont.textContent = `${arquivos.length} arquivo(s)`;
    cab.append(cabNome, cabCont);
    grp.appendChild(cab);

    for (const { item, nomeArq } of arquivos) {
      const det = document.createElement('details');
      det.className = 'versao-arquivo-detalhes';
      if (versoesExpandidas || filtrados.length <= 3) det.open = true;

      const sum = document.createElement('summary');
      sum.className = 'versao-arquivo-resumo';
      const nomeEl = document.createElement('span');
      nomeEl.className = 'versao-arquivo-nome';
      nomeEl.textContent = '📄 ' + nomeArq;
      const metaEl = document.createElement('span');
      metaEl.className = 'versao-arquivo-meta';
      const ult = item.versoes[0];
      const badge = document.createElement('span');
      badge.className = 'versao-badge';
      badge.textContent = `${item.versoes.length} ${item.versoes.length === 1 ? 'versão' : 'versões'}`;
      const ultTxt = document.createElement('span');
      ultTxt.textContent = ult ? quando(ult.savedAt) : '';
      metaEl.append(ultTxt, badge);
      sum.append(nomeEl, metaEl);
      det.appendChild(sum);

      const boxItens = document.createElement('div');
      boxItens.className = 'versao-lista-itens';
      item.versoes.forEach((v, idx) => {
        const row = document.createElement('div');
        row.className = 'versao-item-row';
        const info = document.createElement('span');
        info.className = 'regra-sync-meta';
        const tagRec = idx === 0 ? ' · Mais recente' : '';
        info.textContent = `Salva em ${quando(v.savedAt)} · ${fmt(v.size)}${v.enc ? ' · 🔒' : ''}${tagRec}`;

        const acs = document.createElement('div');
        acs.className = 'versao-item-acoes';

        const bRes = document.createElement('button');
        bRes.type = 'button';
        bRes.className = 'prim';
        bRes.textContent = 'Restaurar';
        bRes.onclick = async () => {
          if (!confirm(`Restaurar esta versão de "${nomeArq}" para "${r.localDir}" (sobrescrevendo se existir)?`)) return;
          const ok = await chamar(bRes, 'pastaSyncRestaurarVersao', item.path, v.id, r.id);
          if (ok) toast(`Versão restaurada em: ${ok.destPath}`);
        };

        const bDel = document.createElement('button');
        bDel.type = 'button';
        bDel.className = 'perigo';
        bDel.textContent = 'Apagar';
        bDel.title = 'Remover esta versão antiga do histórico e do Telegram';
        bDel.onclick = async () => {
          if (!confirm(`Apagar permanentemente esta versão antiga de "${nomeArq}"?`)) return;
          const ok = await chamar(bDel, 'pastaSyncRemoverVersao', item.path, v.id);
          if (ok) {
            item.versoes = item.versoes.filter((x) => x.id !== v.id);
            if (!item.versoes.length) {
              itensVersoesCache = itensVersoesCache.filter((x) => x.path !== item.path);
            }
            renderListaVersoesAtual();
            toast('Versão antiga removida.');
          }
        };

        acs.append(bRes, bDel);
        row.append(info, acs);
        boxItens.appendChild(row);
      });
      det.appendChild(boxItens);
      grp.appendChild(det);
    }
    lista.appendChild(grp);
  }
}

async function abrirVersoesRegra(r) {
  const card = $('cartaoVersoesPastaSync');
  const lista = $('listaVersoesPastaSync');
  if (!card || !lista) return;
  regraVersoesAtual = r;
  versoesExpandidas = false;
  if ($('btToggleExpandirVersoes')) $('btToggleExpandirVersoes').textContent = 'Expandir tudo';
  if ($('filtroVersoesPastaSync')) $('filtroVersoesPastaSync').value = '';
  $('titVersoesPastaSync').textContent = `Histórico de versões — ${r.remoteDir}`;
  aplicarRetencaoNosControles($('selRetencaoRegraAtual'), $('inpRetencaoRegraCustom'), r.retencaoTipo, r.retencaoValor);
  card.classList.remove('oculto');
  lista.innerHTML = '<p class="vazio">Carregando versões...</p>';
  const itens = await chamar(null, 'pastaSyncListarVersoes', r.id);
  itensVersoesCache = Array.isArray(itens) ? itens : [];
  renderListaVersoesAtual();
  card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

if ($('filtroVersoesPastaSync')) {
  $('filtroVersoesPastaSync').oninput = () => renderListaVersoesAtual();
}
if ($('btToggleExpandirVersoes')) {
  $('btToggleExpandirVersoes').onclick = () => {
    versoesExpandidas = !versoesExpandidas;
    $('btToggleExpandirVersoes').textContent = versoesExpandidas ? 'Recolher tudo' : 'Expandir tudo';
    renderListaVersoesAtual();
  };
}
if ($('btAplicarRetencaoRegra')) {
  $('btAplicarRetencaoRegra').onclick = async () => {
    if (!regraVersoesAtual) return;
    const { retencaoTipo, retencaoValor } = lerRetencaoSelect($('selRetencaoRegraAtual'), $('inpRetencaoRegraCustom'));
    if (retencaoTipo === 'nenhuma' && itensVersoesCache.length) {
      if (!confirm('Mudar para "Não guardar versões antigas" vai apagar as versões antigas já salvas desta pasta. Continuar?')) return;
    }
    const ok = await chamar($('btAplicarRetencaoRegra'), 'pastaSyncAtualizar', regraVersoesAtual.id, {
      retencaoTipo,
      retencaoValor,
    });
    if (ok) {
      regraVersoesAtual.retencaoTipo = retencaoTipo;
      regraVersoesAtual.retencaoValor = retencaoValor;
      const itens = await chamar(null, 'pastaSyncListarVersoes', regraVersoesAtual.id);
      itensVersoesCache = Array.isArray(itens) ? itens : [];
      renderListaVersoesAtual();
      toast('Limite de versões atualizado!');
    }
  };
}
if ($('btLimparVersoesPastaSync')) {
  $('btLimparVersoesPastaSync').onclick = async () => {
    if (!regraVersoesAtual) return;
    if (!confirm(`Apagar TODAS as versões antigas salvas de "${regraVersoesAtual.remoteDir}"? Os arquivos atuais no TeleDisco não serão afetados.`)) return;
    const ok = await chamar($('btLimparVersoesPastaSync'), 'pastaSyncLimparVersoes', regraVersoesAtual.id);
    if (ok) {
      itensVersoesCache = [];
      renderListaVersoesAtual();
      toast('Histórico de versões limpo.');
    }
  };
}
if ($('btFecharVersoesPastaSync')) $('btFecharVersoesPastaSync').onclick = () => {
  if ($('cartaoVersoesPastaSync')) $('cartaoVersoesPastaSync').classList.add('oculto');
  regraVersoesAtual = null;
};

if ($('btAdicionarPastaSync')) $('btAdicionarPastaSync').onclick = async () => {
  const localDir = $('inpPastaLocalSync').value.trim();
  const remoteDir = ($('inpPastaRemotaSync') && $('inpPastaRemotaSync').value.trim()) || '/';
  if (!localDir) return toast('Escolha a pasta do PC primeiro.', true);
  const { retencaoTipo, retencaoValor } = lerRetencaoSelect($('selRetencaoPastaSync'), $('inpRetencaoCustomPastaSync'));
  const ok = await chamar($('btAdicionarPastaSync'), 'pastaSyncAdicionar', {
    localDir,
    remoteDir,
    modo: $('selModoPastaSync').value,
    estado: $('selEstadoPastaSync') ? $('selEstadoPastaSync').value : 'auto',
    retencaoTipo,
    retencaoValor,
    lixeira: $('chkLixeiraPastaSync').checked,
    recursivo: $('chkRecursivoPastaSync').checked,
    ignorarPastasDev: $('chkIgnorarDevPastaSync') ? $('chkIgnorarDevPastaSync').checked : true,
    minIdadeSeg: Number($('inpIdadePastaSync').value) || 5,
    minTamMB: Number($('inpMinTamPastaSync').value) || 0,
    ignorarExt: $('inpIgnorarExtPastaSync').value.trim(),
  });
  if (ok) {
    $('inpPastaLocalSync').value = '';
    toast('Pasta adicionada à sincronia automática!');
  }
};
if ($('btTogglePastaSync')) $('btTogglePastaSync').onclick = () => {
  const ativoAtual = estado && estado.pastaSync ? estado.pastaSync.ativo : true;
  chamar($('btTogglePastaSync'), 'pastaSyncSetAtivo', !ativoAtual);
};
if ($('btVerificarPastaSync')) $('btVerificarPastaSync').onclick = async () => {
  const n = await chamar($('btVerificarPastaSync'), 'pastaSyncVerificar', null);
  if (n !== null) toast(n ? `${n} arquivo(s) na fila para envio.` : 'Nenhum arquivo pendente no momento.');
};

function renderBridge(br) {
  if (!br) return;
  const b = $('badgeSteamToolkit');
  const inf = $('infoSteamToolkit');
  const bt = $('btConectarSteamToolkit');
  const inp = $('inpPastaSteamToolkit');
  const inst = !!(br.steamToolkit && br.steamToolkit.installed);
  if (inp && br.remoteDir && document.activeElement !== inp && !$('boxExploradorSteamToolkit')?.classList.contains('oculto') === false) {
    if (!inp.dataset.editado) inp.value = br.remoteDir;
  }
  if (b) {
    b.className = inst && br.running ? 'badge-enc' : 'badge-normal';
    b.textContent = !inst
      ? 'SteamToolkitMRM não instalado'
      : br.conectado && br.running
        ? '🟢 Sincronia automática ativa'
        : br.running
          ? '🟢 SteamToolkitMRM detectado'
          : 'Detectado';
  }
  if (inf) {
    inf.textContent = !inst
      ? 'SteamToolkitMRM não encontrado neste PC. Clique abaixo para abrir a página oficial no GitHub e baixar.'
      : br.conectado
        ? `Sincronização automática ativa com "${br.remoteDir || '/SteamBackups'}" (${br.pinnedCount || 0} backup(s) fixado(s) protegido(s)). Sempre que ambos os apps estiverem abertos, a ligação reconecta sozinha.`
        : `Ponte local ativa (${br.pinnedCount || 0} backup(s) fixado(s) protegido(s)). Escolha a pasta e clique abaixo para ativar a sincronia automática.`;
  }
  if (bt) {
    bt.textContent = !inst
      ? '⬇ Baixar SteamToolkitMRM (GitHub)'
      : br.conectado
        ? '🔄 Atualizar pasta / Reconectar SteamToolkitMRM'
        : '🎮 Sincronizar com SteamToolkitMRM';
  }
}

let steamExploradorAtual = '/';

function desenharTrilhaSteam(pasta) {
  const tr = $('steamTrilha');
  if (!tr) return;
  tr.innerHTML = '';
  const segs = pasta === '/' ? [] : pasta.split('/').filter(Boolean);
  const addC = (lbl, pth, atual) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'crumb' + (atual ? ' atual' : '');
    b.textContent = lbl;
    b.onclick = () => { steamExploradorAtual = pth; if ($('filtroExploradorSteam')) $('filtroExploradorSteam').value = ''; carregarExploradorSteam(); };
    tr.appendChild(b);
  };
  addC('Unidade (/)', '/', segs.length === 0);
  let acc = '';
  segs.forEach((seg, i) => {
    acc += '/' + seg;
    const sep = document.createElement('span');
    sep.className = 'sep';
    sep.textContent = '›';
    tr.appendChild(sep);
    addC(seg, acc, i === segs.length - 1);
  });
}

async function carregarExploradorSteam() {
  const el = $('listaExploradorSteam');
  if (!el) return;
  const busca = $('filtroExploradorSteam') ? $('filtroExploradorSteam').value.trim() : '';
  const r = await chamar(null, 'explorarPastaCripto', { pasta: steamExploradorAtual, busca, estado: 'todos' });
  if (!r) return;
  steamExploradorAtual = r.pastaAtual || '/';
  desenharTrilhaSteam(steamExploradorAtual);
  if ($('btSteamSubir')) $('btSteamSubir').disabled = steamExploradorAtual === '/';
  if ($('btUsarPastaAtualSteam')) $('btUsarPastaAtualSteam').textContent = `Usar "${steamExploradorAtual}"`;
  el.innerHTML = '';
  if (!r.pastas.length) {
    el.innerHTML = '<p class="vazio">Nenhuma subpasta aqui. Clique em "Usar esta pasta" ou "+ Nova pasta aqui".</p>';
    return;
  }
  for (const p of r.pastas) {
    if (p.path.toLowerCase() === '/telegram') continue;
    const row = document.createElement('div');
    row.className = 'conv';
    row.innerHTML = '<span class="t"></span><span class="tag"></span>';
    row.querySelector('.t').textContent = '📁 ' + p.name;
    row.querySelector('.tag').textContent = `${p.totalArqs || 0} arquivo(s) · Abrir ›`;
    row.onclick = () => {
      steamExploradorAtual = p.path;
      if ($('filtroExploradorSteam')) $('filtroExploradorSteam').value = '';
      carregarExploradorSteam();
    };
    el.appendChild(row);
  }
}

function abrirCriacaoPastaSteam(baseDir) {
  const w = $('wrapNovaPastaSteamToolkit');
  const d = $('dicaOndeNovaPastaSteam');
  if (!w) return;
  const base = baseDir || (($('inpPastaSteamToolkit') && $('inpPastaSteamToolkit').value) || '/');
  w.dataset.base = base;
  w.classList.remove('oculto');
  if (d) {
    d.classList.remove('oculto');
    d.textContent = base === '/'
      ? 'Será criada na Raiz (/) — cria um novo canal/tópico para a pasta.'
      : `Será criada dentro de "${base}" (subpasta, sem criar novo grupo no Telegram).`;
  }
  $('inpNovaPastaSteamToolkit').focus();
}

if ($('btExplorarPastaSteamToolkit')) $('btExplorarPastaSteamToolkit').onclick = () => {
  const box = $('boxExploradorSteamToolkit');
  if (!box) return;
  const abrindo = box.classList.contains('oculto');
  box.classList.toggle('oculto', !abrindo);
  if (abrindo) {
    steamExploradorAtual = ($('inpPastaSteamToolkit') && $('inpPastaSteamToolkit').value) || '/';
    carregarExploradorSteam();
  }
};
if ($('btFecharExploradorSteam')) $('btFecharExploradorSteam').onclick = () => {
  if ($('boxExploradorSteamToolkit')) $('boxExploradorSteamToolkit').classList.add('oculto');
};
if ($('btSteamSubir')) $('btSteamSubir').onclick = () => {
  if (steamExploradorAtual === '/') return;
  const segs = steamExploradorAtual.split('/').filter(Boolean);
  segs.pop();
  steamExploradorAtual = segs.length ? '/' + segs.join('/') : '/';
  if ($('filtroExploradorSteam')) $('filtroExploradorSteam').value = '';
  carregarExploradorSteam();
};
if ($('btUsarPastaAtualSteam')) $('btUsarPastaAtualSteam').onclick = () => {
  if ($('inpPastaSteamToolkit')) $('inpPastaSteamToolkit').value = steamExploradorAtual;
  if ($('boxExploradorSteamToolkit')) $('boxExploradorSteamToolkit').classList.add('oculto');
};
if ($('filtroExploradorSteam')) $('filtroExploradorSteam').addEventListener('input', () => carregarExploradorSteam());
if ($('btNovaPastaSteamToolkit')) $('btNovaPastaSteamToolkit').onclick = () => {
  const box = $('boxExploradorSteamToolkit');
  const base = box && !box.classList.contains('oculto') ? steamExploradorAtual : (($('inpPastaSteamToolkit') && $('inpPastaSteamToolkit').value) || '/');
  abrirCriacaoPastaSteam(base);
};
if ($('btNovaPastaAquiSteam')) $('btNovaPastaAquiSteam').onclick = () => abrirCriacaoPastaSteam(steamExploradorAtual);
if ($('btCancelarNovaPastaSteam')) $('btCancelarNovaPastaSteam').onclick = () => {
  $('wrapNovaPastaSteamToolkit').classList.add('oculto');
  if ($('dicaOndeNovaPastaSteam')) $('dicaOndeNovaPastaSteam').classList.add('oculto');
  $('inpNovaPastaSteamToolkit').value = '';
};
async function executarCriarPastaSteam() {
  let nome = $('inpNovaPastaSteamToolkit').value.trim();
  if (!nome) return toast('Digite o nome da nova pasta.', true);
  if (!nome.startsWith('/')) {
    const base = $('wrapNovaPastaSteamToolkit')?.dataset.base || (($('inpPastaSteamToolkit') && $('inpPastaSteamToolkit').value) || '/');
    nome = (base === '/' ? '' : base) + '/' + nome;
  }
  const r = await chamar($('btConfirmarNovaPastaSteam'), 'criarPastaTeleDisco', nome);
  if (r && r.path) {
    $('inpNovaPastaSteamToolkit').value = '';
    $('wrapNovaPastaSteamToolkit').classList.add('oculto');
    if ($('dicaOndeNovaPastaSteam')) $('dicaOndeNovaPastaSteam').classList.add('oculto');
    if ($('inpPastaSteamToolkit')) $('inpPastaSteamToolkit').value = r.path;
    steamExploradorAtual = r.path;
    if ($('boxExploradorSteamToolkit') && !$('boxExploradorSteamToolkit').classList.contains('oculto')) carregarExploradorSteam();
    toast(`Pasta "${r.path}" criada no TeleDisco!`);
  }
}
if ($('btConfirmarNovaPastaSteam')) $('btConfirmarNovaPastaSteam').onclick = executarCriarPastaSteam;
if ($('inpNovaPastaSteamToolkit')) $('inpNovaPastaSteamToolkit').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); executarCriarPastaSteam(); }
});

if ($('btConectarSteamToolkit')) $('btConectarSteamToolkit').onclick = async () => {
  const pasta = ($('inpPastaSteamToolkit') && $('inpPastaSteamToolkit').value.trim()) || '/SteamBackups';
  const r = await chamar($('btConectarSteamToolkit'), 'conectarSteamToolkit', pasta);
  if (!r) return;
  if (r.needInstall) toast('Abrindo GitHub do SteamToolkitMRM para download...');
  else toast(`SteamToolkitMRM sincronizado com "${r.remoteDir}"!`);
};
if ($('btVerificarUpdate')) $('btVerificarUpdate').onclick = async () => {
  const info = await chamar($('btVerificarUpdate'), 'verificarAtualizacao', false);
  if (!info) return;
  if (!info.hasUpdate) return toast(`TeleDisco MRM já está atualizado (v${info.currentVersion}).`);
  const msg = info.isPortable
    ? `Nova versão ${info.latestTag} disponível! Abrir a página de download no GitHub?`
    : `Nova versão ${info.latestTag} disponível! Deseja baixar e instalar automaticamente agora?`;
  if (confirm(msg)) {
    const r = await chamar($('btVerificarUpdate'), 'verificarAtualizacao', true);
    if (r && r.installing) toast(`Baixando e instalando ${info.latestTag}... O app será reiniciado.`);
  }
};

// ---------- Meu Drive (Gerenciador completo sem precisar montar disco) ----------
let drivePastaAtual = '/';
let driveJobAtivo = false;
let driveAlvoRenomear = null;
let driveAlvoMover = null;
let driveModoVisao = (typeof localStorage !== 'undefined' && localStorage.getItem('driveModoVisao') === 'blocos') ? 'blocos' : 'lista';

function atualizarToggleDriveVisao() {
  if ($('btDriveModoLista')) $('btDriveModoLista').classList.toggle('ativo', driveModoVisao === 'lista');
  if ($('btDriveModoBlocos')) $('btDriveModoBlocos').classList.toggle('ativo', driveModoVisao === 'blocos');
  if ($('listaDrive')) $('listaDrive').classList.toggle('blocos', driveModoVisao === 'blocos');
}
if ($('btDriveModoLista')) $('btDriveModoLista').onclick = () => {
  driveModoVisao = 'lista';
  try { localStorage.setItem('driveModoVisao', 'lista'); } catch {}
  atualizarToggleDriveVisao();
  carregarDrive();
};
if ($('btDriveModoBlocos')) $('btDriveModoBlocos').onclick = () => {
  driveModoVisao = 'blocos';
  try { localStorage.setItem('driveModoVisao', 'blocos'); } catch {}
  atualizarToggleDriveVisao();
  carregarDrive();
};
atualizarToggleDriveVisao();

function iconePorNomeDrive(nome, enc) {
  const ext = (nome.split('.').pop() || '').toLowerCase();
  const base = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'].includes(ext) ? '🖼️'
    : ['mp4', 'mkv', 'avi', 'mov', 'webm'].includes(ext) ? '🎬'
    : ['mp3', 'wav', 'flac', 'ogg', 'm4a'].includes(ext) ? '🎵'
    : ['zip', 'rar', '7z', 'tar', 'gz'].includes(ext) ? '📦'
    : ['pdf', 'doc', 'docx', 'txt', 'md', 'xls', 'xlsx'].includes(ext) ? '📄'
    : ['exe', 'msi', 'apk', 'bat', 'ps1'].includes(ext) ? '⚙️'
    : '📄';
  return enc ? `🔒 ${base}` : base;
}

function renderDriveJob(job) {
  const card = $('cartaoDriveJob');
  const estava = driveJobAtivo;
  driveJobAtivo = !!job;
  if (!card) return;
  card.classList.toggle('oculto', !job);
  if (job) {
    const pct = job.total ? Math.min(100, (job.done / job.total) * 100) : 100;
    $('driveJobTit').textContent = `Enviando (${job.idx}/${job.totalArqs}): ${job.file}`;
    $('driveJobFill').style.width = `${pct.toFixed(1)}%`;
    $('driveJobInfo').textContent = `${fmt(job.done)} de ${fmt(job.total)} (${pct.toFixed(0)}%)`;
  } else if (estava && telaAtual === 'drive') {
    carregarDrive();
  }
}

function desenharTrilhaDrive(pasta) {
  const tr = $('driveTrilha');
  if (!tr) return;
  tr.innerHTML = '';
  const segs = pasta === '/' ? [] : pasta.split('/').filter(Boolean);
  const addC = (lbl, pth, atual) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'crumb' + (atual ? ' atual' : '');
    b.textContent = lbl;
    b.onclick = () => { drivePastaAtual = pth; if ($('filtroDrive')) $('filtroDrive').value = ''; carregarDrive(); };
    tr.appendChild(b);
  };
  addC('Meu Drive (/)', '/', segs.length === 0);
  let acc = '';
  segs.forEach((seg, i) => {
    acc += '/' + seg;
    const sep = document.createElement('span');
    sep.className = 'sep';
    sep.textContent = '›';
    tr.appendChild(sep);
    addC(seg, acc, i === segs.length - 1);
  });
}

async function carregarDrive() {
  const el = $('listaDrive');
  if (!el) return;
  const busca = $('filtroDrive') ? $('filtroDrive').value.trim() : '';
  const ordem = $('ordemDrive') ? $('ordemDrive').value : 'nome';
  const r = await chamar(null, 'driveListar', { pasta: drivePastaAtual, busca, ordem });
  if (!r) return;
  drivePastaAtual = r.pastaAtual || '/';
  desenharTrilhaDrive(drivePastaAtual);
  if ($('btDriveSubir')) $('btDriveSubir').disabled = drivePastaAtual === '/';
  if ($('driveResumo')) {
    $('driveResumo').textContent = `${r.pastas.length} pasta(s) · ${r.arquivos.length} arquivo(s) · ${fmt(r.totalBytes || 0)}`;
  }

  el.innerHTML = '';
  atualizarToggleDriveVisao();
  const emBlocos = driveModoVisao === 'blocos';
  if (!r.pastas.length && !r.arquivos.length) {
    el.innerHTML = '<p class="vazio">Pasta vazia. Clique em "Enviar arquivos" ou arraste arquivos do PC para cá.</p>';
    return;
  }

  for (const p of r.pastas) {
    const row = document.createElement('div');
    row.className = 'drive-row pasta';
    if (emBlocos) {
      const ico = document.createElement('div');
      ico.className = 'drive-card-icone';
      ico.textContent = '📁';
      row.appendChild(ico);
    }
    const nm = document.createElement('span');
    nm.className = 'drive-nome';
    nm.textContent = emBlocos ? p.name : ('📁 ' + p.name);
    nm.title = p.path;
    const info = document.createElement('span');
    info.className = 'drive-info';
    info.textContent = `${p.totalArqs || 0} arq(s) · ${fmt(p.totalBytes || 0)}`;
    const ac = document.createElement('div');
    ac.className = 'drive-acoes';

    const bBx = document.createElement('button');
    bBx.type = 'button'; bBx.className = 'sec'; bBx.textContent = 'Baixar';
    bBx.onclick = async (ev) => {
      ev.stopPropagation();
      const res = await chamar(bBx, 'baixarParaPc', p.path);
      if (res && res.baixados !== undefined) toast(`${res.baixados} arquivo(s) baixado(s) para: ${res.destino}`);
    };
    ac.appendChild(bBx);

    if (p.path.toLowerCase() !== '/telegram') {
      const bRen = document.createElement('button');
      bRen.type = 'button'; bRen.className = 'sec'; bRen.textContent = 'Renomear';
      bRen.onclick = (ev) => { ev.stopPropagation(); abrirDriveRenomear(p.path, p.name); };

      const bMov = document.createElement('button');
      bMov.type = 'button'; bMov.className = 'sec'; bMov.textContent = 'Mover';
      bMov.onclick = (ev) => { ev.stopPropagation(); abrirDriveMover(p.path, p.name); };

      const bDel = document.createElement('button');
      bDel.type = 'button'; bDel.className = 'perigo'; bDel.textContent = 'Apagar';
      bDel.onclick = async (ev) => {
        ev.stopPropagation();
        if (!confirm(`Apagar a pasta "${p.path}" do TeleDisco?`)) return;
        const isRaiz = p.path.split('/').filter(Boolean).length === 1;
        let apagarTg = false;
        if (isRaiz) apagarTg = confirm(`Deseja também apagar o canal/grupo de "${p.name}" no Telegram?\n\nOK = Apagar também no Telegram\nCancelar = Remover só do Drive`);
        if (await chamar(bDel, 'apagarPastaTeleDisco', p.path, apagarTg)) {
          toast(`Pasta "${p.name}" apagada.`);
          carregarDrive();
        }
      };
      ac.append(bRen, bMov, bDel);
    }

    row.onclick = () => { drivePastaAtual = p.path; if ($('filtroDrive')) $('filtroDrive').value = ''; carregarDrive(); };
    row.append(nm, info, ac);
    el.appendChild(row);
  }

  for (const a of r.arquivos) {
    const row = document.createElement('div');
    row.className = 'drive-row';
    const ic = iconePorNomeDrive(a.name, a.enc);
    if (emBlocos) {
      const ico = document.createElement('div');
      ico.className = 'drive-card-icone';
      ico.textContent = ic;
      row.appendChild(ico);
    }
    const nm = document.createElement('span');
    nm.className = 'drive-nome';
    nm.textContent = emBlocos ? a.name : `${ic} ${a.name}`;
    nm.title = a.path;
    const info = document.createElement('span');
    info.className = 'drive-info';
    info.textContent = `${fmt(a.size)}${a.mtime ? ' · ' + quando(a.mtime) : ''}`;
    const ac = document.createElement('div');
    ac.className = 'drive-acoes';

    const bBx = document.createElement('button');
    bBx.type = 'button'; bBx.className = 'prim'; bBx.textContent = 'Baixar';
    bBx.onclick = async () => {
      const res = await chamar(bBx, 'baixarParaPc', a.path);
      if (res && res.baixados !== undefined) toast(`Arquivo salvo em: ${res.destino}`);
    };
    const bRen = document.createElement('button');
    bRen.type = 'button'; bRen.className = 'sec'; bRen.textContent = 'Renomear';
    bRen.onclick = () => abrirDriveRenomear(a.path, a.name);

    const bMov = document.createElement('button');
    bMov.type = 'button'; bMov.className = 'sec'; bMov.textContent = 'Mover';
    bMov.onclick = () => abrirDriveMover(a.path, a.name);

    const bDel = document.createElement('button');
    bDel.type = 'button'; bDel.className = 'perigo'; bDel.textContent = 'Apagar';
    bDel.onclick = async () => {
      if (!confirm(`Apagar o arquivo "${a.name}" permanentemente?`)) return;
      if (await chamar(bDel, 'driveApagarArquivo', a.path)) {
        toast(`Arquivo "${a.name}" apagado.`);
        carregarDrive();
      }
    };
    ac.append(bBx, bRen, bMov, bDel);
    row.append(nm, info, ac);
    el.appendChild(row);
  }
}

function fecharPaineisDrive() {
  ['wrapDriveNovaPasta', 'wrapDriveRenomear', 'wrapDriveMover'].forEach((id) => {
    if ($(id)) $(id).classList.add('oculto');
  });
}

function abrirDriveRenomear(caminho, nomeAtual) {
  fecharPaineisDrive();
  driveAlvoRenomear = caminho;
  $('titDriveRenomear').textContent = `Renomear "${nomeAtual}"`;
  $('inpDriveRenomear').value = nomeAtual;
  $('wrapDriveRenomear').classList.remove('oculto');
  $('inpDriveRenomear').focus();
  $('inpDriveRenomear').select();
}

async function abrirDriveMover(caminho, nomeAtual) {
  fecharPaineisDrive();
  driveAlvoMover = caminho;
  $('titDriveMover').textContent = `Mover "${nomeAtual}" para...`;
  $('inpDriveMoverDest').value = drivePastaAtual;
  $('wrapDriveMover').classList.remove('oculto');
  const box = $('atalhosDriveMover');
  if (box) {
    box.innerHTML = '';
    const dirs = await chamar(null, 'listarPastasTeleDisco');
    const raizEPrincipais = (dirs || ['/']).filter((d) => d.split('/').filter(Boolean).length <= 1 && d.toLowerCase() !== '/telegram' && d !== caminho);
    for (const d of raizEPrincipais.slice(0, 12)) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'sec';
      b.textContent = d === '/' ? '📁 Raiz (/)' : '📁 ' + d;
      b.onclick = () => { $('inpDriveMoverDest').value = d; };
      box.appendChild(b);
    }
  }
  $('inpDriveMoverDest').focus();
}

if ($('btDriveSubir')) $('btDriveSubir').onclick = () => {
  if (drivePastaAtual === '/') return;
  const segs = drivePastaAtual.split('/').filter(Boolean);
  segs.pop();
  drivePastaAtual = segs.length ? '/' + segs.join('/') : '/';
  if ($('filtroDrive')) $('filtroDrive').value = '';
  carregarDrive();
};
if ($('btDriveAtualizar')) $('btDriveAtualizar').onclick = () => carregarDrive();
if ($('filtroDrive')) $('filtroDrive').addEventListener('input', () => carregarDrive());
if ($('ordemDrive')) $('ordemDrive').addEventListener('change', () => carregarDrive());

if ($('btDriveNovaPasta')) $('btDriveNovaPasta').onclick = () => {
  fecharPaineisDrive();
  $('titDriveNovaPasta').textContent = `Nova pasta dentro de "${drivePastaAtual}"`;
  $('inpDriveNovaPasta').value = '';
  $('wrapDriveNovaPasta').classList.remove('oculto');
  $('inpDriveNovaPasta').focus();
};
if ($('btCancelarDriveNovaPasta')) $('btCancelarDriveNovaPasta').onclick = fecharPaineisDrive;
async function executarDriveNovaPasta() {
  const nome = $('inpDriveNovaPasta').value.trim();
  if (!nome) return toast('Digite o nome da nova pasta.', true);
  const full = nome.startsWith('/') ? nome : (drivePastaAtual === '/' ? '' : drivePastaAtual) + '/' + nome;
  const r = await chamar($('btConfirmarDriveNovaPasta'), 'criarPastaTeleDisco', full);
  if (r && r.path) {
    fecharPaineisDrive();
    toast(`Pasta "${r.path}" criada!`);
    carregarDrive();
  }
}
if ($('btConfirmarDriveNovaPasta')) $('btConfirmarDriveNovaPasta').onclick = executarDriveNovaPasta;
if ($('inpDriveNovaPasta')) $('inpDriveNovaPasta').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); executarDriveNovaPasta(); } });

if ($('btCancelarDriveRenomear')) $('btCancelarDriveRenomear').onclick = fecharPaineisDrive;
async function executarDriveRenomear() {
  if (!driveAlvoRenomear) return;
  const novo = $('inpDriveRenomear').value.trim();
  if (!novo) return toast('Digite o novo nome.', true);
  if (await chamar($('btConfirmarDriveRenomear'), 'driveRenomear', driveAlvoRenomear, novo)) {
    fecharPaineisDrive();
    toast('Renomeado com sucesso!');
    carregarDrive();
  }
}
if ($('btConfirmarDriveRenomear')) $('btConfirmarDriveRenomear').onclick = executarDriveRenomear;
if ($('inpDriveRenomear')) $('inpDriveRenomear').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); executarDriveRenomear(); } });

if ($('btCancelarDriveMover')) $('btCancelarDriveMover').onclick = fecharPaineisDrive;
async function executarDriveMover() {
  if (!driveAlvoMover) return;
  const dest = $('inpDriveMoverDest').value.trim() || '/';
  if (await chamar($('btConfirmarDriveMover'), 'driveMover', driveAlvoMover, dest)) {
    fecharPaineisDrive();
    toast(`Movido para "${dest}"!`);
    carregarDrive();
  }
}
if ($('btConfirmarDriveMover')) $('btConfirmarDriveMover').onclick = executarDriveMover;
if ($('inpDriveMoverDest')) $('inpDriveMoverDest').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); executarDriveMover(); } });

async function enviarCaminhosDrive(caminhos, btn) {
  if (!caminhos || !caminhos.length) return;
  const r = await chamar(btn, 'driveUpload', drivePastaAtual, caminhos);
  if (r && r.enviados !== undefined) {
    toast(`${r.enviados} arquivo(s) enviado(s) para "${drivePastaAtual}"!`);
    carregarDrive();
  }
}
if ($('btDriveEnviarArqs')) $('btDriveEnviarArqs').onclick = async () => {
  const arqs = await chamar(null, 'driveEscolherArquivos');
  if (arqs && arqs.length) await enviarCaminhosDrive(arqs, $('btDriveEnviarArqs'));
};
if ($('btDriveEnviarPasta')) $('btDriveEnviarPasta').onclick = async () => {
  const pasta = await chamar(null, 'driveEscolherPastaUpload');
  if (pasta) await enviarCaminhosDrive([pasta], $('btDriveEnviarPasta'));
};
if ($('btPararDriveJob')) $('btPararDriveJob').onclick = () => chamar($('btPararDriveJob'), 'driveCancelarUpload');

const dropZone = $('dropZoneDrive');
if (dropZone) {
  let dragDepth = 0;
  dropZone.addEventListener('dragenter', (e) => {
    e.preventDefault();
    dragDepth++;
    dropZone.classList.add('drag-over');
    if ($('driveDropBanner')) {
      $('driveDropBanner').textContent = `⬇ Solte arquivos ou pastas aqui para enviar para "${drivePastaAtual}"`;
      $('driveDropBanner').classList.remove('oculto');
    }
  });
  dropZone.addEventListener('dragover', (e) => { e.preventDefault(); });
  dropZone.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) {
      dropZone.classList.remove('drag-over');
      if ($('driveDropBanner')) $('driveDropBanner').classList.add('oculto');
    }
  });
  dropZone.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    dropZone.classList.remove('drag-over');
    if ($('driveDropBanner')) $('driveDropBanner').classList.add('oculto');
    const paths = [];
    for (const f of Array.from(e.dataTransfer?.files || [])) {
      const p = api.caminhoArquivoDrop ? api.caminhoArquivoDrop(f) : (f.path || '');
      if (p) paths.push(p);
    }
    if (!paths.length) return toast('Não consegui ler o caminho dos arquivos soltos. Use "Enviar arquivos".', true);
    await enviarCaminhosDrive(paths, null);
  });
}
