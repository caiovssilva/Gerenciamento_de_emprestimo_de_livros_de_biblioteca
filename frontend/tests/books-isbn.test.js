const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const elements = {
  'book-isbn': { value: '978-85-7683-130-3' },
  'book-title': { value: '' },
  'book-author': { value: 'Autor digitado' },
  'book-area': { value: 'Informática' },
  'book-vision-provider': { value: 'pyzbar' },
  'book-genre': { value: '', innerHTML: '' },
  'book-isbn-status': { textContent: '' },
};
const toastMessages = [];
let lookupError = null;
let lookupResponse = null;

let storedGenres = [{ id: 'genre-1', nome: 'Técnico / Didático' }];
const context = {
  console,
  Utils: {
    el: (id) => elements[id],
    toast: (message) => toastMessages.push(message),
  },
  Store: {
    genres: () => storedGenres,
    setGenres: (genres) => { storedGenres = genres; },
  },
  API: {
    books: {
      lookupIsbn: async (isbn) => {
        if (lookupError) throw lookupError;
        if (lookupResponse) return lookupResponse;
        return isbn === '9788576831303'
          ? {
            isbn: '9788576831303',
            titulo: 'Livro didático',
            autor: 'Autor da API',
            categorias: ['Textbook'],
            genero_id: 'genre-1',
            genero_nome: 'Técnico / Didático',
            area: 'Geral',
          }
        : {
            isbn,
            titulo: isbn === '9780000000002' ? 'Segundo livro' : 'Livro de botânica',
            autor: isbn === '9780000000002' ? 'Segundo autor' : 'Outra autora',
            categorias: isbn === '9780000000002' ? [] : ['Botany'],
            genero_id: isbn === '9780000000002' ? '' : 'genre-botany',
            genero_nome: isbn === '9780000000002' ? '' : 'Botany',
            area: isbn === '9780000000002' ? 'Literatura' : 'Biologia',
          }
      },
    },
    qr: {
      decode: async (image) => {
        assert.strictEqual(image, 'frame-data');
        return { primary: '9788576831303' };
      },
    },
  },
  QRScanner: {
    start: (_inputId, _callback, options) => { context.scanOptions = options; },
  },
  syncGenres: async () => {},
};

vm.createContext(context);
vm.runInContext(
  fs.readFileSync(path.join(__dirname, '../assets/js/pages/books.js'), 'utf8'),
  context,
);

(async () => {
  await context.lookupBookIsbn();
  assert.strictEqual(elements['book-isbn'].value, '9788576831303');
  assert.strictEqual(elements['book-title'].value, 'Livro didático');
  assert.strictEqual(elements['book-author'].value, 'Autor da API');
  assert.strictEqual(elements['book-genre'].value, 'genre-1');

  elements['book-isbn'].value = '978-00-00000-00-2';
  await context.lookupBookIsbn();
  assert.strictEqual(elements['book-isbn'].value, '9780000000002');
  assert.strictEqual(elements['book-title'].value, 'Segundo livro');
  assert.strictEqual(elements['book-author'].value, 'Segundo autor');
  assert.strictEqual(elements['book-area'].value, 'Literatura');
  assert.match(elements['book-genre'].innerHTML, /<option value="">Nenhum<\/option>/);
  assert.match(elements['book-isbn-status'].textContent, /Nenhum gênero identificado/);

  elements['book-genre'].value = '';
  elements['book-isbn'].value = '978-85-00000-00-0';
  await context.lookupBookIsbn();
  assert.strictEqual(elements['book-genre'].value, 'genre-botany');
  assert.ok(storedGenres.some(genre => genre.id === 'genre-botany' && genre.nome === 'Botany'));
  assert.strictEqual(elements['book-isbn-status'].textContent, 'Gênero preenchido: Botany');

  elements['book-isbn'].value = '9786553505148';
  lookupResponse = { found: false, error: 'Livro não encontrado para este ISBN.' };
  await context.lookupBookIsbn();
  assert.match(elements['book-isbn-status'].textContent, /Nenhum registro encontrado/);
  lookupResponse = null;

  elements['book-isbn'].value = '9786553505148';
  lookupError = Object.assign(new Error('Livro não encontrado para este ISBN.'), { status: 404 });
  await context.lookupBookIsbn();
  assert.match(elements['book-isbn-status'].textContent, /Nenhum registro encontrado/);
  assert.match(toastMessages.at(-1), /preencher os dados manualmente/);

  lookupError = Object.assign(new Error('Não foi possível consultar fontes de ISBN agora.'), { status: 502 });
  await context.lookupBookIsbn();
  assert.match(elements['book-isbn-status'].textContent, /fontes de ISBN estão indisponíveis/);
  assert.match(toastMessages.at(-1), /Tente novamente mais tarde/);
  lookupError = null;

  context.scanBookIsbn();
  assert.strictEqual(
    context.scanOptions.frameHandler,
    undefined,
    'pyzbar deve usar o fallback do scanner em vez de duplicar a chamada de decodificação',
  );
  assert.strictEqual(context.scanOptions.serverDecodeOnMiss, true, 'pyzbar deve ser tentado quando o leitor nativo não reconhecer o código');
  console.log('books ISBN form test passed');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});