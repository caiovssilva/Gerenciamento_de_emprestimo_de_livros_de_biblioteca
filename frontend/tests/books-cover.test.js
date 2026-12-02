const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const elements = new Map();
const appendedCovers = [];
const coverRequests = [];
const consoleErrors = [];
let objectUrlCount = 0;
const bookListCover = {
  src: '',
  removed: false,
  listeners: {},
  addEventListener: (event, handler) => { bookListCover.listeners[event] = handler; },
  remove: () => { bookListCover.removed = true; },
};
const mockCoverContainer = {
  appended: [],
  append: (element) => { mockCoverContainer.appended.push(element); },
};
const getElement = (id) => {
  if (!elements.has(id)) {
    elements.set(id, {
      value: '',
      innerHTML: '',
      querySelectorAll: (selector) => (
        id === 'books-tbody' && selector === '.book-cover-thumb img' ? [bookListCover] : []
      ),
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
  fetch: async (url) => {
    coverRequests.push(url);
    if (url.includes('by-title')) {
      return { ok: true, status: 200, blob: async () => ({ type: 'image/jpeg' }) };
    }
    return { ok: false, status: 404 };
  },
  URL: {
    createObjectURL: () => `blob:cover-${++objectUrlCount}`,
    revokeObjectURL: () => {},
  },
  console: { error: (...args) => consoleErrors.push(args) },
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
(async () => {
const image = {
  src: '',
  removed: false,
  listeners: {},
  addEventListener: (event, handler) => { image.listeners[event] = handler; },
  remove: () => { image.removed = true; },
};
const loaded = await vm.runInContext("Utils.loadBookCover", context)(image, book, 'S');
assert.equal(loaded, true);
assert.equal(image.src, 'blob:cover-1');
assert.match(coverRequests[0], /cover-image\/9788500000000$/);
assert.match(coverRequests[1], /cover-image\/by-title\?title=Livro%20de%20teste/);

const missingImage = {
  removed: false,
  addEventListener: () => {},
  remove: () => { missingImage.removed = true; },
};
const missingBook = { ...book, isbn: '9780000000000', titulo: 'Livro sem capa' };
const requestsBeforeMissingCover = coverRequests.length;
context.fetch = async (url) => {
  coverRequests.push(url);
  return { ok: true, status: 204 };
};
const missing = await vm.runInContext("Utils.loadBookCover", context)(missingImage, missingBook, 'S');
assert.equal(missing, false);
assert.equal(missingImage.removed, true);
assert.equal(coverRequests.length - requestsBeforeMissingCover, 2);

const repeatedMissingImage = {
  removed: false,
  addEventListener: () => {},
  remove: () => { repeatedMissingImage.removed = true; },
};
await vm.runInContext("Utils.loadBookCover", context)(repeatedMissingImage, missingBook, 'S');
assert.equal(coverRequests.length - requestsBeforeMissingCover, 2, 'ausência deve ser cacheada para não repetir o GET');
assert.equal(repeatedMissingImage.removed, true);
assert.deepEqual(consoleErrors, [], 'capa ausente é esperada e não deve gerar erro no console');

const unavailableBook = { ...book, isbn: '9780000000001', titulo: 'Livro com provedor indisponível' };
context.fetch = async (url) => {
  coverRequests.push(url);
  return { ok: false, status: url.includes('by-title') ? 404 : 503 };
};
const unavailableImage = {
  removed: false,
  addEventListener: () => {},
  remove: () => { unavailableImage.removed = true; },
};
await vm.runInContext("Utils.loadBookCover", context)(unavailableImage, unavailableBook, 'S');
assert.equal(consoleErrors.length, 1, 'falha do servidor deve continuar visível no console');
assert.equal(unavailableImage.removed, true);

vm.runInContext(
  fs.readFileSync(path.join(__dirname, '../assets/js/pages/books.js'), 'utf8'),
  context,
);
vm.runInContext('Utils.openModal = (id) => { openedModal = id; }', context);
context.fetch = async (url) => {
  coverRequests.push(url);
  if (url.includes('by-title')) {
    return { ok: true, status: 200, blob: async () => ({ type: 'image/jpeg' }) };
  }
  return { ok: false, status: 404 };
};
context.renderBooks();

const html = getElement('books-tbody').innerHTML;
assert.doesNotMatch(html, /<img[^>]+src=/);
assert.match(html, /loading="lazy"/);
assert.match(html, /book-cover-thumb/);
assert.match(html, /showExemplares\('book-1'\)/);
await new Promise(resolve => setImmediate(resolve));
assert.equal(bookListCover.src, 'blob:cover-2');
context.showExemplares('book-1');
const exemplarHtml = getElement('exemplares-list').innerHTML;
assert.equal(getElement('modal-ex-title').textContent, 'Livro de teste');
assert.equal(context.openedModal, 'modal-exemplares');
assert.match(exemplarHtml, /exemplares-book-cover/);
const isbnCover = appendedCovers[0];
assert.equal(isbnCover.loading, 'eager');
assert.equal(mockCoverContainer.appended.at(-1), isbnCover);
await new Promise(resolve => setImmediate(resolve));
assert.equal(isbnCover.src, 'blob:cover-3');
assert.match(exemplarHtml, /#001/);
assert.match(exemplarHtml, /#002/);
assert.ok(exemplarHtml.indexOf('exemplares-book-summary') < exemplarHtml.indexOf('exemplar-list'));
book.isbn = '';
context.showExemplares('book-1');
const titleCover = appendedCovers[1];
await new Promise(resolve => setImmediate(resolve));
assert.equal(titleCover.src, 'blob:cover-4');
console.log('book covers treat missing resources as expected and use title fallback');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
