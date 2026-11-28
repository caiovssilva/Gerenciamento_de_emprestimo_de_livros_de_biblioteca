const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const elements = new Map();
const getElement = (id) => {
  if (!elements.has(id)) {
    elements.set(id, {
      value: '',
      innerHTML: '',
      querySelectorAll: () => [],
    });
  }
  return elements.get(id);
};
const book = {
  id: 'book-1',
  isbn: '978-85-00000-00-0',
  titulo: 'Livro de teste',
  autor: 'Autora',
  exemplares: 1,
};
const context = {
  Utils: {
    el: getElement,
    paginate: (_books, { page }) => ({ items: [book], page }),
    bookCoverUrl: (item, size = 'M') => {
      const isbn = String(item?.isbn || '').replace(/\D/g, '');
      return isbn ? `https://covers.openlibrary.org/b/isbn/${isbn}-${size}.jpg?default=false` : '';
    },
  },
  Store: {
    books: () => [book],
    loans: () => [],
    genres: () => [],
  },
  isLibrarian: () => true,
};

vm.createContext(context);
vm.runInContext(
  fs.readFileSync(path.join(__dirname, '../assets/js/pages/books.js'), 'utf8'),
  context,
);
context.renderBooks();

const html = getElement('books-tbody').innerHTML;
assert.match(html, /covers\.openlibrary\.org\/b\/isbn\/9788500000000-S\.jpg/);
assert.match(html, /loading="lazy"/);
assert.match(html, /book-cover-thumb/);
console.log('book catalog displays lazy-loaded ISBN cover thumbnails');
