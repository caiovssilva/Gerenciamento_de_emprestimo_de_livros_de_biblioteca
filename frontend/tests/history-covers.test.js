const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const elements = new Map();
const getElement = (id) => {
  if (!elements.has(id)) elements.set(id, { innerHTML: '' });
  return elements.get(id);
};
const book = { id: 'book-1', isbn: '9788532511010', titulo: 'Livro do histórico', autor: 'Autora' };
const context = {
  Utils: {
    el: getElement,
    bookCoverUrl: ({ isbn }) => `https://library.test/api/books/cover-image/${String(isbn).replace(/[^0-9Xx]/g, '').toUpperCase()}`,
    fmtDate: () => '28/11/2026',
  },
  Store: {
    loans: () => [{
      id: 'loan-1',
      aluno_id: 'student-1',
      livro_id: 'book-1',
      data_emprestimo: '2026-11-28',
      devolvido_em: '2026-11-28',
    }],
    books: () => [book],
    loanStatus: () => 'returned',
  },
};

vm.createContext(context);
vm.runInContext(
  fs.readFileSync(path.join(__dirname, '../assets/js/pages/students.js'), 'utf8'),
  context,
);
context._renderHistoryTable({ id: 'student-1' });
const studentHistory = getElement('student-history-content').innerHTML;
assert.match(studentHistory, /history-book-cover/);
assert.match(studentHistory, /cover-image\/9788532511010/);

const appSource = fs.readFileSync(path.join(__dirname, '../assets/js/app.js'), 'utf8');
assert.match(appSource, /book_isbn/);
assert.match(appSource, /history-book-cover/);
const loansSource = fs.readFileSync(path.join(__dirname, '../assets/js/pages/loans.js'), 'utf8');
assert.match(loansSource, /history-book-cover/);

const stylesheet = fs.readFileSync(path.join(__dirname, '../assets/css/main.css'), 'utf8');
assert.match(stylesheet, /\.book-cover-thumb[^}]*width: 84px; height: 126px/);
assert.match(stylesheet, /\.history-book-cover[^}]*width: 76px; height: 114px/);
assert.match(stylesheet, /\.self-service-history-table \.history-book-cover \{ width: 76px; height: 114px; \}/);
console.log('book covers are visible in student, self-service and loan histories');
