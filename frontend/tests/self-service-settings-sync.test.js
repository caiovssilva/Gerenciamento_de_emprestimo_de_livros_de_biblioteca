const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const intervals = [];
let visibilityHandler;
let settingsRequests = 0;
let historyRequests = 0;
const context = {
  console,
  document: {
    hidden: false,
    addEventListener(event, callback) {
      if (event === 'visibilitychange') visibilityHandler = callback;
    },
  },
  window: {},
  setInterval(callback, delay) {
    intervals.push({ callback, delay });
    return intervals.length;
  },
  setTimeout,
  clearTimeout,
  Utils: {
    el: () => ({ style: {}, setAttribute() {} }),
  },
  API: {
    controle: {
      async selfServiceSettings() {
        settingsRequests += 1;
        return {
          enabled: true,
          allow_borrow: true,
          allow_return: false,
          allow_renew: false,
          renewal_days: 14,
        };
      },
    },
  },
};

vm.createContext(context);
vm.runInContext(
  fs.readFileSync(path.join(__dirname, '../assets/js/app.js'), 'utf8'),
  context,
);
context.updateSelfServiceEntryButton = () => {};
context.updateSelfServiceBorrowButton = () => {};
context.updateLoanDaysControl = () => {};
context.loadSelfServiceHistory = async () => { historyRequests += 1; };

(async () => {
  context.setupSelfServiceSettingsSync();
  assert.strictEqual(intervals[0].delay, 30000);
  assert.strictEqual(typeof visibilityHandler, 'function');

  vm.runInContext("currentUser = { role: 'self_service', accessToken: 'student-token' }", context);
  await intervals[0].callback();
  assert.strictEqual(settingsRequests, 1, 'settings refresh runs while the student session is active');
  assert.strictEqual(historyRequests, 0, 'settings polling must not reload and redraw student history');
  assert.strictEqual(vm.runInContext('selfServiceSettings.enabled', context), true);

  context.document.hidden = true;
  await intervals[0].callback();
  assert.strictEqual(settingsRequests, 1, 'hidden tabs skip periodic network requests');

  context.document.hidden = false;
  visibilityHandler();
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(settingsRequests, 2, 'settings refresh immediately when the app becomes visible');
  assert.strictEqual(historyRequests, 0, 'returning to the tab only refreshes settings, not history rows');

  context.setupCrossInstanceSync();
  assert.strictEqual(intervals[1].delay, 30000, 'shared data refreshes across instances every 30 seconds');
  console.log('self-service settings sync tests passed');
})().catch(error => {
  console.error(error);
  process.exit(1);
});
