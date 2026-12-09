# TeleDisco MRM

**Transforme o seu Telegram num disco virtual ilimitado no Windows — com gerenciador estilo Google Drive, sincronia automática de pastas, histórico de versões, criptografia pós-quântica e integração nativa com o Steam Toolkit MRM.**

![Interface do TeleDisco MRM](./docs/screenshot-teledisco.jpg)

---

## Download

Baixe a versão mais recente em [GitHub Releases](https://github.com/FrameForge-Beta/TeleDisco-MRM/releases/latest):

- **Instalador Windows (`TeleDisco-MRM-Setup.exe`):** Instalação rápida para o utilizador atual (sem precisar de permissões de administrador), com atalho opcional na área de trabalho e desinstalador.
- **Versão Portátil (`TeleDisco-MRM-Portatil.zip`):** Basta extrair e executar `TeleDisco MRM.exe` em qualquer pasta ou pen drive.

---

## Funcionalidades Principais

### 1. Unidade Virtual no Windows (`Unidade`)
- **Telegram como HD local:** Monta o seu armazenamento no Telegram como uma letra de unidade no Explorador de Arquivos do Windows (via WinFsp + rclone ou modo nativo).
- **Personalização completa:** Escolha o nome do disco virtual, a letra da unidade, montagem automática ao abrir e arranque silencioso na bandeja do Windows.
- **Transferências otimizadas:** Envio em streaming por RAM configurável (sem desgastar o SSD com ficheiros temporários, ou com divisão automática para ficheiros > 2 GB), cache de prévias e pré-carregamento de miniaturas.

### 2. Meu Drive (Estilo Google Drive Web)
- **Gestão completa sem montar o disco:** Navegue por pastas, envie ficheiros ou pastas inteiras por botão ou **arrastar e soltar (*drag & drop*)**, baixe direto para o PC, renomeie, mova e apague sem precisar montar a unidade.
- **Visualização em Lista ou Blocos:** Alterne entre `☰ Lista` e `⊞ Blocos` com busca recursiva e ordenação por nome, data ou tamanho.

### 3. Sincronizar Conversas do Telegram (`Sincronizar`)
- **Importe ficheiros que já estão no Telegram:** Selecione Mensagens Salvas, grupos e canais para aparecerem organizados por categoria na pasta `\Telegram` da unidade.
- **Filtros e organização inteligente:** Canais criados pelo TeleDisco são identificados visualmente com marcador próprio e organizados no topo, com filtros rápidos (*Todos*, *Só TeleDisco*, *Só marcados*, *Não marcados*).
- **Multi-computador:** Use a mesma conta noutro PC — o índice sincroniza automaticamente entre dispositivos.

### 4. Sincronia de Pastas do PC (`Sincronia de Pastas`)
- **Monitoramento ultraleve (0% CPU em repouso):** Usa notificações nativas do Windows (`fs.watch`) para detetar novos ficheiros ou modificações sem polling contínuo.
- **Dois modos de operação:**
  - **Mover (otimizador de disco):** Envia para o TeleDisco e remove o original do PC (ou manda com segurança para a Lixeira do Windows) **somente após** confirmar o upload completo e salvar o índice.
  - **Espelhar / Copiar:** Mantém os ficheiros nas duas pastas, atualizando modificações automaticamente.
- **Histórico de versões estilo GitHub:** Guarde versões antigas num índice separado (`versoes.json`) para não pesar na unidade — escolha entre últimas 5/10 versões, 30/90 dias, para sempre ou apenas versão atual, e restaure qualquer versão anterior ou ficheiros apagados com 1 clique.
- **Automático, Manual ou Pausado + filtro dev:** Ignora automaticamente ficheiros em download (`.crdownload`, `.part`, `.tmp`) e pastas pesadas de código (`node_modules`, `.git`, `dist`, `build`, `__pycache__`).

### 5. Partilha de Arquivos (`Partilha de Arquivos`)
- Compartilhe ficheiros ou pastas inteiras com **prazo de expiração**, **limite de downloads** e **PIN/senha opcional** via Link Web P2P temporário ou Passe TeleDisco (`.tdshare`).

### 6. Criptografia de Ponta e Recuperação Perpétua (`Criptografia` & `Descriptografar`)
- **6 motores criptográficos:** AES-128, ChaCha20, AES-256, Cascata Dupla e **Pós-Quântica (NIST ML-KEM-1024)** — configurável para tudo ou apenas para pastas específicas (ex.: `/Cofre`).
- **Recuperação 100% offline:** Descriptografe ficheiros `.enc` com sua senha **ou** junte partes normais (`.parte001`, `.parte002`...) baixadas direto do Telegram sem internet.
- **Garantia de acesso perpétuo:** Exporte um ficheiro `.html` portátil com todos os motores criptográficos embutidos que funciona em qualquer navegador de PC ou telemóvel mesmo se o app deixar de existir.

### 7. Organização no Telegram e Integração com Steam Toolkit MRM (`Configurações`)
- **Canais privados ou Supergrupo único com Tópicos:** Escolha como as pastas ficam organizadas no Telegram (com migração assistida e foto automática do ícone do TeleDisco nos canais criados pelo app — sem tocar em grupos externos).
- **Integração nativa com [Steam Toolkit MRM](https://github.com/FrameForge-Beta/SteamToolkitMRM):** Na sub-aba **Configurações → Integrações**, ligue os dois apps por ponte local segura para receber backups da Steam automaticamente e proteger backups fixados (`◆ Fixado`) contra exclusão.

---

## Requisitos
- Windows 10 ou Windows 11 (64-bit).
- Conta no Telegram (login via QR Code ou número de telefone).
- *(Opcional)* **WinFsp** para montar a unidade em modo completo no Explorador de Arquivos (o próprio app oferece instalação assistida).
