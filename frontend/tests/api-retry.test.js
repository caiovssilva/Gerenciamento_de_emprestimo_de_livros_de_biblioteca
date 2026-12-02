const assert = require("assert");
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const calls = [];
const errors = [];
const warnings = [];
const responses = [
  { ok: false, status: 502, body: JSON.stringify({ error: "Bad Gateway" }) },
  { ok: true, status: 200, body: JSON.stringify({ primary: "BOOK-1", type: "book" }) },
];

const context = {
  window: { location: { origin: "https://library.example", hostname: "library.example" } },
  navigator: { onLine: true },
  fetch: async (url, options) => {
    calls.push({ url, options });
    if (options.signal?.aborted) {
      return Promise.reject(Object.assign(new Error("signal is aborted without reason"), { name: "AbortError" }));
    }
    const response = responses.shift();
    return {
      ok: response.ok,
      status: response.status,
      text: async () => response.body,
    };
  },
  setTimeout: callback => {
    callback();
    return 0;
  },
  console: {
    error: (...args) => errors.push(args),
    warn: (...args) => warnings.push(args),
  },
};

vm.createContext(context);
vm.runInContext(fs.readFileSync(path.join(__dirname, "../assets/js/api.js"), "utf8"), context);

(async () => {
  const result = await vm.runInContext('API.qr.decode("image-data")', context);

  assert.strictEqual(result.primary, "BOOK-1");
  assert.strictEqual(calls.length, 2, "A leitura deve ser repetida uma vez após erro 502");
  assert.ok(calls.every(call => call.url === "https://library.example/api/qr/decode"));
  assert.deepStrictEqual(errors, [], "Falha transitória recuperada não deve ser registrada como erro final");

  responses.push(
    { ok: false, status: 503, body: JSON.stringify({ error: "Database unavailable" }) },
  );
  const unavailableReads = calls.length;
  await assert.rejects(vm.runInContext("API.rooms.list()", context), /Database unavailable/);
  assert.strictEqual(calls.length - unavailableReads, 1, "erros 503 sem indicação de recuperação não devem atrasar a interface com tentativas inúteis");

  responses.push(
    { ok: false, status: 503, body: JSON.stringify({ error: "Database unavailable", code: "DATABASE_UNAVAILABLE" }) },
    { ok: false, status: 503, body: JSON.stringify({ error: "Database unavailable", code: "DATABASE_UNAVAILABLE" }) },
    { ok: true, status: 200, body: JSON.stringify([]) },
  );
  const readsBeforeRetry = calls.length;
  const rooms = await vm.runInContext("API.rooms.list()", context);
  assert.strictEqual(rooms.length, 0);
  assert.strictEqual(calls.length - readsBeforeRetry, 3, "erros explicitamente transitórios devem tentar novamente até duas vezes");
  assert.strictEqual(errors.length, 1, "somente a falha sem retry deve ser registrada");

  responses.push(
    { ok: false, status: 503, body: JSON.stringify({ error: "Database unavailable" }) },
  );
  const writesBeforeRetry = calls.length;
  await assert.rejects(vm.runInContext('API.rooms.create({ nome: "Sala" })', context), /Database unavailable/);
  assert.strictEqual(calls.length - writesBeforeRetry, 1, "Gravações não devem ser repetidas automaticamente");
  assert.strictEqual(errors.length, 2, "falhas finais de leitura e gravação devem ser registradas");

  responses.push(
    { ok: true, status: 200, body: JSON.stringify({ found: false, error: "Livro não encontrado para este ISBN." }) },
  );
  const notFound = await vm.runInContext('API.books.lookupIsbn("9786553505148")', context);
  assert.strictEqual(notFound.found, false);
  assert.strictEqual(errors.length, 2, "ISBN sem metadados deve ser informado pela interface, sem ruído no console");

  const controller = new AbortController();
  controller.abort();
  context.signal = controller.signal;
  await assert.rejects(
    vm.runInContext('API.books.lookupIsbnVision("image", "groq", signal)', context, { timeout: 1000 }),
    /signal is aborted/,
  );
  assert.strictEqual(errors.length, 2, "requisições annuladas não são erros de API");

  context.navigator.onLine = false;
  const callsBeforeOfflineRead = calls.length;
  await assert.rejects(
    vm.runInContext("API.rooms.list()", context),
    error => error.code === "NETWORK_UNAVAILABLE" && /Sem conexão/.test(error.message),
  );
  assert.strictEqual(calls.length, callsBeforeOfflineRead, "navegadores offline não devem disparar requisições nem retries");
  assert.strictEqual(errors.length, 2, "falhas de rede esperadas offline não devem gerar logs repetidos");

  context.navigator.onLine = true;
  context.fetch = async () => { throw new TypeError("Failed to fetch"); };
  await assert.rejects(
    vm.runInContext("API.rooms.list()", context),
    error => error.code === "NETWORK_UNAVAILABLE" && /conectar ao servidor/.test(error.message),
  );
  assert.strictEqual(warnings.length, 1, "falhas de conexão devem produzir somente um aviso consolidado");
  await assert.rejects(vm.runInContext("API.students.list()", context), /conectar ao servidor/);
  assert.strictEqual(warnings.length, 1, "falhas subsequentes não devem inundar o console");
  console.log("api retry test passed");
})().catch(error => {
  console.error(error);
  process.exit(1);
});
