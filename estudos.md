# Estudo: carteirinhas, QR Codes e identificadores únicos

Este documento explica como o sistema identifica alunos, livros e exemplares físicos, como cria os QR Codes e como uma leitura chega ao registro correspondente.

## 1. Visão geral

O fluxo pode ser resumido assim:

1. O sistema cria um identificador para o registro.
2. Salva os dados do aluno ou livro no banco.
3. Codifica um identificador em um QR Code.
4. A câmera lê o QR e recupera o texto que foi codificado.
5. O frontend ou backend procura esse texto nos registros para descobrir a quem ou a que ele corresponde.

Uma analogia: o ID é como o número de série de um objeto; o QR é uma etiqueta que permite ler esse número rapidamente. O QR não é o objeto nem o banco de dados — é uma imagem que representa um texto.

## 2. Como são criados os IDs únicos

O backend usa UUID versão 4, criado pela biblioteca padrão `uuid` do Python. A função `new_id()` está em [`backend/utils/helpers.py`](backend/utils/helpers.py) e retorna um identificador semelhante a:

```text
84ca2e5e-a13c-4f10-9ebf-48219a5d191f
```

O UUID é gerado aleatoriamente. Isso torna extremamente improvável que dois registros recebam o mesmo ID, embora não seja uma garantia matemática de impossibilidade.

O ID identifica um registro específico, mesmo quando outros registros têm o mesmo nome. Ele não é uma senha e, sozinho, não deveria conceder autorização.

## 3. Cadastro e carteirinha de aluno

O formulário do frontend coleta nome, turma, sala e, opcionalmente, o número da carteirinha. A lógica de envio está em [`saveStudent()`](frontend/assets/js/pages/students.js).

O endpoint [`create_student()`](backend/api/students.py) então:

1. Gera um UUID completo para o aluno.
2. Usa o número de carteirinha digitado; se não houver um, usa os primeiros oito caracteres do UUID.
3. Salva o registro com o UUID completo e os dados informados.
4. Codifica o UUID completo do aluno em um QR Code.
5. Devolve a imagem do QR em formato PNG codificado como base64.

Assim, o número curto mostrado como carteirinha e o conteúdo do QR podem ser diferentes: o cartão exibe o número de carteirinha, enquanto o QR gerado no cadastro contém o ID completo.

### Carteirinha impressa do aluno

A rota [`student_card()`](backend/scanner/routes.py) busca o aluno e monta o cartão com nome, turma, sala, carteirinha e uma representação curta do ID. O QR impresso nessa carteirinha contém o UUID completo.

O desenho final é feito por [`_build_card()`](backend/scanner/routes.py), que cria uma imagem PNG de 600 × 260 pixels e coloca nela o QR e os dados do cartão.

## 4. Cadastro de livro e IDs dos exemplares

Ao cadastrar um livro, [`create_book()`](backend/api/books.py) gera um UUID para o livro e cria metadados para cada cópia física por meio de [`_build_exemplar_meta()`](backend/api/books.py).

Cada exemplar recebe:

- um código sequencial, como `001` ou `002`;
- um ID de exemplar, composto pelo ID do livro, pelo marcador `EX`, pelo código da cópia e por outro UUID;
- um texto QR no formato `EXEMPLAR-...`, salvo como `qr_data`.

Exemplo ilustrativo:

```text
ID do livro:    <UUID-do-livro>
Código:         001
ID do exemplar: <UUID-do-livro>-EX-001-<UUID-da-cópia>
Conteúdo do QR: EXEMPLAR-<UUID-do-livro>-EX-001-<UUID-da-cópia>
```

O UUID da cópia diferencia exemplares do mesmo livro, mesmo que futuramente seus códigos visíveis sejam alterados ou algum cartão precise ser reimpresso.

## 5. QR geral do livro versus QR de exemplar

Há dois usos diferentes:

### QR geral do livro

No cadastro, o QR inicial do livro contém o ID do livro. Ele ajuda a localizar o título, mas não identifica necessariamente qual cópia física está sendo usada.

### QR individual de exemplar

Os cartões gerados pela rota [`book_card()`](backend/scanner/routes.py) têm um QR por exemplar. Cada QR contém a identificação individual daquela cópia. Essa distinção é necessária em operações que precisam saber precisamente qual exemplar foi emprestado, devolvido ou renovado.

Na interface, [`showEntityQR()` e `printCard()`](frontend/assets/js/pages/books.js) encaminham o usuário para a geração e impressão dos cartões. Para livros com vários exemplares, a interface usa os cartões individuais.

qrcode
Pillow
NumPy
OpenCV
PyZbar
jsQR
BarcodeDetector

## 6. Bibliotecas e ferramentas utilizadas

### No backend

- **Python `uuid`**: cria os IDs UUID v4.
- **`qrcode`**: transforma o texto do ID ou do exemplar em uma imagem QR.
- **Pillow**: desenha os cartões em PNG, incluindo textos, cores e a imagem do QR.
- **Flask**: recebe as requisições do frontend e fornece as rotas de cadastro, consulta e geração de cartões.
- **Supabase**: armazena os registros e permite que o backend procure o ID lido.

As dependências de QR e imagem estão declaradas em [`backend/requirements.txt`](backend/requirements.txt).

### No navegador

O leitor em [`frontend/assets/js/qr-scanner.js`](frontend/assets/js/qr-scanner.js) abre a câmera e tenta decodificar os códigos no próprio navegador:

- **`BarcodeDetector`**, quando disponível, para QR Codes e alguns formatos de código de barras;
- **`jsQR`**, como alternativa para leitura de QR Code quando o leitor nativo não está disponível;
- uma chamada à API de decodificação como fallback, quando necessária.

Para decodificação no servidor, [`decode_image()`](backend/scanner/routes.py) usa Pillow para abrir a imagem e pode usar OpenCV, NumPy e `pyzbar` para tentar ler QR Codes e códigos de barras.

## 7. Como o sistema resolve um código lido

Depois que a câmera transforma a imagem em texto:

1. [`resolveQRCode()`](frontend/assets/js/app.js) procura primeiro entre os dados já carregados no navegador.
2. Se não encontrar, [`resolveQRCodeAsync()`](frontend/assets/js/app.js) pode consultar endpoints do backend.
3. O backend também possui [`_resolve_qr()`](backend/scanner/routes.py), que distingue códigos administrativos, livros, exemplares e alunos e procura seus registros no banco.

Para um QR de exemplar, o backend identifica o livro, o código da cópia e o identificador do exemplar. Depois compara o código com os metadados do livro para verificar se aquele exemplar é conhecido.

## 8. O que o QR garante — e o que não garante

- O QR facilita a leitura de um identificador sem digitá-lo.
- O QR não contém, por si só, a ficha completa do aluno ou livro; normalmente contém um identificador que permite buscar essa ficha.
- O QR não criptografa o texto. Uma pessoa com um leitor pode descobrir o conteúdo codificado.
- Um ID ou QR identifica um registro, mas não deve ser tratado como senha ou autorização.
- A autorização de operações sensíveis precisa ser conferida pelo backend, não apenas pela interface.

**Atenção:** o cartão administrativo é um fluxo diferente dos cartões de aluno e livro. No código atual, a rota [`admin_card()`](backend/scanner/routes.py) inclui a senha digitada como texto no cartão administrativo. Esse cartão pode expor uma credencial e não deve ser distribuído; é um ponto que precisa de correção de segurança.

## 9. Resumo para apresentação

> “O sistema gera um UUID para cada aluno e livro. Para cada cópia física de um livro, também cria um identificador próprio, ligado ao livro e ao número do exemplar. A biblioteca `qrcode` transforma esses identificadores em QR Codes, e Pillow desenha os cartões para impressão. Quando a câmera lê o QR, o navegador ou o backend procura o identificador nos registros do Supabase. O QR ajuda a localizar o registro; ele não deve ser confundido com uma senha ou uma autorização.”

## Referências no código

- Criação de UUID: [`backend/utils/helpers.py`](backend/utils/helpers.py)
- Cadastro de aluno e QR inicial: [`backend/api/students.py`](backend/api/students.py)
- Cadastro de livro e metadados dos exemplares: [`backend/api/books.py`](backend/api/books.py)
- Leitura, resolução e cartões QR: [`backend/scanner/routes.py`](backend/scanner/routes.py)
- Cadastro e impressão pela interface: [`frontend/assets/js/pages/students.js`](frontend/assets/js/pages/students.js) e [`frontend/assets/js/pages/books.js`](frontend/assets/js/pages/books.js)
- Scanner no navegador: [`frontend/assets/js/qr-scanner.js`](frontend/assets/js/qr-scanner.js)
