/**
 * assets/js/api.js  —  v3
 * Comunicação com o backend Flask.
 */

// Supabase config is provided by assets/js/lib/supabase-config.js when needed.
const API_BASE = (() => {
  const origin = window.location.origin;
  if (origin && origin !== "null") return `${origin}/api`;
  return "http://localhost:5000/api";
})();

const DB_READ_RETRY_DELAYS_MS = [250, 750];
let _networkFailureLogged = false;

function isBrowserOffline() {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function shouldSkipRequestWhileOffline() {
  if (!isBrowserOffline()) return false;
  const hostname = window.location.hostname || "";
  return !["localhost", "127.0.0.1", "::1"].includes(hostname);
}

function createNetworkError(cause = null) {
  const error = new Error(shouldSkipRequestWhileOffline()
    ? "Sem conexão com a internet. Reconecte-se e tente novamente."
    : "Não foi possível conectar ao servidor. Verifique a rede e se o sistema está online.");
  error.code = "NETWORK_UNAVAILABLE";
  if (cause) error.cause = cause;
  return error;
}

async function apiFetch(path, options = {}, retryGatewayErrors = false, attempt = 0) {
  if (shouldSkipRequestWhileOffline()) throw createNetworkError();

  try {
    const res = await fetch(API_BASE + path, {
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      cache: "no-store",
      ...options,
    });
    _networkFailureLogged = false;
    if (res.status === 204) return {};

    const rawText = await res.text();
    let data = {};
    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch {
        data = { error: rawText };
      }
    }

    if (!res.ok) {
      const error = new Error(data.error || `Erro HTTP ${res.status}`);
      error.status = res.status;
      error.code = data.code;
      throw error;
    }
    return data;
  } catch (err) {
    if (options.signal?.aborted || err.name === "AbortError") throw err;
    if (shouldSkipRequestWhileOffline()) throw createNetworkError(err);

    const method = String(options.method || "GET").toUpperCase();
    const retryDatabaseRead = ["GET", "HEAD"].includes(method)
      && attempt < DB_READ_RETRY_DELAYS_MS.length
      && (err.code === "DATABASE_UNAVAILABLE" || err.status == null);
    const retryGatewayRequest = retryGatewayErrors
      && [502, 503, 504].includes(err.status)
      && attempt === 0;
    if (retryDatabaseRead || retryGatewayRequest) {
      const delay = DB_READ_RETRY_DELAYS_MS[attempt] || 500;
      await new Promise(resolve => setTimeout(resolve, delay));
      return apiFetch(path, options, retryGatewayErrors, attempt + 1);
    }

    if (err.status == null && err.name === "TypeError") {
      const networkError = createNetworkError(err);
      if (!_networkFailureLogged) {
        console.warn("[API] Não foi possível conectar ao servidor.");
        _networkFailureLogged = true;
      }
      throw networkError;
    }

    console.error("[API]", path, err.message || err);
    throw err;
  }
}

const API = {
  auth: {
    selfServiceLogin: code => apiFetch("/auth/self-service/login", { method:"POST", body:JSON.stringify({ code }) }),
    selfServiceHistory: token => apiFetch("/auth/self-service/history", { headers:{ Authorization:`Bearer ${token}` } }),
    selfServiceVerifyReturnCard: (token, loanId, codes) => apiFetch("/auth/self-service/verify-return-card", {
      method:"POST",
      headers:selfServiceHeaders(token),
      body:JSON.stringify({ loan_id:loanId, codes:Array.isArray(codes) ? codes : [codes] }),
    }),
    selfServiceCreateLoan: (token, body) => apiFetch("/auth/self-service/loans", { method:"POST", headers:{ Authorization:`Bearer ${token}` }, body:JSON.stringify(body) }),
    selfServiceRenewLoan: (token, id, body) => apiFetch(`/auth/self-service/loans/${id}/renew`, { method:"POST", headers:selfServiceHeaders(token), body:JSON.stringify(body) }),
    selfServiceReturnLoan: (token, id, body) => apiFetch(`/auth/self-service/loans/${id}/return`, { method:"POST", headers:selfServiceHeaders(token), body:JSON.stringify(body) }),
    selfServiceLogout: () => apiFetch("/auth/self-service/logout", { method:"POST", body:"{}" }),
  },
  controle: {
    selfServiceSettings: () => apiFetch("/controle/autoatendimento", { cache:"no-store" }),
    updateSelfServiceSettings: settings => apiFetch("/controle/autoatendimento", {
      method:"PUT",
      body:JSON.stringify(settings),
    }),
  },
  books: {
    list:   (q="", genre="") => apiFetch(`/books/?q=${encodeURIComponent(q)}&genre=${encodeURIComponent(genre)}`),
    get:    id               => apiFetch(`/books/${id}`),
    lookupIsbn: (isbn, source="manual") => apiFetch(`/books/isbn-lookup?isbn=${encodeURIComponent(isbn)}&source=${encodeURIComponent(source)}`),
    lookupIsbnVision: (image, provider, signal) => apiFetch("/books/isbn-vision", { method:"POST", body:JSON.stringify({ image, provider }), signal }),
    create: body             => apiFetch("/books/",      { method:"POST",   body:JSON.stringify(body) }),
    update: (id,body)        => apiFetch(`/books/${id}`, { method:"PUT",    body:JSON.stringify(body) }),
    delete: id               => apiFetch(`/books/${id}`, { method:"DELETE" }),
    deleteExemplar: (id,code) => apiFetch(`/books/${id}/exemplars/${encodeURIComponent(code)}`, { method:"DELETE" }),
  },
  students: {
    list:      (q="",cls="",sala="") => apiFetch(`/students/?q=${encodeURIComponent(q)}&class=${encodeURIComponent(cls)}&sala_id=${encodeURIComponent(sala)}`),
    get:       id                    => apiFetch(`/students/${id}`),
    create:    body                  => apiFetch("/students/",      { method:"POST",   body:JSON.stringify(body) }),
    update:    (id,body)             => apiFetch(`/students/${id}`, { method:"PUT",    body:JSON.stringify(body) }),
    delete:    id                    => apiFetch(`/students/${id}`, { method:"DELETE" }),
    importCSV: text                  => apiFetch("/students/import/csv", { method:"POST", headers:{"Content-Type":"text/plain"}, body:text }),
    toggleAccess: (id, isLibrarian)  => apiFetch(`/students/${id}/access`, { method:"PATCH", body:JSON.stringify({ is_librarian: isLibrarian }) }),
  },
  loans: {
    list:   (status="") => apiFetch(`/loans/?status=${status}`),
    get:    id           => apiFetch(`/loans/${id}`),
    create: body         => apiFetch("/loans/",              { method:"POST", body:JSON.stringify(body) }),
    return: (id,body)    => apiFetch(`/loans/${id}/return`,  { method:"POST", body:JSON.stringify(body) }),
    renew:  (id,body={}) => apiFetch(`/loans/${id}/renew`,   { method:"POST", body:JSON.stringify(body) }),
  },
  reports: {
    data:            ()          => apiFetch("/reports/data"),
    chartSummary:    ()          => apiFetch("/reports/chart-summary"),
    topBooks:        (n=8)       => apiFetch(`/reports/top-books?limit=${n}`),
    byClass:         ()          => apiFetch("/reports/by-class"),
    monthly:         ()          => apiFetch("/reports/monthly"),
    generateMonthly: (body={})   => apiFetch("/reports/monthly/generate", { method:"POST", body:JSON.stringify(body) }),
    exportURL:       type        => `${API_BASE}/reports/export/${type}`,
  },
  rooms: {
    list:   ()         => apiFetch("/rooms/"),
    get:    id         => apiFetch(`/rooms/${id}`),
    create: body       => apiFetch("/rooms/",      { method:"POST",   body:JSON.stringify(body) }),
    update: (id,body)  => apiFetch(`/rooms/${id}`, { method:"PUT",    body:JSON.stringify(body) }),
    delete: id         => apiFetch(`/rooms/${id}`, { method:"DELETE" }),
  },
  genres: {
    list:   ()         => apiFetch("/genres/"),
    create: body       => apiFetch("/genres/",      { method:"POST",   body:JSON.stringify(body) }),
    update: (id,body)  => apiFetch(`/genres/${id}`, { method:"PUT",    body:JSON.stringify(body) }),
    delete: id         => apiFetch(`/genres/${id}`, { method:"DELETE" }),
  },
  qr: {
    decode:        b64        => apiFetch("/qr/decode",             { method:"POST", body:JSON.stringify({ image:b64 }) }, true),
    generate:      (data,col) => apiFetch("/qr/generate",           { method:"POST", body:JSON.stringify({ data, color:col }) }),
    cardBook:      id         => apiFetch(`/qr/card/book/${id}`),
    cardStudent:   id         => apiFetch(`/qr/card/student/${id}`),
    cardAdmin:     (login, password) => apiFetch(`/qr/card/admin/${login}`, { method: "POST", body: JSON.stringify({ password }) }),
    login:         (code, password) => apiFetch("/qr/login",         { method:"POST", body:JSON.stringify({ code, password }) }),
    start:         ()         => apiFetch("/qr/start",              { method:"POST", body:"{}" }),
    stop:          ()         => apiFetch("/qr/stop",               { method:"POST", body:"{}" }),
    result:        ()         => apiFetch("/qr/result"),
  },
  health: () => apiFetch("/health"),
  ready: () => apiFetch("/ready"),
};

function selfServiceHeaders(token) {
  return { Authorization: "Bearer " + token };
}