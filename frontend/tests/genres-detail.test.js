const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const elements = new Map();
const getElement = (id) => {
  if (!elements.has(id)) {
    elements.set(id, {
      hidden: false,
      textContent: '',
      innerHTML: '',
      querySelectorAll: () => [],
    });
  }
  return elements.get(id);
};

let books = [{
  id: 'book-1',
  titulo: 'Livro de teste',
  autor: 'Autora',
  isbn: '978-85-00000-00-0',
  genero_id: 'genre-1',
  exemplares: 2,
  exemplares_meta: [{ id: 'copy-1', code: '001' }, { id: 'copy-2', code: '002' }],
}];
const loans = [{ livro_id: 'book-1', exemplar: '002', aluno_id: 'student-1', devolvido_em: null }];
const context = {
  Utils: {
    el: getElement,
    bookCoverUrl: (book, size = 'M') => {
      const isbn = String(book?.isbn || '').replace(/[^0-9Xx]/g, '').toUpperCase();
      return isbn ? `https://library.test/api/books/cover-image/${isbn}?size=${size}` : '';
    },
    bookCoverSearchUrl: () => '',
    loadBookCover: () => {},
    fmtDate: () => '01/01/2026',
    confirmDialog: async () => true,
    toast: () => {},
  },
  Store: {
    books: () => books,
    loans: () => loans,
    students: () => [{ id: 'student-1', nome: 'Aluno' }],
    genres: () => [{ id: 'genre-1', nome: 'Literatura' }],
    genreById: (id) => id === 'genre-1' ? { id, nome: 'Literatura' } : undefined,
    bookById: (id) => books.find((book) => book.id === id),
    setBooks: (value) => { books = value; },
  },
  API: {
    books: {
      list: async () => books,
      deleteExemplar: async (_bookId, code) => ({
        ...books[0],
        exemplares: 1,
        exemplares_meta: books[0].exemplares_meta.filter((item) => item.code !== code),
      }),
    },
    loans: { list: async () => loans },
  },
  isLibrarian: () => false,
  renderBooks: () => {},
};

vm.createContext(context);
vm.runInContext(
  fs.readFileSync(path.join(__dirname, '../assets/js/pages/genres.js'), 'utf8'),
  context,
);

(async () => {
  await context.openGenreDetails('genre-1');
  const detail = getElement('genre-detail-books').innerHTML;
  assert.match(detail, /#001/);
  assert.match(detail, /Disponível/);
  assert.match(detail, /#002/);
  assert.match(detail, /Indisponível/);
  assert.match(detail, /Aluno/);
  assert.doesNotMatch(detail, /<img[^>]+src=/);
  assert.match(detail, /loading="lazy"/);
  assert.ok(detail.indexOf('Livro de teste') < detail.indexOf('genre-book-cover'));
  assert.ok(detail.indexOf('genre-book-cover') < detail.indexOf('exemplar-list'));

  await context.deleteExemplarFromGenre('book-1', '001');
  assert.equal(books[0].exemplares, 1);
  assert.deepEqual(books[0].exemplares_meta.map((item) => item.code), ['002']);
  assert.doesNotMatch(getElement('genre-detail-books').innerHTML, /#001/);
  console.log('genre details show copy availability and update after exemplar deletion');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
