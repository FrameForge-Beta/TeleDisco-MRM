<div align="center">

# ☁️ TeleDisco MRM

**O teu Telegram transformado num HD ilimitado.**

**Unidade virtual no Windows, gerenciador estilo Google Drive, sincronia ultraleve de pastas com histórico de versões, criptografia pós-quântica e integração nativa com o Steam Toolkit MRM.**

[![Versão](https://img.shields.io/badge/Versão-1.0.0-2AABEE?style=for-the-badge&logo=telegram&logoColor=white)](https://github.com/FrameForge-Beta/TeleDisco-MRM/releases/latest)
[![Plataforma](https://img.shields.io/badge/Windows-10_%2F_11_(x64)-0078D6?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/FrameForge-Beta/TeleDisco-MRM/releases/latest)
[![Stack](https://img.shields.io/badge/Electron-Node.js-47848F?style=for-the-badge&logo=electron&logoColor=white)](https://www.electronjs.org/)
[![Criptografia](https://img.shields.io/badge/Criptografia-Pós--Quântica_ML--KEM--1024-8B5CF6?style=for-the-badge&logo=shield&logoColor=white)](#-segurança-e-criptografia-perpétua)
[![Licença](https://img.shields.io/badge/Licença-MIT-00C853?style=for-the-badge)](LICENSE)

<br/>

<img src="docs/screenshot-teledisco.jpg" alt="TeleDisco MRM - Painel Principal" width="900" style="border-radius: 10px; box-shadow: 0 4px 20px rgba(0,0,0,0.5);" />

</div>

---

## 📖 Sobre o Projeto

O **TeleDisco MRM** transforma o armazenamento da tua conta do **Telegram** numa unidade virtual completa no Windows, sem depender de servidores de terceiros. Desenvolvido em **Electron + Node.js**, combina montagem de disco local (WinFsp + rclone), um explorador visual estilo **Google Drive Web**, sincronia de pastas em tempo real com 0% de CPU em repouso e 6 motores criptográficos — tudo numa interface escura moderna e intuitiva.

---

## ✨ Novidades e Funcionalidades Principais

### 1. 💾 Unidade Virtual no Windows (`Unidade`)
- **Telegram como HD local:** Monta todos os teus ficheiros como uma letra de unidade no Explorador de Arquivos do Windows.
- **Controlo completo:** Escolhe o nome do disco virtual, a letra da unidade, montagem automática ao abrir e arranque silencioso na bandeja do sistema.
- **Desempenho afinado:** Streaming direto em memória RAM configurável (poupa escritas no SSD), divisão automática para ficheiros > 2 GB, cache de prévias e pré-carregamento de miniaturas.

### 2. ☁️ Meu Drive (Estilo Google Drive Web)
- **Zero dependência de disco montado:** Navega pelas pastas e gere tudo diretamente no aplicativo, mesmo sem WinFsp ou sem a unidade montada.
- **Lista ou Blocos:** Alterna entre visualização em **`☰ Lista`** e **`⊞ Blocos`**, com pesquisa recursiva e ordenação por nome, data ou tamanho.
- **Ações rápidas & Drag-and-Drop:** Arrasta ficheiros ou pastas inteiras do Windows Explorer direto para a janela para enviar, ou usa **Baixar**, **Renomear**, **Mover** e **Apagar** com 1 clique.

### 3. 🔄 Sincronizar Conversas do Telegram (`Sincronizar`)
- **Traz o que já tens no Telegram:** Sincroniza *Mensagens Salvas*, grupos e canais organizados por categoria em `\Telegram`.
- **Filtros e identificação visual:** Canais criados pelo TeleDisco aparecem destacados com marcador próprio no topo, com filtros rápidos (*Todos*, *Só TeleDisco*, *Só marcados*, *Não marcados*).
- **Multi-computador:** Usa a mesma conta noutro PC — o índice sincroniza automaticamente entre máquinas.

### 4. 📂 Sincronia de Pastas do PC (`Sincronia de Pastas`)
- **Monitorização ultraleve (0% CPU em repouso):** Usa notificações nativas do Windows (`fs.watch`), sem loops pesados de polling.
- **Dois modos de envio:**
  - **Mover (otimizador de disco):** Envia para o TeleDisco e remove do PC (ou manda para a **Lixeira do Windows**) **somente após** confirmar o envio completo e salvar o índice.
  - **Espelhar / Copiar:** Mantém os ficheiros nas duas pastas, detetando e enviando alterações automaticamente.
- **Histórico de versões estilo GitHub:** Guarda versões antigas num ficheiro separado (`versoes.json`) para nunca pesar no `indice.json` — escolhe entre últimas 5/10 versões, 30/90 dias, para sempre ou só versão atual, e restaura qualquer versão ou ficheiro apagado no PC.
- **Automático, Manual ou Pausado + filtro dev:** Ignora automaticamente downloads incompletos (`.crdownload`, `.part`, `.tmp`) e pastas pesadas de programação (`node_modules`, `.git`, `dist`, `build`, `__pycache__`).

### 5. 🔗 Partilha de Arquivos (`Partilha de Arquivos`)
- Partilha ficheiros ou pastas inteiras com **prazo de expiração**, **limite de downloads** e **PIN/senha opcional** via Link Web P2P temporário ou Passe `.tdshare`.

### 6. 🔐 Criptografia e Recuperação Offline (`Criptografia` & `Descriptografar`)
- **6 motores criptográficos:** AES-128, ChaCha20, AES-256, Cascata Dupla e **Pós-Quântica (NIST ML-KEM-1024)** — aplicável a toda a unidade ou apenas a pastas específicas (ex.: `/Cofre`).
- **Recuperação 100% offline:** Descriptografa ficheiros `.enc` com a tua senha **ou** remonta partes normais sem senha (`.parte001`, `.parte002`...) baixadas direto do Telegram.
- **Acesso perpétuo garantido:** Exporta um ficheiro `.html` autónomo com todos os 6 motores embutidos que abre em qualquer navegador de PC ou telemóvel sem internet.

### 7. 🎮 Integração Nativa com Steam Toolkit MRM (`Configurações → Integrações`)
- Ponte local segura (`127.0.0.1` + token) que liga diretamente ao **[Steam Toolkit MRM](https://github.com/FrameForge-Beta/SteamToolkitMRM)**.
- Recebe backups da Steam na pasta que escolheres (ex.: `/SteamBackups`) e **protege automaticamente backups fixados (`◆ Fixado`)** contra qualquer limpeza.
- Foto do ícone do TeleDisco aplicada automaticamente nos canais/supergrupos criados pelo app (nunca altera grupos externos sincronizados).

---

## 🛠️ Tecnologias Utilizadas

| Componente | Tecnologia | Descrição |
|---|---|---|
| **Runtime & Desktop** | **Electron · Node.js** | Aplicação desktop multi-janela com isolamento de contexto e preload seguro. |
| **API do Telegram** | **MTProto (GramJS)** | Envio/descarga direta por streaming em partes paralelas até 2 GB por parte. |
| **Montagem de Disco** | **WebDAV local · rclone · WinFsp** | Expõe o índice como letra de unidade nativa no Explorador de Arquivos do Windows. |
| **Criptografia** | **Node `crypto` · ML-KEM-1024** | 6 motores criptográficos locais + descriptografador portátil em HTML offline. |
| **Sincronia de Pastas** | **`fs.watch` nativo + `versoes.json`** | Notificações do kernel do Windows com fila sequencial e histórico separado. |
| **Empacotamento** | **Inno Setup 6 (LZMA2) · ZIP** | Instalador Windows sem necessidade de administrador e versão portátil. |

---

## 📁 Estrutura do Projeto

```text
TeleDisco-MRM/
├── assets/          # Ícones e descriptografador portátil offline (.html)
├── docs/            # Capturas de ecrã e documentação
├── installer/       # Script Inno Setup 6 (TeleDiscoMRM.iss)
├── renderer/        # Interface (index.html, style.css, app.js)
├── src/
│   ├── bridge.js        # Ponte HTTP local segura <-> Steam Toolkit MRM
│   ├── cripto.js        # 6 motores criptográficos e recuperação offline
│   ├── engine.js        # Orquestrador principal (Meu Drive, índice, downloads)
│   ├── index-store.js   # Árvore virtual de pastas/ficheiros (indice.json)
│   ├── pasta-sync.js    # Monitor ultraleve de pastas do PC (fs.watch)
│   ├── pastas.js        # Gestão de canais privados e Supergrupo com tópicos
│   ├── partilha.js      # Partilhas temporárias P2P e passes .tdshare
│   ├── telegram.js      # Cliente MTProto, streaming e foto automática de canais
│   ├── versoes-store.js # Histórico de versões estilo GitHub (versoes.json)
│   └── webdav.js        # Servidor WebDAV local para montagem da unidade
├── main.js          # Processo principal Electron, IPC e bandeja
└── preload.js       # Ponte segura contextBridge + drag & drop
```

---

## 🛡️ Segurança e Criptografia Perpétua

- ✔️ **Zero servidores intermediários:** Os ficheiros vão diretamente do teu PC para a tua própria conta privada do Telegram.
- ✔️ **Criptografia local antes do envio:** O Telegram só vê blocos cifrados quando a criptografia está ativa.
- ✔️ **Recuperação sem depender do app:** O ficheiro `.html` exportável garante acesso aos teus ficheiros para sempre, mesmo offline.
- ✔️ **Proteção dos teus grupos:** Canais externos sincronizados manualmente nunca têm mensagens apagadas nem foto alterada.

---

## 🚀 Como Instalar ou Compilar

### Opção 1: Instalador Oficial (Recomendado)
1. Acede às [Releases](https://github.com/FrameForge-Beta/TeleDisco-MRM/releases/latest).
2. Transfere e executa **`TeleDisco-MRM-Setup.exe`**.
3. Inicia sessão no Telegram por QR Code ou número de telefone.

### Opção 2: Versão Portátil
1. Transfere **`TeleDisco-MRM-Portatil.zip`** nas [Releases](https://github.com/FrameForge-Beta/TeleDisco-MRM/releases/latest).
2. Extrai para qualquer pasta e executa **`TeleDisco MRM.exe`**.

### Opção 3: Executar a partir do Código-Fonte
Requer **Node.js 20+** e credenciais próprias da API do Telegram (`my.telegram.org`):

```powershell
git clone https://github.com/FrameForge-Beta/TeleDisco-MRM.git
cd TeleDisco-MRM
npm install
$env:TELEDISCO_API_ID="SEU_API_ID"
$env:TELEDISCO_API_HASH="SEU_API_HASH"
npm start
```

---

## 📄 Licença

Este projeto está licenciado sob os termos da **Licença MIT**. Consulta o ficheiro [LICENSE](LICENSE) para mais detalhes.
