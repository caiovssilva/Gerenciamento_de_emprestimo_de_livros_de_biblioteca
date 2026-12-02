# Biblioteca narceu de paiva filho — Campus Aracruz

> README de apoio do backend. Atualização documental: 2026-09-14. O comportamento atual deve ser conferido em `backend/app.py` e [`auditoria-documentacao.md`](../auditoria-documentacao.md).

Sistema completo de gerenciamento de biblioteca escolar com empréstimos, acervo, alunos, QR Code e relatórios.

**Stack:** Python 3.11+ · Flask · JavaScript Vanilla · Supabase (PostgreSQL) · Chart.js

---

## Sumário

1. [Pré-requisitos](#pré-requisitos)
2. [Instalação](#instalação)
3. [Rodando o projeto](#rodando-o-projeto)
4. [Login](#login)
5. [O que testar](#o-que-testar)
6. [Como funciona a conexão backend ↔ frontend](#como-funciona-a-conexão-backend--frontend)
7. [Modo offline](#modo-offline)
8. [Estrutura de pastas](#estrutura-de-pastas)
9. [Endpoints da API](#endpoints-da-api)
10. [Problemas comuns](#problemas-comuns)

---

## Pré-requisitos

| Ferramenta | Versão mínima | Download |
|------------|--------------|---------|
| Python | 3.11 | [python.org/downloads](https://www.python.org/downloads/) |
| Git | qualquer | [git-scm.com](https://git-scm.com/) |

Verifique antes de começar:
```bash
python --version   # deve mostrar 3.11 ou superior
git --version
```

---

## Instalação

### 1. Clone o repositório

```bash
git clone https://github.com/SEU-USUARIO/SEU-REPOSITORIO.git
cd SEU-REPOSITORIO
```

### 2. Crie o ambiente virtual Python

O ambiente virtual isola as dependências do projeto e evita conflitos com outros projetos Python instalados no seu computador.

**Windows (Prompt de Comando ou PowerShell):**
```bash
python -m venv venv
venv\Scripts\activate
```

**macOS / Linux:**
```bash
python3 -m venv venv
source venv/bin/activate
```

Você saberá que o ambiente está ativo quando o terminal mostrar `(venv)` no início da linha.

### 3. Instale as dependências

```bash
pip install -r backend/requirements.txt
```

Para usar a biblioteca oficial da OpenAI com a API compatível do Groq:

```bash
pip install openai
```

Para carregar variáveis de ambiente a partir de um arquivo `.env` (opcional):

```bash
pip install python-dotenv
```

> ⏳ Pode demorar 2–3 minutos na primeira vez. Os pacotes `opencv` e `pillow` são pesados.

### 4. Configure as variáveis de ambiente

O arquivo `backend/.env` não deve ser versionado. Configure as credenciais por Secrets do Codespaces ou por um arquivo local ignorado pelo Git.

O modo **Autoatendimento** exige `SECRET_KEY` com valor aleatório e exclusivo (não use a chave padrão de desenvolvimento). Opcionalmente, configure também `SELF_SERVICE_SECRET_KEY` para assinar os tokens de histórico separadamente. Gere os valores com `python -c "import secrets; print(secrets.token_urlsafe(48))"`. Sem uma `SECRET_KEY` segura, o login de autoatendimento retorna `503`; seus tokens expiram em 30 minutos.

Se quiser usar seu próprio banco Supabase:
```bash
cp backend/.env.example backend/.env
# Edite backend/.env com suas credenciais, se não usar Secrets do Codespaces
```

### Consulta de ISBN e leitura visual

A busca manual consulta Google Books e a API da Open Library em paralelo; se os resultados forem incompletos, tenta também a página do Google Books e a busca estruturada da Open Library. A busca do ISBNsearch foi removida porque o serviço devolvia uma página de bloqueio em vez de metadados. O modo scanner também usa Groq como fonte de sugestão. O ISBNdb pode ser habilitado com `ISBNDB_API_KEY` nas variáveis de ambiente do backend. Para ativá-lo no Render, adicione essa variável em **Environment** com uma chave obtida no ISBNdb. Configure também `GOOGLE_BOOKS_API_KEY` no Render para usar sua própria cota da API Google Books. Se nenhuma fonte encontrar o ISBN, a tela oferece o preenchimento manual; se todas estiverem indisponíveis, a busca indica indisponibilidade temporária.

Na câmera do cadastro de livros, escolha `Groq Vision` ou `OpenAI Vision`; a opção fica salva neste navegador. A leitura local de códigos de barras continua disponível via `pyzbar` no backend e `BarcodeDetector` no navegador, sem depender do provedor de visão.

Em Linux, o leitor `pyzbar` também precisa da biblioteca nativa `libzbar` instalada no sistema (Ubuntu/Debian: `sudo apt install libzbar0`). Sem ela, a leitura local do backend fica indisponível; o navegador ainda pode usar o `BarcodeDetector` quando suportado.

Para usar Groq, configure `GROQ_API_KEY` (também são aceitos `GROQ_API` e `API_GROQ`) e, opcionalmente, `GROQ_VISION_MODEL`. Para OpenAI, configure `OPENAI_API_KEY` e, opcionalmente, `OPENAI_VISION_MODEL` (padrão `gpt-4o-mini`). `ISBN_VISION_PROVIDER` define o padrão da API quando nenhum provedor é enviado (`groq` ou `openai`). As chaves devem ficar apenas no backend. Também é possível definir `GROQ_MODEL` e `GOOGLE_BOOKS_API_KEY` para a consulta de metadados.

Para usar a biblioteca OpenAI com a API compatível do Groq, utilize:

```text
Base URL: https://api.groq.com/openai/v1
API Key: variável de ambiente GROQ_API_KEY
```

Nunca coloque chaves reais no código, no frontend, em `backend/.env.example` ou em relatórios. Depois de alterar um Secret, reinicie o terminal e o servidor Flask.

---

## Rodando o projeto

Com o ambiente virtual ativo, execute:

```bash
python backend/app.py
```

Você verá no terminal:
```
🚀 Biblioteca narceu de paiva filho v3 — http://localhost:5000
[supabase] ✅ Conectado com sucesso.
```

**ou** (se o Supabase não estiver disponível):
```
🚀 Biblioteca narceu de paiva filho v3 — http://localhost:5000
[supabase] ⚠️  Falha: ... — aguardando conexão real.
```

O backend continuará respondendo, mas o sistema aguardará a conexão com o Supabase antes de liberar o acesso. Abra **http://localhost:5000** no navegador.

> O backend serve o frontend automaticamente. Não é necessário abrir nenhum outro servidor.

### Deploy no Render

Configure o serviço Web com o diretório raiz do repositório, comando de build `pip install -r requirements.txt` e comando de inicialização `gunicorn --chdir backend --worker-class gthread --workers 1 --threads 16 --timeout 120 app:app`. O endpoint SSE mantém conexões abertas; o worker `gthread` evita que uma dessas conexões bloqueie as demais requisições. Defina o **Health Check Path** como `/api/health`; essa rota confirma que o Flask está respondendo sem depender do Supabase. Configure também `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` (ou `SUPABASE_KEY`) e uma `SECRET_KEY` segura nas variáveis de ambiente do serviço. `/api/ready` verifica a conexão do banco e retorna `503` quando o Supabase não está disponível; não a use como health check do Render.

Para compartilhar os mesmos dados entre a execução local e o Render, configure
`SUPABASE_URL` nos dois ambientes para o mesmo projeto Supabase. Eventos SSE
são locais a cada processo; a interface também consulta o banco compartilhado
a cada 30 segundos para refletir alterações feitas em outros processos ou
instâncias. Projetos Supabase diferentes mantêm bases independentes.

As configurações do Autoatendimento também são compartilhadas no Supabase.
Em bancos já existentes, execute
[`database_migrations/001_configuracoes_sistema.sql`](../database_migrations/001_configuracoes_sistema.sql)
no SQL Editor antes de atualizar o backend. Na primeira leitura, as opções do
arquivo legado `backend/data/self_service_settings.json` são importadas para a
tabela compartilhada.

Para arquivar livros sem apagar seu histórico de empréstimos, em bancos já
existentes execute
[`database_migrations/002_livros_soft_delete.sql`](../database_migrations/002_livros_soft_delete.sql)
no SQL Editor antes de atualizar o backend.

---

## Login

O sistema possui **três jeitos de entrar**:

### 1. Usuário e senha (administradores)

| Usuário | Senha | Papel |
|---------|-------|-------|
| `admin` | `senha configurada no backend` | Administrador (acesso total) |
| `biblioteca` | `senha configurada no backend` | Bibliotecária (acesso total) |

Esses são os usuários "reais" do sistema. Em **Configurações → Minha carteirinha de acesso**, qualquer um deles pode gerar uma **carteirinha PNG** com seu nome, usuário e um **QR Code** que permite entrar direto na tela de login sem digitar nada (botão "Entrar com carteirinha").

### 2. Carteirinha com QR Code (Bibliotecário)

Qualquer **aluno** pode receber o título de **Bibliotecário** — veja [Acesso de Bibliotecário](#acesso-de-bibliotecário-para-alunos) abaixo. Depois disso, ele entra escaneando a própria carteirinha (QR) na tela de login, vendo a mensagem **"Você entrou como Bibliotecário"**.

### 3. Autoatendimento (aluno)

A opção fica logo abaixo de **"Entrar com carteirinha (QR Code)"**. Ela abre uma tela dedicada com apenas o botão de câmera; após a leitura, o aluno recebe acesso somente à aba **Histórico**, com os dados associados à própria carteirinha. A sessão não carrega a store administrativa, e as demais APIs, operações e dados de outros alunos permanecem bloqueados.

---

## Acesso de Bibliotecário (para alunos)

Em **Alunos**, cada linha tem um botão **"Permitir acesso"** (ícone de carteirinha). Ao clicar:

- O aluno ganha o **título de Bibliotecário** (badge verde aparece ao lado do nome).
- A partir daí, ele pode entrar no sistema **escaneando a própria carteirinha** na tela de login.
- Clique no mesmo botão (agora vermelho) para **revogar** o acesso quando necessário.

### O que um Bibliotecário pode fazer

| Ação | Permitido? |
|------|-----------|
| Ver o acervo (Acervo) | ✅ |
| Cadastrar / editar / excluir livros | ❌ |
| Registrar novo empréstimo ("pegar") | ✅ |
| Registrar devolução | ✅ |
| Renovar empréstimo | ✅ |
| Cadastrar/editar Alunos, Salas, Gêneros | ❌ |
| Relatórios / Configurações | ❌ |

O menu lateral mostra apenas **Painel, Empréstimos e Acervo** para o Bibliotecário — as demais opções ficam ocultas.

---

## Câmera no topo (canto superior direito)

Em qualquer página do sistema, há um botão de **câmera** no topo direito. Ao clicar:

1. A câmera do dispositivo abre para ler um **QR Code**.
2. Se o código for a **carteirinha de um aluno**, abre o **Histórico do aluno** com:
   - Dados do aluno (nome, turma, sala, status).
   - **Empréstimos ativos**, cada um com botões **Renovar** e **Devolver**.
   - Um bloco **"Pegar livro emprestado"** para registrar um novo empréstimo na hora (buscar por título/ISBN ou escanear o livro).
   - Histórico completo de empréstimos anteriores.
3. Se o código for de um **livro**, mostra a disponibilidade de exemplares.

---

## O que testar

O projeto já vem com **dados de demonstração** prontos nos arquivos `backend/data/`.

| Funcionalidade | Como acessar |
|----------------|--------------|
| **Painel** | Tela inicial após login — métricas e empréstimos ativos |
| **Empréstimo atrasado** | Painel — aparece em vermelho (2 alunos com atraso) |
| **Devolver livro** | Painel → botão "Devolver" em qualquer linha |
| **Acervo** | Menu "Acervo" — 8 livros com gêneros e exemplares |
| **Novo livro** | Acervo → botão "Novo livro" — gera QR Code automaticamente |
| **Ver exemplares** | Acervo → botão `[lista]` em qualquer livro |
| **QR Code** | Acervo → botão `[qr]` — gera QR para impressão |
| **Cartão** | Acervo → botão `[impressora]` — abre cartão imprimível |
| **Alunos** | Menu "Alunos" — 6 alunos em 3 turmas |
| **Permitir acesso (Bibliotecário)** | Alunos → botão `[carteirinha]` em qualquer linha |
| **Histórico do aluno (com ações)** | Alunos → botão `[relógio]`, ou escanear a carteirinha na câmera do topo |
| **Renovar empréstimo** | Histórico do aluno → botão "Renovar" em um empréstimo ativo |
| **Pegar livro pelo histórico** | Histórico do aluno → bloco "Pegar livro emprestado" |
| **Câmera do topo** | Qualquer página → ícone de câmera no canto superior direito |
| **Novo empréstimo** | Menu "Empréstimos" → aba "Novo" → buscar livro pelo ISBN ou título → buscar aluno |
| **Minha carteirinha (admin)** | Configurações → "Gerar minha carteirinha" — gera PNG com nome, senha e QR de login |
| **Login por QR Code** | Tela de login → "Entrar com carteirinha (QR Code)" |
| **Salas** | Menu "Salas" — 3 salas cadastradas |
| **Gêneros** | Menu "Gêneros" — 5 gêneros com cores |
| **Relatórios** | Menu "Relatórios" — gráficos com atualização automática a cada 15s |
| **Exportar CSV** | Relatórios → botões "Exportar atrasados" e "Exportar histórico" |
| **Importar alunos** | Alunos → arrastar arquivo `.csv` na área indicada |
| **Testar conexão** | Menu "Configurações" → botão "Testar conexão" |

### Dados de demonstração incluídos

- **8 livros** — Informática, Literatura Brasileira, Matemática, Engenharia, Ficção Científica
- **6 alunos** — 3 turmas (INFO3A, ELET2B, EDIF1C) e 3 salas
- **6 empréstimos** — 2 ativos, 2 atrasados (em vermelho), 2 devolvidos
- **5 gêneros** com cores e ícones
- **3 salas** com capacidade

---

## Como funciona a conexão backend ↔ frontend

O backend Flask serve o frontend diretamente. Quando você acessa `http://localhost:5000`:

```
Navegador → http://localhost:5000
    ↓
Backend Flask (porta 5000)
    ├── GET /             → serve frontend/index.html
    ├── GET /assets/...   → serve arquivos CSS/JS do frontend
    └── GET /api/...      → responde com JSON (API)
```

O frontend descobre automaticamente onde está o backend:
```js
// assets/js/api.js
const API_BASE = window.location.origin + "/api";
// Em desenvolvimento: http://localhost:5000/api
// Em produção: https://seu-servidor.com/api
```

Isso significa que **não é necessário configurar nenhuma URL** — o sistema funciona em qualquer servidor ou porta automaticamente.

---

## Dependência do banco

O sistema depende do Supabase e não usa os arquivos JSON como fonte de dados em execução. Se o banco estiver indisponível, a API retorna `503` e o frontend mostra uma tela de espera, tentando novamente a cada 3 segundos:

| Arquivo | Conteúdo |
|---------|---------|
| `livros.json` | Acervo de livros |
| `alunos.json` | Cadastro de alunos |
| `emprestimos.json` | Histórico de empréstimos |
| `salas.json` | Salas cadastradas |
| `generos.json` | Gêneros de livros |

Os arquivos em `backend/data/` são apenas dados históricos de desenvolvimento e não são usados como fallback pela aplicação.

> **Colunas obrigatórias:** o Supabase deve conter `is_librarian boolean default false` em `alunos` e `renovacoes integer default 0` em `emprestimos`.

---

## Estrutura de pastas

Para entender a arquitetura e seguir uma requisição passo a passo, consulte o
[Guia para entender o backend](./GUIA_ENTENDENDO_BACKEND.md).

```
.
├── README.md
├── .gitignore
├── backend/
│   ├── app.py                  ← entrada do servidor Flask
│   ├── requirements.txt        ← dependências Python
│   ├── .env                    ← credenciais (não vai ao GitHub)
│   ├── .env.example            ← modelo de credenciais
│   ├── api/
│   │   ├── _helpers.py         ← funções compartilhadas (leitura JSON, etc.)
│   │   ├── books.py            ← CRUD livros
│   │   ├── students.py         ← CRUD alunos + importação CSV
│   │   ├── loans.py            ← empréstimos e devoluções
│   │   ├── reports.py          ← gráficos e exportação CSV
│   │   ├── rooms.py            ← CRUD salas
│   │   └── genres.py           ← CRUD gêneros
│   ├── scanner/
│   │   └── routes.py           ← QR Code: geração, leitura e cartão PNG
│   ├── utils/
│   │   ├── supabase_client.py  ← conexão Supabase + modo offline
│   │   └── helpers.py          ← datas, IDs, status de empréstimo
│   └── data/                   ← dados locais (fallback offline)
│       ├── livros.json
│       ├── alunos.json
│       ├── emprestimos.json
│       ├── salas.json
│       └── generos.json
└── frontend/
    ├── index.html              ← SPA (página única)
    └── assets/
        ├── css/main.css
        └── js/
            ├── api.js          ← comunicação com o backend
            ├── app.js          ← autenticação, navegação, empréstimo
            ├── store.js        ← estado global + localStorage
            ├── utils.js        ← datas, toast, modal, DOM
            ├── charts.js       ← gráficos Chart.js
            ├── qr-scanner.js   ← câmera do browser → QR
            └── pages/
                ├── books.js
                ├── students.js
                ├── loans.js
                ├── rooms.js
                └── genres.js
```

---

## Endpoints da API

| Método | Rota | Descrição |
|--------|------|-----------|
| GET | `/api/health` | Liveness do backend, independente do banco (health check do Render) |
| GET | `/api/ready` | Prontidão do Supabase (`200` conectado; `503` indisponível) |
| GET | `/api/books/` | Listar livros (filtros: `q`, `genre`) |
| POST | `/api/books/` | Criar livro |
| PUT | `/api/books/<id>` | Editar livro |
| DELETE | `/api/books/<id>` | Excluir livro |
| GET | `/api/students/` | Listar alunos (filtros: `q`, `class`, `sala_id`) |
| POST | `/api/students/` | Criar aluno |
| PUT | `/api/students/<id>` | Editar aluno |
| DELETE | `/api/students/<id>` | Excluir aluno |
| PATCH | `/api/students/<id>/access` | Conceder/revogar acesso de Bibliotecário |
| POST | `/api/students/import/csv` | Importar alunos em lote |
| GET | `/api/loans/` | Listar empréstimos (filtro: `status`) |
| POST | `/api/loans/` | Criar empréstimo |
| POST | `/api/loans/<id>/return` | Registrar devolução |
| POST | `/api/loans/<id>/renew` | Renovar empréstimo (estende prazo, `dias` no body) |
| GET | `/api/reports/chart-summary` | Dados para gráfico de pizza |
| GET | `/api/reports/top-books` | Top livros mais emprestados |
| GET | `/api/reports/by-class` | Empréstimos por turma |
| GET | `/api/reports/export/overdue` | CSV — empréstimos atrasados |
| GET | `/api/reports/export/all` | CSV — histórico completo |
| GET | `/api/rooms/` | Listar salas |
| POST | `/api/rooms/` | Criar sala |
| PUT | `/api/rooms/<id>` | Editar sala |
| DELETE | `/api/rooms/<id>` | Excluir sala |
| GET | `/api/genres/` | Listar gêneros |
| POST | `/api/genres/` | Criar gênero |
| PUT | `/api/genres/<id>` | Editar gênero |
| DELETE | `/api/genres/<id>` | Excluir gênero |
| POST | `/api/qr/decode` | Decodificar imagem QR |
| POST | `/api/qr/generate` | Gerar QR Code PNG |
| GET | `/api/qr/card/book/<id>` | Cartão imprimível do livro |
| GET | `/api/qr/card/student/<id>` | Carteirinha do aluno |
| GET | `/api/qr/card/admin/<login>` | Carteirinha do administrador (nome, senha e QR de login) |
| POST | `/api/qr/login` | Resolve carteirinha escaneada → admin / bibliotecário / negado |

---

## Problemas comuns

**`(venv)` não aparece no terminal**
O ambiente virtual não está ativo. Execute:
- Windows: `venv\Scripts\activate`
- Mac/Linux: `source venv/bin/activate`

**`ModuleNotFoundError: No module named 'flask'`**
O ambiente virtual não está ativo ou as dependências não foram instaladas. Execute:
```bash
# Ativar o venv (veja acima) e depois:
pip install -r backend/requirements.txt
```

**`Port 5000 already in use`**
Outra aplicação está usando a porta 5000. Mude no `backend/.env`:
```
FLASK_PORT=5001
```

**Tela em branco no navegador**
Aguarde 2–3 segundos e recarregue. O Flask pode demorar um pouco para iniciar. Verifique também se o terminal mostra `🚀 Biblioteca narceu de paiva filho v3`.

**`[supabase] ⚠️ Falha`** no terminal
Normal para ambiente sem internet. O sistema usa os dados locais automaticamente. Nenhuma ação necessária.

**QR Code não lê pela câmera do servidor**
Requer `pyzbar` instalado. No Windows pode ser necessário instalar [Visual C++ Redistributables](https://aka.ms/vs/17/release/vc_redist.x64.exe). A leitura pela câmera do **navegador** funciona sem dependências extras.

**Erro ao importar CSV**
Verifique se o arquivo usa `;` ou `,` como separador e se tem as colunas `nome`, `turma`, `carteirinha`. Veja o modelo em `backend/data/alunos_exemplo.csv`.

---

*Projeto acadêmico — narceu de paiva filho Campus Aracruz*