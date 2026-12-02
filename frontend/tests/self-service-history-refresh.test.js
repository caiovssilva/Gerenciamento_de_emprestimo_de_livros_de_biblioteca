const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const elements = new Map();
let historyRowsWrites = 0;
const getElement = (id) => {
  if (!elements.has(id)) {
    let html = '';
    const element = {
      textContent: '',
      querySelectorAll: () => [],
      get innerHTML() { return html; },
      set innerHTML(value) {
        html = value;
        if (id === 'self-service-history-rows') historyRowsWrites += 1;
      },
    };
    elements.set(id, element);
  }
  return elements.get(id);
};

let deferNextRefresh = false;
let resolveNextRefresh;
const historyResult = {
  student: { id: 'student-1', name: 'Ana', class: 'A', card: 'CARD-1' },
  history: [{
    loan_id: 'loan-1',
    book_title: 'Livro',
    book_author: 'Autora',
    exemplar: '001',
    loan_date: '2026-12-01',
    due_date: '2026-12-08',
    returned_at: null,
  }],
};
const context = {
  document: {
    hidden: false,
    addEventListener: () => {},
  },
  Utils: {
    el: getElement,
    fmtDate: (date) => date,
    daysLeft: () => 1,
    bookCoverUrl: () => '',
    bookCoverSearchUrl: () => '',
  },
  API: {
    auth: {
      selfServiceHistory: async () => {
        if (deferNextRefresh) {
          deferNextRefresh = false;
          return new Promise((resolve) => { resolveNextRefresh = resolve; });
        }
        return historyResult;
      },
    },
  },
};

vm.createContext(context);
vm.runInContext(
  fs.readFileSync(path.join(__dirname, '../assets/js/app.js'), 'utf8'),
  context,
);
vm.runInContext(
  "currentUser = { role: 'self_service', accessToken: 'student-token', name: 'Ana' }",
  context,
);

(async () => {
  await context.loadSelfServiceHistory();
  assert.equal(historyRowsWrites, 1, 'initial history load renders the records');
  const renderedRows = getElement('self-service-history-rows').innerHTML;

  deferNextRefresh = true;
  const refresh = context.loadSelfServiceHistory();
  assert.equal(
    getElement('self-service-history-rows').innerHTML,
    renderedRows,
    'existing records stay visible while the network refresh is pending',
  );
  resolveNextRefresh(historyResult);
  await refresh;
  assert.equal(historyRowsWrites, 1, 'unchanged records are not redrawn after refresh');
  console.log('self-service history refresh preserves unchanged rows');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
