const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const elements = new Map();
const mockCover = {
  dataset: { fallbackSrc: '' },
  src: '',
  removed: false,
  addEventListener: (_event, handler) => { mockCover.onError = handler; },
  remove: () => { mockCover.removed = true; },
};
const getElement = (id) => {
  if (!elements.has(id)) {
    elements.set(id, {
      value: '',
      innerHTML: '',
      querySelectorAll: () => [],
      querySelector: () => mockCover,
    });
  }
  return elements.get(id);
};
const book = {
  id: 'book-1',
  isbn: '978-85-00000-00-0',
  titulo: 'Livro de teste',
  autor: 'Autora',
  exemplares: 2,
  exemplares_meta: [{ code: '001' }, { code: '002' }],
};
const context = {
  API_BASE: 'https://library.test/api',
  document: {
    addEventListener: () => {},
    getElementById: getElement,
  },
  Utils: {
    el: getElement,
    paginate: (_books, { page }) => ({ items: [book], page }),
    bookCoverUrl: (item, size = 'M') => {
      const isbn = String(item?.isbn || '').replace(/\D/g, '');
      return isbn ? `https://library.test/api/books/cover-image/${isbn}?size=${size}` : '';
    },
    openModal: (id) => { context.openedModal = id; },
  },
  Store: {
    books: () => [book],
    loans: () => [],
    students: () => [],
    bookById: (id) => id === book.id ? book : undefined,
    genres: () => [],
  },
  isLibrarian: () => true,
};

vm.createContext(context);
vm.runInContext(
  fs.readFileSync(path.join(__dirname, '../assets/js/utils.js'), 'utf8'),
  context,
);
assert.match(
  vm.runInContext("Utils.bookCoverUrl({ isbn: '0-306-40615-x' })", context),
  /cover-image\/030640615X$/,
);
assert.match(
  vm.runInContext("Utils.bookCoverSearchUrl({ titulo: 'Livro de teste', autor: 'Autora' })", context),
  /cover-image\/by-title\?title=Livro%20de%20teste&author=Autora$/,
);
vm.runInContext(
  fs.readFileSync(path.join(__dirname, '../assets/js/pages/books.js'), 'utf8'),
  context,
);
vm.runInContext('Utils.openModal = (id) => { openedModal = id; }', context);
context.renderBooks();

const html = getElement('books-tbody').innerHTML;
assert.match(html, /library\.test\/api\/books\/cover-image\/9788500000000/);
assert.match(html, /loading="lazy"/);
assert.match(html, /book-cover-thumb/);
context.showExemplares('book-1');
const exemplarHtml = getElement('exemplares-list').innerHTML;
assert.equal(getElement('modal-ex-title').textContent, 'Livro de teste');
assert.equal(context.openedModal, 'modal-exemplares');
assert.match(exemplarHtml, /exemplares-book-cover/);
assert.match(exemplarHtml, /cover-image\/9788500000000/);
assert.match(exemplarHtml, /data-fallback-src="https:\/\/library\.test\/api\/books\/cover-image\/by-title\?title=Livro%20de%20teste&author=Autora"/);
mockCover.src = 'https://library.test/api/books/cover-image/9788500000000';
mockCover.dataset.fallbackSrc = 'https://library.test/api/books/cover-image/by-title?title=Livro%20de%20teste&author=Autora';
mockCover.onError();
assert.equal(mockCover.src, mockCover.dataset.fallbackSrc);
mockCover.onError();
assert.equal(mockCover.removed, true);
assert.match(exemplarHtml, /#001/);
assert.match(exemplarHtml, /#002/);
assert.ok(exemplarHtml.indexOf('exemplares-book-summary') < exemplarHtml.indexOf('exemplar-list'));
book.isbn = '';
mockCover.removed = false;
mockCover.dataset.fallbackSrc = '';
context.showExemplares('book-1');
assert.match(getElement('exemplares-list').innerHTML, /cover-image\/by-title\?title=Livro%20de%20teste&author=Autora/);
assert.equal(mockCover.dataset.fallbackSrc, '');
console.log('book catalog displays lazy-loaded ISBN cover thumbnails');
