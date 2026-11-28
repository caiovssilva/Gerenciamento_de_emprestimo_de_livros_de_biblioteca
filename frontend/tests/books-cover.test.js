const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const elements = new Map();
const appendedCovers = [];
const mockCoverContainer = {
  appended: [],
  append: (element) => { mockCoverContainer.appended.push(element); },
};
const getElement = (id) => {
  if (!elements.has(id)) {
    elements.set(id, {
      value: '',
      innerHTML: '',
      querySelectorAll: () => [],
      querySelector: (selector) => selector === '.exemplares-book-cover' ? mockCoverContainer : null,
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
    createElement: (tag) => {
      if (tag !== 'img') return {};
      const image = {
        src: '',
        removed: false,
        listeners: {},
        addEventListener: (event, handler) => { image.listeners[event] = handler; },
        remove: () => { image.removed = true; },
      };
      appendedCovers.push(image);
      return image;
    },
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
assert.match(html, /showExemplares\('book-1', this\)/);
const trigger = {
  closest: () => ({
    querySelector: () => ({
      currentSrc: 'https://library.test/api/books/cover-image/existing-cover',
      src: 'https://library.test/api/books/cover-image/9788500000000',
    }),
  }),
};
context.showExemplares('book-1', trigger);
const exemplarHtml = getElement('exemplares-list').innerHTML;
assert.equal(getElement('modal-ex-title').textContent, 'Livro de teste');
assert.equal(context.openedModal, 'modal-exemplares');
assert.match(exemplarHtml, /exemplares-book-cover/);
const isbnCover = appendedCovers[0];
assert.equal(isbnCover.src, 'https://library.test/api/books/cover-image/existing-cover');
assert.equal(isbnCover.loading, 'eager');
assert.equal(mockCoverContainer.appended.at(-1), isbnCover);
isbnCover.listeners.error();
assert.equal(isbnCover.src, 'https://library.test/api/books/cover-image/by-title?title=Livro%20de%20teste&author=Autora');
isbnCover.listeners.error();
assert.equal(isbnCover.removed, true);
assert.match(exemplarHtml, /#001/);
assert.match(exemplarHtml, /#002/);
assert.ok(exemplarHtml.indexOf('exemplares-book-summary') < exemplarHtml.indexOf('exemplar-list'));
book.isbn = '';
context.showExemplares('book-1');
const titleCover = appendedCovers[1];
assert.equal(titleCover.src, 'https://library.test/api/books/cover-image/by-title?title=Livro%20de%20teste&author=Autora');
assert.equal(typeof titleCover.listeners.error, 'function');
console.log('book catalog displays lazy-loaded ISBN cover thumbnails');
