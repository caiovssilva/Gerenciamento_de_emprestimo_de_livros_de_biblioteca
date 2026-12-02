const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const elements = new Map([
  ['metrics-row', { innerHTML: '' }],
  ['dashboard-priority-students', { innerHTML: '' }],
  ['dash-loans-tbody', { innerHTML: '' }],
]);

const loans = [
  { id: 'loan-late', livro_id: 'book-late', aluno_id: 'student-late', exemplar: '001', data_devolucao_prevista: '2026-11-30' },
  { id: 'loan-today', livro_id: 'book-today', aluno_id: 'student-today', exemplar: '001', data_devolucao_prevista: '2026-12-01' },
  { id: 'loan-soon', livro_id: 'book-soon', aluno_id: 'student-soon', exemplar: '001', data_devolucao_prevista: '2026-12-03' },
  { id: 'loan-later', livro_id: 'book-later', aluno_id: 'student-later', exemplar: '001', data_devolucao_prevista: '2026-12-20' },
];
const students = loans.map((loan) => ({
  id: loan.aluno_id,
  nome: `Aluno ${loan.aluno_id}`,
  turma: 'Turma A',
}));
const books = loans.map((loan) => ({
  id: loan.livro_id,
  titulo: `Livro ${loan.livro_id}`,
  exemplares: 1,
}));

const context = {
  Store: {
    loans: () => loans,
    books: () => books,
    students: () => students,
    rooms: () => [],
    activeLoans: () => loans,
    overdueLoans: () => loans.filter((loan) => loan.data_devolucao_prevista < '2026-12-01'),
    loanStatus: () => 'active',
  },
  Utils: {
    el: (id) => elements.get(id),
    daysLeft: (date) => Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse('2026-12-01T00:00:00Z')) / 86400000),
    fmtDate: (date) => date,
  },
  isOperationAllowedForCurrentUser: () => true,
};

vm.createContext(context);
vm.runInContext(
  fs.readFileSync(path.join(__dirname, '../assets/js/pages/loans.js'), 'utf8'),
  context,
);

context.renderDashboard();

const pendingRows = elements.get('dash-loans-tbody').innerHTML;
assert.match(pendingRows, /book-late/, 'overdue loans should be displayed');
assert.match(pendingRows, /book-today/, 'loans due today should be displayed');
assert.match(pendingRows, /book-soon/, 'loans due within two days should be displayed');
assert.doesNotMatch(pendingRows, /book-later/, 'loans with more than two days remaining should be hidden');

const priorityStudents = elements.get('dashboard-priority-students').innerHTML;
assert.match(priorityStudents, /student-late/);
assert.match(priorityStudents, /student-today/);
assert.match(priorityStudents, /student-soon/);
assert.doesNotMatch(priorityStudents, /student-later/, 'students with no urgent or overdue loan should be hidden');

const manyStudents = Array.from({ length: 500 }, (_, index) => ({
  id: `student-${index}`,
  nome: `Aluno ${index}`,
}));
const manyLoans = Array.from({ length: 2000 }, (_, index) => ({
  id: `loan-${index}`,
  livro_id: 'book',
  aluno_id: `student-${index % manyStudents.length}`,
  data_devolucao_prevista: '2026-12-20',
}));
let fullLoanArrayScans = 0;
const originalFilter = manyLoans.filter;
manyLoans.filter = function (...args) {
  fullLoanArrayScans += 1;
  return originalFilter.apply(this, args);
};
context.Store.loans = () => manyLoans;
context.Store.books = () => [];
context.Store.students = () => manyStudents;
context.Store.activeLoans = () => manyLoans;
context.Store.overdueLoans = () => [];
context.renderDashboard();
assert.ok(
  fullLoanArrayScans <= 1,
  'dashboard priority aggregation should not rescan all loans for every student',
);
