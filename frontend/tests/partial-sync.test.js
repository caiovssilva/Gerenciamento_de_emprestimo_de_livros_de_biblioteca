const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const existingStudents = [{ id: 'student-existing' }];
const stored = {
  books: [],
  students: existingStudents,
  loans: [],
};
const warnings = [];
const context = {
  console: { warn: (...args) => warnings.push(args) },
  document: { hidden: false, addEventListener() {} },
  Utils: { el: () => ({ innerHTML: '' }) },
  Store: {
    books: () => stored.books,
    students: () => stored.students,
    loans: () => stored.loans,
    setBooks: (records) => { stored.books = records; },
    setStudents: (records) => { stored.students = records; },
    setLoans: (records) => { stored.loans = records; },
  },
  API: {
    books: { list: async () => [{ id: 'book-fresh' }] },
    students: { list: async () => { throw new Error('HTTP 503'); } },
    loans: { list: async () => [{ id: 'loan-fresh' }] },
  },
};

vm.createContext(context);
vm.runInContext(
  fs.readFileSync(path.join(__dirname, '../assets/js/app.js'), 'utf8'),
  context,
);
vm.runInContext("currentUser = { role: 'admin' }", context);

(async () => {
  await context.syncData({ force: true, render: false });
  assert.deepStrictEqual(stored.books, [{ id: 'book-fresh' }]);
  assert.strictEqual(stored.students, existingStudents, 'uma falha parcial deve preservar os dados já carregados');
  assert.deepStrictEqual(stored.loans, [{ id: 'loan-fresh' }]);
  assert.strictEqual(warnings.length, 1);
  console.log('partial sync tests passed');
})().catch(error => {
  console.error(error);
  process.exit(1);
});
