const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let releaseFirstBooks;
let calls = 0;
const stored = { books: [], students: [], loans: [] };
const context = {
  console,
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
    books: {
      list: () => {
        calls += 1;
        if (calls === 1) {
          return new Promise((resolve) => { releaseFirstBooks = resolve; });
        }
        return Promise.resolve([{ id: 'book-latest' }]);
      },
    },
    students: { list: async () => { calls += 1; return [{ id: 'student-latest' }]; } },
    loans: { list: async () => { calls += 1; return [{ id: 'loan-latest' }]; } },
  },
};

vm.createContext(context);
vm.runInContext(
  fs.readFileSync(path.join(__dirname, '../assets/js/app.js'), 'utf8'),
  context,
);
vm.runInContext("currentUser = { role: 'admin' }", context);

(async () => {
  const firstSync = context.syncData({ force: true, render: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(calls, 3, 'the first synchronization should load one snapshot');
  const forcedSync = context.syncData({ force: true, render: false });
  assert.strictEqual(calls, 3, 'a forced update during an in-flight sync must not start duplicate requests');

  releaseFirstBooks([{ id: 'book-stale' }]);
  await Promise.all([firstSync, forcedSync]);

  assert.strictEqual(calls, 6, 'a forced update must run once after the current snapshot finishes');
  assert.deepStrictEqual(stored.books, [{ id: 'book-latest' }]);
  assert.deepStrictEqual(stored.students, [{ id: 'student-latest' }]);
  assert.deepStrictEqual(stored.loans, [{ id: 'loan-latest' }]);
  console.log('sync serialization tests passed');
})().catch(error => {
  console.error(error);
  process.exit(1);
});
