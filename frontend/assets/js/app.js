/**
 * assets/js/app.js — Controller principal: auth, navegação, sync, empréstimo, devolução.
 */

// IMPORTANTE: Senhas não devem estar no código do cliente!
// A autenticação é validada no backend via API.
// Credenciais padrão para desenvolvimento são carregadas do backend de forma segura.

let currentUser = null; // { role:'admin'|'librarian', login, name, student? }
const SELF_SERVICE_PERMISSION_KEYS = ["enabled", "allow_borrow", "allow_return", "allow_renew"];
let pendingLoan = { book:null, exemplar:null, student:null, exemplarId:null, studentQr:null };
let pendingDevolutionId = null;
let pendingDevolutionStudentQr = null;
let pendingReturnLoanId = null;
let pendingReturnExemplarQr = null;
let pendingDevolutionQr = null;
let scannedLoanStudentId = null;
let pendingRenewalStudentQr = null;
let _historyStudentId = null; // ID do aluno cujo histórico está aberto no momento
let selfServiceHistory = [];
let selfServiceSettings = {
  enabled: false,
  allow_borrow: false,
  allow_return: false,
  allow_renew: false,
  renewal_days: 7,
};
const THEME_STORAGE_KEY = "biblioteca-theme";
const SESSION_COOKIE_KEY = "biblioteca-session";
const SESSION_TIMEOUT_MS = 30 * 60 * 1000;

function getSessionCookie() {
  const value = document.cookie.match(new RegExp('(?:^|; )' + SESSION_COOKIE_KEY + '=([^;]*)'));
  if (!value) return null;
  try {
    const parsed = JSON.parse(decodeURIComponent(value[1]));
    if (!parsed || !parsed.login || !parsed.role) return null;
    return parsed;
  } catch {
    return null;
  }
}

function setSessionCookie(user) {
  if (!user?.login || !user?.role) return;
  const payload = encodeURIComponent(JSON.stringify({
    role: user.role,
    login: user.login,
    name: user.name || user.login,
    student: user.student || null,
    lastActivity: Date.now(),
  }));
  document.cookie = `${SESSION_COOKIE_KEY}=${payload}; path=/; max-age=${60 * 60 * 24 * 7}; SameSite=Lax`;
}

function clearSessionCookie() {
  document.cookie = `${SESSION_COOKIE_KEY}=; path=/; max-age=0; SameSite=Lax`;
}

function isSessionExpired(session) {
  if (!session?.lastActivity) return true;
  return Date.now() - Number(session.lastActivity) >= SESSION_TIMEOUT_MS;
}

function resetSessionActivity() {
  if (!currentUser?.login) return;
  const session = getSessionCookie();
  if (!session) return;
  session.lastActivity = Date.now();
  document.cookie = `${SESSION_COOKIE_KEY}=${encodeURIComponent(JSON.stringify({
    ...session,
    lastActivity: session.lastActivity,
  }))}; path=/; max-age=${60 * 60 * 24 * 7}; SameSite=Lax`;
}

function scheduleSessionTimeout() {
  if (!currentUser?.login) return;
  const session = getSessionCookie();
  if (!session) return;
  if (isSessionExpired(session)) {
    doLogout({ confirmPrompt: false, reason: "Sessão expirada por inatividade." });
    return;
  }

  const remaining = SESSION_TIMEOUT_MS - (Date.now() - Number(session.lastActivity || Date.now()));
  const timeoutMs = Math.max(1000, remaining);
  clearTimeout(window.__session_timeout_handle);
  window.__session_timeout_handle = setTimeout(() => {
    if (!currentUser) return;
    const currentSession = getSessionCookie();
    if (currentSession && !isSessionExpired(currentSession)) {
      scheduleSessionTimeout();
      return;
    }
    doLogout({ confirmPrompt: false, reason: "Sessão expirada por inatividade." });
  }, timeoutMs);
}

function getPreferredTheme() {
  const stored = localStorage.getItem(THEME_STORAGE_KEY);
  if (stored === "dark" || stored === "light") return stored;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function applyTheme(theme) {
  const selectedTheme = theme === "dark" ? "dark" : "light";
  document.body.classList.toggle("theme-dark", selectedTheme === "dark");
  document.documentElement.setAttribute("data-theme", selectedTheme);
  document.body.dataset.theme = selectedTheme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", selectedTheme === "dark" ? "#04030a" : "#1a4f8a");

  const button = Utils.el("theme-toggle-btn");
  const topbarButton = Utils.el("theme-toggle-topbar-btn");

  const buttonContent = selectedTheme === "dark"
    ? `<i class="ti ti-sun-high"></i><span class="theme-toggle-text">Usar modo claro</span>`
    : `<i class="ti ti-moon"></i><span class="theme-toggle-text">Ativar modo escuro</span>`;

  if (button) {
    button.innerHTML = buttonContent;
  }
  if (topbarButton) {
    topbarButton.innerHTML = selectedTheme === "dark" ? `<i class="ti ti-sun-high"></i>` : `<i class="ti ti-moon"></i>`;
    topbarButton.title = selectedTheme === "dark" ? "Usar modo claro" : "Ativar modo escuro";
  }

  localStorage.setItem(THEME_STORAGE_KEY, selectedTheme);
}

function toggleTheme() {
  const nextTheme = document.body.classList.contains("theme-dark") ? "light" : "dark";
  applyTheme(nextTheme);
  Utils.toast(nextTheme === "dark" ? "Modo escuro ativado." : "Modo claro ativado.", "info");
}

let _syncInFlight = false;
let _syncPromise = null;
let _forceSyncQueued = false;
let _lastSuccessfulSyncTs = 0;
const SYNC_COOLDOWN_MS = 7000;
const CROSS_INSTANCE_SYNC_INTERVAL_MS = 30000;
const SELF_SERVICE_SETTINGS_SYNC_INTERVAL_MS = 30000;
let _realtimeEventSource = null;
let _crossInstanceSyncTimer = null;
let _crossInstanceSyncInFlight = false;
let _selfServiceSettingsSyncTimer = null;
let _selfServiceSettingsSyncInFlight = false;
let _networkListenersRegistered = false;

function isBrowserOffline() {
  if (typeof navigator === "undefined" || navigator.onLine !== false) return false;
  const hostname = typeof window !== "undefined" ? window.location?.hostname : "";
  return !["localhost", "127.0.0.1", "::1"].includes(hostname);
}

function setCloudConnectionStatus(message, icon = "ti-cloud-off") {
  const status = Utils.el("cloud-status");
  if (status) {
    status.innerHTML = `<span style="color:var(--amber)"><i class="ti ${icon}"></i> ${message}</span>`;
  }
}

function handleBrowserOffline() {
  if (!isBrowserOffline()) return;
  setCloudConnectionStatus("Sem conexão de rede — dados já carregados permanecem visíveis.");
  if (_realtimeEventSource) {
    _realtimeEventSource.close();
    _realtimeEventSource = null;
  }
}

function handleBrowserOnline() {
  setCloudConnectionStatus("Conexão restaurada — atualizando dados...", "ti-loader");
  setupRealtimeSync();
  if (currentUser?.role === "self_service") {
    loadSelfServiceSettings();
    loadSelfServiceHistory();
    return;
  }
  if (currentUser) {
    syncAll({ force: true }).catch(error => {
      console.warn("Não foi possível atualizar após a reconexão:", error.message);
    });
  }
}

function setupNetworkStatus() {
  if (_networkListenersRegistered || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  _networkListenersRegistered = true;
  window.addEventListener("offline", handleBrowserOffline);
  window.addEventListener("online", handleBrowserOnline);
  if (isBrowserOffline()) handleBrowserOffline();
}

function debounce(fn, wait = 120) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

const renderScheduler = {
  books: debounce(() => renderBooks(), 140),
  students: debounce(() => renderStudents(), 140),
  rooms: debounce(() => renderRooms(), 140),
  loans: debounce(() => renderLoans(), 140),
};

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && currentUser) {
      syncData({ force: false });
    }
  });
}

// ── Auth: login tradicional (usuário/senha) ───────────────────────────
async function doLogin() {
  const user  = Utils.el("login-user").value.trim();
  const pass  = Utils.el("login-pass").value;
  const errEl = Utils.el("login-err");
  errEl.textContent = "";
  
  if (!user || !pass) {
    errEl.textContent = "Usuário e senha são obrigatórios.";
    return;
  }

  try {
    // Valida as credenciais no backend de forma segura
    const response = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ login: user, password: pass })
    });

    if (!response.ok) {
      const error = await response.json().catch(() => null);
      if (response.status === 401) {
        errEl.textContent = error?.error || "Usuário ou senha incorretos.";
      } else if (response.status === 503) {
        errEl.textContent = error?.error || "Banco indisponível. Verifique a conexão do servidor.";
      } else if (response.status >= 500) {
        errEl.textContent = error?.error || "Erro interno no servidor. Consulte os logs do backend.";
      } else {
        errEl.textContent = error?.error || "Erro ao fazer login.";
      }
      Utils.el("login-pass").value = "";
      return;
    }

    const result = await response.json();
      if (result.access === "admin") {
      _finishLogin({ role: "admin", login: result.login, name: result.name });
    } else if (result.access === "librarian") {
      _finishLogin({ role: "librarian", login: result.login, name: result.name });
    } else {
      errEl.textContent = "Nome ou senha incorretos.";
      Utils.el("login-pass").value = "";
    }
  } catch (error) {
    console.error("Erro ao fazer login:", error);
    errEl.textContent = "Erro de conexão. Tente novamente.";
    Utils.el("login-pass").value = "";
  }
}

// ── Auth: login por QR Code (carteirinha) ─────────────────────────────
async function startQRLogin() {
  await QRScanner.start(null, async (res) => {
    const code = res.primary;
    if (!code) { Utils.toast("Código não reconhecido.","error"); return; }
    try {
      const password = code.startsWith("ADMIN-")
        ? await Utils.promptPassword({
          title: "Acesso administrativo",
          message: "Digite sua senha administrativa para confirmar o acesso.",
          confirmText: "Continuar",
        })
        : "";
      if (code.startsWith("ADMIN-") && password === null) return;
      const r = await API.qr.login(code, password);
      if (r.access === "admin") {
        const adminData = r.data || {};
        const login = adminData.login || "admin";
        const name = adminData.nome || (login === "bibliotecario" ? "Bibliotecário" : "Administrador");
        await _finishLogin({ role:"admin", login, name });
      } else if (r.access === "librarian") {
        const student = r.data;
        await _finishLogin({ role:"librarian", login:student.carteirinha||student.id, name:student.nome, student }, true);
      } else {
        _showQRLoginResult({
          icon:"ti-lock", color:"var(--red)",
          title:"Acesso negado",
          sub: r.message || "Esta carteirinha não possui acesso ao painel.",
          action:null,
        });
      }
    } catch(e) { Utils.toast("Erro ao validar QR: "+e.message,"error"); }
  });
}

function openSelfServiceLoginScreen() {
  if (!selfServiceSettings.enabled) {
    Utils.toast("O Autoatendimento está desativado pelo administrador.", "error");
    return;
  }
  Utils.el("self-service-kiosk-status").textContent = "";
  Utils.el("login-screen").style.display = "none";
  Utils.el("self-service-login-screen").style.display = "flex";
}

function returnFromSelfServiceLoginScreen() {
  if (currentUser?.role === "self_service") return;
  Utils.el("self-service-login-screen").style.display = "none";
  Utils.el("login-screen").style.display = "flex";
}

async function leaveSelfServiceStudentSession() {
  if (currentUser?.role !== "self_service") return;
  await API.auth.selfServiceLogout().catch(() => {});
  currentUser = null;
  selfServiceHistory = [];
  clearSessionCookie();
  clearTimeout(window.__session_timeout_handle);
  Charts.destroy();
  Utils.el("app").style.display = "none";
  Utils.el("login-screen").style.display = "none";
  Utils.el("self-service-login-screen").style.display = "flex";
  Utils.el("self-service-kiosk-status").textContent = "Pronto para ler a carteirinha do próximo aluno.";
  document.body.classList.remove("role-self-service");
}

async function startSelfServiceLogin() {
  const statusEl = Utils.el("self-service-kiosk-status");
  statusEl.textContent = "Aponte a câmera para o QR Code da carteirinha.";
  try {
    await QRScanner.start(null, async (result) => {
      const code = String(result?.primary || "").trim();
      if (!code) {
        statusEl.textContent = "Não foi possível ler a carteirinha. Toque em Ler carteirinha para tentar novamente.";
        return;
      }
      statusEl.textContent = "Carteirinha lida. Carregando o histórico...";
      try {
        const session = await API.auth.selfServiceLogin(code);
        await _finishLogin({
          role: "self_service",
          login: "autoatendimento",
          name: session.name || "Aluno",
          accessToken: session.token,
        });
      } catch (error) {
        statusEl.textContent = `${error.message || "Carteirinha não reconhecida."} Toque em Ler carteirinha para tentar novamente.`;
      }
    }, {
      onError: (error) => {
        statusEl.textContent = `${error.message || "Não foi possível iniciar a câmera."} Verifique a permissão da câmera e tente novamente.`;
      },
    });
  } catch (error) {
    statusEl.textContent = `${error.message || "Não foi possível iniciar a câmera."} Verifique a permissão da câmera e tente novamente.`;
  }
}

function _showQRLoginResult({icon, color, title, sub, action}) {
  Utils.el("login-card-form").style.display = "none";
  const body = Utils.el("login-qr-result-body");
  body.innerHTML = `
    <div class="login-qr-success">
      <i class="ti ${icon}" style="color:${color};"></i>
      <div class="lqs-title">${title}</div>
      <div class="lqs-sub">${sub}</div>
      ${action ? `<button class="btn btn-login" style="margin-top:1.25rem;" id="qr-login-confirm-btn"><i class="ti ti-login" style="vertical-align:-2px;margin-right:6px;"></i>Entrar</button>` : ""}
    </div>`;
  if (action) Utils.el("qr-login-confirm-btn").onclick = action;
  Utils.el("login-card-qr-result").style.display = "block";
}

function cancelQRLoginResult() {
  Utils.el("login-card-qr-result").style.display = "none";
  Utils.el("login-qr-result-body").innerHTML = "";
  Utils.el("login-card-form").style.display = "block";
}

// ── Finaliza login (qualquer origem) e aplica permissões ──────────────
async function _finishLogin(user, showRoleToast) {
  if (user.role === "self_service") {
    currentUser = user;
    clearSessionCookie();
    clearTimeout(window.__session_timeout_handle);
    document.body.classList.add("role-self-service");
    Utils.el("login-screen").style.display = "none";
    Utils.el("self-service-login-screen").style.display = "none";
    Utils.el("app").style.display = "flex";
    Utils.el("sb-user-name").textContent = user.name;
    Utils.el("sb-avatar-initials").textContent = user.name.split(" ").map(word => word[0]).slice(0, 2).join("").toUpperCase();
    Utils.el("sb-role-badge").textContent = "Autoatendimento";
    updateSelfServiceBorrowButton();
    navigateTo("auto-historico");
    return;
  }

  document.body.classList.remove("role-self-service");
  currentUser = user;
  setSessionCookie(user);
  scheduleSessionTimeout();
  Utils.el("login-screen").style.display = "none";
  Utils.el("self-service-login-screen").style.display = "none";
  Utils.el("login-card-qr-result").style.display = "none";
  Utils.el("login-qr-result-body").innerHTML = "";
  Utils.el("login-card-form").style.display = "block";
  Utils.el("app").style.display = "flex";

  const ini = user.name.split(" ").map(w=>w[0]).slice(0,2).join("").toUpperCase();
  Utils.el("sb-avatar-initials").textContent = ini;
  Utils.el("sb-user-name").textContent = user.name;
  const roleBadge = Utils.el("sb-role-badge");
  roleBadge.innerHTML = user.role === "librarian"
    ? `<span class="role-badge role-librarian"><i class="ti ti-id-badge2"></i>Bibliotecário</span>`
    : `<span class="role-badge role-admin"><i class="ti ti-shield-check"></i>Administrador</span>`;
  _applyRolePermissions();
  _applyRolePermissions();
  navigateTo(getInitialPage(user));
  await syncAll();

  if (showRoleToast) {
    Utils.el("role-success-icon").style.color = "var(--green)";
    Utils.el("role-success-title").textContent = "Você entrou como Bibliotecário";
    Utils.el("role-success-sub").textContent = `${user.name} — acesso liberado para empréstimos, devoluções e renovações.`;
    Utils.openModal("modal-role-success");
  }
}

// ── Permissões por role ────────────────────────────────────────────────
function _applyRolePermissions() {
  const isLibrarian = currentUser?.role === "librarian";
  Utils.qsa('[data-role="admin"]').forEach(el => el.classList.toggle("lib-hidden", isLibrarian));
  Utils.qsa('[data-role="librarian-hide"]').forEach(el => el.classList.toggle("lib-hidden", isLibrarian));
  document.body.classList.toggle("role-librarian", isLibrarian);
  updateLoanDaysControl();
  if (isLibrarian) {
    const active = Utils.qs(".page.active");
    const adminOnlyPages = ["alunos","salas","generos","relatorios","livros","controle"];
    if (active && adminOnlyPages.includes(active.id.replace("page-",""))) navigateTo("emprestimo");
  }
}

function isLibrarian() { return currentUser?.role === "librarian"; }

function isOperationAllowedForCurrentUser(setting) {
  if (["librarian", "self_service"].includes(currentUser?.role)) {
    return selfServiceSettings[setting] === true;
  }
  return true;
}

function configuredLoanDays() {
  const days = Number(selfServiceSettings.renewal_days);
  return Number.isInteger(days) && days >= 1 && days <= 365 ? days : 7;
}

function updateLoanDaysControl() {
  const select = Utils.el("loan-days");
  if (!select) return;

  const days = configuredLoanDays();
  const isAdmin = currentUser?.role === "admin";
  if (!isAdmin) {
    select.innerHTML = `<option value="${days}">${days} dias (definido pelo administrador)</option>`;
    select.value = String(days);
  } else {
    const options = [...new Set([days, 7, 14, 3, 30])];
    select.innerHTML = options.map(option =>
      `<option value="${option}">${option} dias${option === days ? " (padrão)" : ""}</option>`
    ).join("");
    select.value = String(days);
  }
  select.disabled = !isAdmin;
  const help = Utils.el("loan-days-help");
  if (help) {
    help.textContent = isAdmin
      ? "O administrador pode ajustar o prazo deste empréstimo."
      : "Prazo definido pelo administrador; este perfil não pode alterá-lo.";
  }
}

function updateSelfServiceEntryButton() {
  const button = Utils.el("self-service-open-btn");
  if (!button) return;
  const enabled = Boolean(selfServiceSettings.enabled);
  button.disabled = !enabled;
  button.hidden = !enabled;
  button.style.display = enabled ? "inline-flex" : "none";
  button.setAttribute("aria-disabled", String(!enabled));
  button.title = enabled ? "Abrir Autoatendimento" : "Autoatendimento desativado";
}

function updateSelfServiceBorrowButton() {
  const button = Utils.el("self-service-borrow-scan-btn");
  if (!button) return;
  const enabled = currentUser?.role === "self_service" && isOperationAllowedForCurrentUser("allow_borrow");
  button.disabled = !enabled;
  button.setAttribute("aria-disabled", String(!enabled));
  button.title = enabled ? "Ler o QR Code do exemplar" : "Empréstimos pelo Autoatendimento estão desativados";
  const status = Utils.el("self-service-borrow-status");
  if (status && currentUser?.role === "self_service" && !enabled) {
    status.textContent = "Empréstimos pelo Autoatendimento estão desativados pelo administrador.";
  }
}

async function loadSelfServiceSettings() {
  const status = Utils.el("self-service-settings-status");
  try {
    const updatedSettings = await API.controle.selfServiceSettings();
    const settingsChanged = [
      ...SELF_SERVICE_PERMISSION_KEYS,
      "renewal_days",
    ].some(key => updatedSettings[key] !== selfServiceSettings[key]);
    selfServiceSettings = updatedSettings;
    updateSelfServiceEntryButton();
    updateSelfServiceBorrowButton();
    if (settingsChanged) {
      for (const key of SELF_SERVICE_PERMISSION_KEYS) {
        const input = Utils.el(`self-service-setting-${key}`);
        if (input) input.checked = selfServiceSettings[key];
      }
      const daysInput = Utils.el("self-service-setting-renewal_days");
      if (daysInput) daysInput.value = selfServiceSettings.renewal_days;
    }
    updateLoanDaysControl();
    if (status) status.textContent = "Controles carregados.";
    return selfServiceSettings;
  } catch (error) {
    if (status) status.textContent = `Não foi possível carregar os controles: ${error.message}`;
    if (error.code !== "NETWORK_UNAVAILABLE") {
      console.error("Erro ao carregar controles do Autoatendimento:", error);
    }
    updateSelfServiceEntryButton();
    updateSelfServiceBorrowButton();
    return null;
  }
}

function setupSelfServiceSettingsSync() {
  const refreshSettings = async () => {
    if (document.hidden || _selfServiceSettingsSyncInFlight) return;
    _selfServiceSettingsSyncInFlight = true;
    try {
      await loadSelfServiceSettings();
      if (currentUser?.role === "self_service") await loadSelfServiceHistory();
    } finally {
      _selfServiceSettingsSyncInFlight = false;
    }
  };

  if (_selfServiceSettingsSyncTimer === null) {
    _selfServiceSettingsSyncTimer = setInterval(
      refreshSettings,
      SELF_SERVICE_SETTINGS_SYNC_INTERVAL_MS,
    );
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refreshSettings();
  });
}

async function saveSelfServiceSettings() {
  if (currentUser?.role !== "admin") {
    Utils.toast("Somente o administrador pode alterar esses controles.", "error");
    return;
  }
  const settings = {};
  for (const key of SELF_SERVICE_PERMISSION_KEYS) {
    settings[key] = Utils.el(`self-service-setting-${key}`).checked;
  }
  settings.renewal_days = Number(Utils.el("self-service-setting-renewal_days").value);
  if (!Number.isInteger(settings.renewal_days) || settings.renewal_days < 1 || settings.renewal_days > 365) {
    Utils.toast("O prazo de empréstimo e renovação deve ser um número inteiro entre 1 e 365 dias.", "error");
    return;
  }
  const status = Utils.el("self-service-settings-status");
  const button = Utils.el("self-service-settings-save");
  if (button) button.disabled = true;
  if (status) status.textContent = "Salvando controles...";
  try {
    selfServiceSettings = await API.controle.updateSelfServiceSettings(settings);
    updateSelfServiceEntryButton();
    updateSelfServiceBorrowButton();
    updateLoanDaysControl();
    if (status) status.textContent = "Controles salvos.";
    Utils.toast("Controles do Autoatendimento atualizados.", "success");
  } catch (error) {
    if (status) status.textContent = `Erro ao salvar: ${error.message}`;
    Utils.toast(`Não foi possível salvar: ${error.message}`, "error");
  } finally {
    if (button) button.disabled = false;
  }
}

async function doLogout({ confirmPrompt = true, reason = "" } = {}) {
  if (confirmPrompt) {
    const confirmed = await Utils.confirmDialog("Deseja realmente sair do sistema?", {
      title: "Confirmar saída",
      confirmText: "Sim, sair",
      cancelText: "Continuar no sistema",
      danger: true,
    });
    if (!confirmed) return;
  }
  if (currentUser?.role === "self_service") await API.auth.selfServiceLogout().catch(() => {});
  currentUser = null;
  clearSessionCookie();
  clearTimeout(window.__session_timeout_handle);
  Charts.destroy();
  Utils.el("app").style.display = "none";
  Utils.el("login-screen").style.display = "flex";
  Utils.el("self-service-login-screen").style.display = "none";
  Utils.el("login-user").value = "";
  Utils.el("login-pass").value = "";
  Utils.el("login-err").textContent = "";
  cancelQRLoginResult();
  Utils.qsa('[data-role="admin"]').forEach(el => el.classList.remove("lib-hidden"));
  document.body.classList.remove("role-librarian");
  document.body.classList.remove("role-self-service");
  toggleMobileSidebar(false);
  if (reason) Utils.toast(reason, "info");
}

function toggleMobileSidebar(force) {
  const shouldOpen = typeof force === "boolean" ? force : !document.body.classList.contains("sidebar-open");
  document.body.classList.toggle("sidebar-open", shouldOpen);
}

function setupNavigationBindings() {
  Utils.qsa(".nav-btn[data-page]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const page = btn.dataset.page;
      if (!page) return;
      navigateTo(page);
      saveLastAdminPage(page);
      toggleMobileSidebar(false);
    });
  });

  Utils.qsa("#emp-tabs .tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab;
      if (!tab) return;
      Utils.qsa("#emp-tabs .tab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");

      const novo = Utils.el("tab-novo");
      const lista = Utils.el("tab-lista");
      if (novo) novo.style.display = tab === "novo" ? "block" : "none";
      if (lista) lista.style.display = tab === "lista" ? "block" : "none";
      if (tab === "lista") renderLoans();
    });
  });
}


function improveFormAccessibility() {
  const controls = Utils.qsa("input, select, textarea");

  controls.forEach((control, idx) => {
    if (control.type === "hidden" || control.id === "csv-file-input") return;

    if (!control.id) control.id = `field-auto-${idx + 1}`;

    const hasAccessibleName =
      control.getAttribute("aria-label") ||
      control.getAttribute("aria-labelledby") ||
      control.getAttribute("title");

    const explicitLabel = Utils.qs(`label[for="${control.id}"]`);
    const nearbyLabel = control.closest(".form-group, .form-field")?.querySelector("label");
    const label = explicitLabel || nearbyLabel;

    if (label && !label.getAttribute("for")) {
      label.setAttribute("for", control.id);
    }

    if (!hasAccessibleName) {
      const baseText = (label?.textContent || control.getAttribute("placeholder") || control.name || control.id || "campo").trim();
      control.setAttribute("aria-label", baseText.replace(/\*/g, "").trim());
    }
  });
}


// ── Sync ──────────────────────────────────────────────────────────────
async function syncAll({ force = false, render = true } = {}) {
  const activePage = Utils.qs(".page.active")?.id?.replace("page-", "") || "dashboard";
  const dataSync = syncData({ force, render: false });
  const supplementarySyncs = [];
  if (["dashboard", "alunos", "salas"].includes(activePage)) {
    supplementarySyncs.push(syncRooms({ render: false }));
  }
  if (["livros", "generos"].includes(activePage)) {
    supplementarySyncs.push(syncGenres({ render: false }));
  }

  await dataSync;
  if (render) _renderActivePage({ preserveLoanForm: force });

  if (supplementarySyncs.length) {
    await Promise.all(supplementarySyncs);
    if (render) _renderActivePage({ preserveLoanForm: force });
  }
}

function _renderActivePage({ preserveLoanForm = false } = {}) {
  const activePage = Utils.qs(".page.active")?.id?.replace("page-", "") || "dashboard";
  if (activePage === "dashboard") renderDashboard();
  if (activePage === "livros") renderBooks();
  if (activePage === "alunos") renderStudents();
  if (activePage === "salas") renderRooms();
  if (activePage === "generos") renderGenres();
  if (activePage === "emprestimo") {
    renderLoans();
    if (!preserveLoanForm) {
      resetLoanForm();
      renderLoanScanPanel();
    }
  }
  if (activePage === "relatorios") Charts.refresh();
}

async function syncData({ force = false, render = true } = {}) {
  if (currentUser?.role === "self_service") return;
  if (document.hidden && !force) return;
  if (_syncPromise) {
    if (force) _forceSyncQueued = true;
    return _syncPromise;
  }

  const hasCachedData = !!(Store.books().length || Store.students().length || Store.loans().length);
  const elapsedSinceLastSync = Date.now() - _lastSuccessfulSyncTs;
  if (!force && hasCachedData && elapsedSinceLastSync < SYNC_COOLDOWN_MS) {
    return;
  }

  _syncInFlight = true;
  _forceSyncQueued = false;
  let syncPromise;
  syncPromise = Promise.resolve().then(async () => {
    try {
      while (true) {
        const st = Utils.el("cloud-status");
        if (st) st.innerHTML = `<i class="ti ti-loader" style="animation:spin 1s linear infinite;display:inline-block;"></i> Sincronizando...`;
        try {
          const results = await Promise.allSettled([
            API.books.list(),
            API.students.list(),
            API.loans.list(),
          ]);
          const setters = [Store.setBooks, Store.setStudents, Store.setLoans];
          const failures = [];
          results.forEach((result, index) => {
            if (result.status === "fulfilled") setters[index](result.value);
            else failures.push(result.reason);
          });
          if (failures.length) {
            const networkUnavailable = failures.some(error => error.code === "NETWORK_UNAVAILABLE");
            if (st) st.innerHTML = `<span style="color:var(--amber)"><i class="ti ti-alert-triangle"></i> ${networkUnavailable ? "Servidor indisponível — os dados exibidos podem estar desatualizados" : "Alguns dados não puderam ser atualizados"}</span>`;
            failures
              .filter(error => error.code !== "NETWORK_UNAVAILABLE")
              .forEach(error => console.warn("Sincronização de dados interrompida:", error.message));
            if (render) _renderActivePage();
          } else {
            _lastSuccessfulSyncTs = Date.now();
            if (st) st.innerHTML = `<span style="color:var(--green)"><i class="ti ti-cloud-check"></i> Conectado — ${new Date().toLocaleTimeString("pt-BR")}</span>`;
            if (render) _renderActivePage();
          }
        } catch (error) {
          if (st) st.innerHTML = `<span style="color:var(--amber)"><i class="ti ti-alert-triangle"></i> ${error.code === "NETWORK_UNAVAILABLE" ? "Servidor indisponível — confira a conexão" : "Banco indisponível — aguardando reconexão"}</span>`;
          if (error.code !== "NETWORK_UNAVAILABLE") {
            console.warn("Sincronização de dados interrompida:", error.message);
          }
          if (render) _renderActivePage();
        }
        const shouldSyncAgain = _forceSyncQueued;
        _forceSyncQueued = false;
        if (!shouldSyncAgain) break;
      }
    } finally {
      if (_syncPromise === syncPromise) {
        _syncPromise = null;
        _syncInFlight = false;
      }
    }
  });
  _syncPromise = syncPromise;
  return syncPromise;
}

// ── Navegação ─────────────────────────────────────────────────────────
const PAGE_META = {
  "auto-historico": { title:"Meu histórico", sub:"Movimentações da sua carteirinha", action:"" },
  dashboard:  { title:"Painel",           sub:"Visão geral da biblioteca",         action:"" },
  emprestimo: { title:"Empréstimos",      sub:"Registrar e gerenciar empréstimos", action:"" },
  livros:     { title:"Acervo",           sub:"Livros por gênero e área",
    action:`<button class="btn btn-primary" onclick="openAddBook()"><i class="ti ti-plus"></i>Novo livro</button>` },
  alunos:     { title:"Alunos",           sub:"Cadastro de alunos por sala",
    action:`<button class="btn btn-primary" onclick="openAddStudent()"><i class="ti ti-plus"></i>Novo aluno</button>` },
  salas:      { title:"Salas",            sub:"Organização de alunos por sala",
    action:`<button class="btn btn-primary" onclick="openAddRoom()"><i class="ti ti-plus"></i>Nova sala</button>` },
  generos:    { title:"Gêneros de Livro", sub:"Tipos e categorias do acervo",
    action:`<button class="btn btn-primary" onclick="openAddGenre()"><i class="ti ti-plus"></i>Novo gênero</button>` },
  relatorios: { title:"Relatórios",       sub:"Gráficos e exportação",
    action:`<button class="btn" onclick="refreshReports()"><i class="ti ti-refresh"></i>Atualizar</button>` },
  controle:   { title:"Controle",         sub:"Permissões e regras de operação", action:"" },
  config:     { title:"Configurações",    sub:"Sistema e conexão", action:"" },
};

const LAST_ADMIN_PAGE_KEY_PREFIX = "biblioteca-last-admin-page:";

function getInitialPage(user) {
  if (user.role === "librarian") return "emprestimo";
  if (user.role !== "admin") return "dashboard";

  try {
    const page = localStorage.getItem(`${LAST_ADMIN_PAGE_KEY_PREFIX}${user.login}`);
    return page && page !== "auto-historico" && Object.prototype.hasOwnProperty.call(PAGE_META, page)
      ? page
      : "dashboard";
  } catch (error) {
    console.warn("Não foi possível restaurar a última seção:", error);
    return "dashboard";
  }
}

function saveLastAdminPage(page) {
  if (currentUser?.role !== "admin" || page === "auto-historico" ||
      !Object.prototype.hasOwnProperty.call(PAGE_META, page)) return;

  try {
    localStorage.setItem(`${LAST_ADMIN_PAGE_KEY_PREFIX}${currentUser.login}`, page);
  } catch (error) {
    console.warn("Não foi possível salvar a última seção:", error);
  }
}

function navigateTo(page) {
  if (currentUser?.role === "self_service") page = "auto-historico";
  if (currentUser?.role === "librarian" && page === "controle") page = "emprestimo";
  toggleMobileSidebar(false);
  Utils.qsa(".page").forEach(p => p.classList.remove("active"));
  Utils.qsa(".nav-btn[data-page]").forEach(b => b.classList.remove("active"));
  Utils.el("page-"+page)?.classList.add("active");
  Utils.qs(`.nav-btn[data-page="${page}"]`)?.classList.add("active");
  const meta = PAGE_META[page] || {};
  Utils.el("topbar-title").textContent  = meta.title || page;
  Utils.el("topbar-sub").textContent    = meta.sub   || "";
  // Bibliotecário vê o acervo mas não pode cadastrar novos livros
  Utils.el("topbar-actions").innerHTML  = (page==="livros" && isLibrarian()) ? "" : (meta.action || "");
  if (page==="dashboard")  renderDashboard();
  if (page==="livros")     renderBooks();
  if (page==="alunos")     renderStudents();
  if (page==="salas")      renderRooms();
  if (page==="generos")    renderGenres();
  if ((page==="alunos" || page==="salas") && Store.rooms().length === 0) {
    syncRooms({ render: true });
  }
  if (page==="generos" && Store.genres().length === 0) {
    syncGenres({ render: true });
  }
  if (page==="emprestimo") { renderLoans(); resetLoanForm(); renderLoanScanPanel(); }
  if (page==="relatorios") { Charts.init(); Reports.init(); }
  if (page==="controle") loadSelfServiceSettings();
  if (page==="auto-historico") loadSelfServiceHistory();
  if (page==="config" && isLibrarian()) {
    Utils.el("topbar-actions").innerHTML = "";
  }
}

function escapeSelfServiceHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

async function loadSelfServiceHistory() {
  const status = Utils.el("self-service-history-status");
  const rows = Utils.el("self-service-history-rows");
  if (!currentUser?.accessToken || !status || !rows) return;
  status.textContent = "Carregando seu histórico...";
  rows.innerHTML = "";
  try {
    const result = await API.auth.selfServiceHistory(currentUser.accessToken);
    const student = result.student || {};
    currentUser.studentId = student.id || null;
    selfServiceHistory = result.history || [];
    Utils.el("self-service-student-name").textContent = student.name || currentUser.name;
    Utils.el("self-service-student-class").textContent = student.class ? `Turma ${student.class}` : "";
    Utils.el("self-service-student-card").textContent = student.card ? `Carteirinha ${student.card}` : "Carteirinha não informada";
    status.textContent = "";
    if (!selfServiceHistory.length) {
      status.textContent = "Nenhuma movimentação encontrada.";
      _renderSelfServiceStudentHistory(student);
      return;
    }
    const booksWithCovers = [];
    rows.innerHTML = selfServiceHistory.map((loan) => {
      const returned = Boolean(loan.returned_at);
      const overdue = !returned && loan.due_date && Utils.daysLeft(loan.due_date) < 0;
      const state = returned ? "Devolvido" : overdue ? "Atrasado" : "Em andamento";
      const stateClass = returned ? "returned" : overdue ? "overdue" : "active";
      const actions = returned ? "" : [
        isOperationAllowedForCurrentUser("allow_renew")
          ? `<button class="btn btn-sm" type="button" data-self-service-action="renew" data-loan-id="${escapeSelfServiceHtml(loan.loan_id)}">Renovar</button>` : "",
        isOperationAllowedForCurrentUser("allow_return")
          ? `<button class="btn btn-sm btn-success" type="button" data-self-service-action="return" data-loan-id="${escapeSelfServiceHtml(loan.loan_id)}">Devolver</button>` : "",
      ].filter(Boolean).join(" ");
      const book = { isbn: loan.book_isbn, titulo: loan.book_title, autor: loan.book_author };
      const hasCover = Boolean(Utils.bookCoverUrl(book, "S") || Utils.bookCoverSearchUrl(book));
      if (hasCover) booksWithCovers.push(book);
      return `<tr>
        <td><div class="history-book-cell"><div class="history-book-cover" aria-hidden="true"><i class="ti ti-book-2"></i>${hasCover ? `<img alt="" loading="lazy" decoding="async">` : ""}</div><div class="history-book-text"><strong>${escapeSelfServiceHtml(loan.book_title)}</strong><small>${escapeSelfServiceHtml(loan.book_author)}</small></div></div></td>
        <td>${escapeSelfServiceHtml(loan.exemplar ? `#${loan.exemplar}` : "—")}</td>
        <td>${escapeSelfServiceHtml(Utils.fmtDate(loan.loan_date))}</td>
        <td>${escapeSelfServiceHtml(Utils.fmtDate(loan.due_date))}</td>
        <td><span class="self-service-status ${stateClass}">${state}</span></td>
        <td>${actions}</td>
      </tr>`;
    }).join("");
    rows.querySelectorAll(".history-book-cover img").forEach((image, index) => {
      Utils.loadBookCover(image, booksWithCovers[index], "S");
    });
    rows.querySelectorAll("[data-self-service-action]").forEach((button) => {
      button.addEventListener("click", () => operateSelfServiceLoan(
        button.dataset.loanId,
        button.dataset.selfServiceAction,
      ));
    });
    _renderSelfServiceStudentHistory(student);
  } catch (error) {
    status.textContent = error.message || "Não foi possível carregar seu histórico.";
  }
}

function _renderSelfServiceStudentHistory(student = {}) {
  const name = student.name || currentUser?.name || "Aluno";
  const active = selfServiceHistory.filter(loan => !loan.returned_at);
  const overdue = active.filter(loan => loan.due_date && Utils.daysLeft(loan.due_date) < 0);
  Utils.el("self-service-student-name").textContent = name;
  Utils.el("self-service-student-class").textContent = student.class ? `Turma ${student.class}` : "";
  Utils.el("self-service-student-card").textContent = student.card
    ? `Carteirinha ${student.card}`
    : "Carteirinha não informada";
  Utils.el("self-service-history-status").textContent = selfServiceHistory.length
    ? `${selfServiceHistory.length} movimentação(ões) · ${active.length} empréstimo(s) ativo(s)${overdue.length ? ` · ${overdue.length} atrasado(s)` : ""}`
    : "Nenhuma movimentação encontrada.";
}

async function operateSelfServiceLoan(loanId, action) {
  const setting = action === "renew" ? "allow_renew" : "allow_return";
  if (!currentUser?.accessToken || !isOperationAllowedForCurrentUser(setting)) {
    Utils.toast("Esta operação está desativada pelo administrador.", "error");
    return;
  }
  const loan = selfServiceHistory.find(item => String(item.loan_id) === String(loanId));
  if (!loan || loan.returned_at) return;

  const actionLabel = action === "renew" ? "renovar" : "devolver";
  const confirmed = await Utils.confirmDialog(
    `Leia novamente a carteirinha de ${currentUser.name || "—"} para ${actionLabel} este empréstimo.\nLivro: ${loan.book_title || "—"}\nExemplar: #${loan.exemplar || "—"}`,
    {
      title: "Ler carteirinha do aluno",
      confirmText: "Ler carteirinha",
      cancelText: "Cancelar",
    },
  );
  if (!confirmed) return;

  try {
    const studentQr = await scanSelfServiceStudentCard();
    if (!studentQr) return;

    if (action === "renew") {
      await API.auth.selfServiceRenewLoan(currentUser.accessToken, loan.loan_id, { student_qr: studentQr });
    } else {
      const verifiedProof = await API.auth.selfServiceVerifyReturnCard(
        currentUser.accessToken,
        loan.loan_id,
        [studentQr],
      );
      const returnConfirmed = await Utils.confirmDialog(
        `Carteirinha confirmada.\nLivro: ${loan.book_title || "—"}\nExemplar: #${loan.exemplar || "—"}\n\nConfirma devolver?`,
        {
          title: "Confirmar devolução",
          confirmText: "Sim, devolver",
          cancelText: "Não",
          danger: true,
        },
      );
      if (!returnConfirmed) return;
      await API.auth.selfServiceReturnLoan(currentUser.accessToken, loan.loan_id, { proof_code: verifiedProof.proof_code });
    }
    await loadSelfServiceHistory();
  } catch (error) {
    await Utils.confirmDialog(error.message || `Não foi possível ${actionLabel} este empréstimo.`, {
      title: "Operação não concluída",
      confirmText: "OK",
      cancelText: "Fechar",
    });
  }
}

function scanSelfServiceStudentCard() {
  if (!currentUser?.studentId) {
    return Promise.reject(new Error("Não foi possível identificar seu cadastro. Saia e leia novamente a carteirinha."));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };

    QRScanner.start(null, async (result) => {
      const codes = [...new Set([
        result?.primary,
        ...(Array.isArray(result?.codes) ? result.codes : []),
      ].map(code => String(code || "").trim()).filter(Boolean))];
      if (codes.length) {
        finish(codes[0]);
        return;
      }
      Utils.toast("Não foi possível ler a carteirinha. Tente novamente.", "error");
      finish(null);
    }, {
      suppressToasts: true,
      onError: (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      },
    }).catch((error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

async function startSelfServiceBookScan() {
  const button = Utils.el("self-service-borrow-scan-btn");
  const status = Utils.el("self-service-borrow-status");
  if (!currentUser?.accessToken || !isOperationAllowedForCurrentUser("allow_borrow")) {
    updateSelfServiceBorrowButton();
    return;
  }

  if (!currentUser.studentId) {
    if (status) status.textContent = "Não foi possível identificar seu cadastro. Saia e leia novamente a carteirinha.";
    return;
  }
  if (status) status.textContent = "Leia novamente sua carteirinha para iniciar o empréstimo.";
  try {
    const studentQr = await scanSelfServiceStudentCard();
    if (!studentQr) {
      if (status) status.textContent = "Carteirinha não confirmada. Tente novamente.";
      return;
    }
    if (status) status.textContent = "Agora leia o QR Code individual do exemplar.";
    await QRScanner.start(null, async (result) => {
      const code = String(result?.primary || "").trim();
      if (!code) {
        if (status) status.textContent = "Não foi possível ler o QR Code. Tente novamente.";
        return;
      }

      const originalLabel = button?.innerHTML;
      if (button) {
        button.disabled = true;
        button.innerHTML = '<i class="ti ti-loader" aria-hidden="true"></i><span>Registrando...</span>';
      }
      if (status) status.textContent = "Validando o exemplar cadastrado...";
      try {
        await API.auth.selfServiceCreateLoan(currentUser.accessToken, { student_qr: studentQr, exemplar_qr: code });
        if (status) status.textContent = "Empréstimo registrado. Seu histórico foi atualizado.";
        Utils.toast("Empréstimo registrado com sucesso.", "success");
        await loadSelfServiceHistory();
      } catch (error) {
        if (status) status.textContent = error.message || "Não foi possível registrar o empréstimo.";
        await Utils.confirmDialog(
          error.message || "Não foi possível registrar o empréstimo.",
          {
            title: "Empréstimo não registrado",
            confirmText: "Entendi",
            cancelText: "Fechar",
          },
        );
      } finally {
        if (button && originalLabel !== undefined) button.innerHTML = originalLabel;
        updateSelfServiceBorrowButton();
      }
    }, {
      suppressToasts: true,
      onError: (error) => {
        if (status) status.textContent = `${error.message || "Não foi possível iniciar a câmera."} Verifique a permissão da câmera.`;
      },
    });
  } catch (error) {
    if (status) status.textContent = `${error.message || "Não foi possível iniciar a câmera."} Verifique a permissão da câmera.`;
  }
}

// ── Empréstimo ────────────────────────────────────────────────────────
function updateDueDate() {
  const days = currentUser?.role === "admin"
    ? parseInt(Utils.el("loan-days").value) || configuredLoanDays()
    : configuredLoanDays();
  const base = Utils.el("loan-date").value || Utils.today();
  Utils.el("loan-days").value = String(days);
  Utils.el("due-date-text").textContent = `Devolução prevista: ${Utils.fmtDate(Utils.addDays(base,days))} (em ${days} dias)`;
}

function normalizeQueryValue(value) {
  return String(value || "").trim().toLowerCase();
}

function parseExemplarCode(code) {
  const normalized = String(code || "").trim();
  const hasPrefix = normalized.toUpperCase().startsWith("EXEMPLAR-");
  const rest = hasPrefix ? normalized.slice("EXEMPLAR-".length) : normalized;
  const exIdx = rest.indexOf("-EX-");
  if (exIdx === -1) return null;
  const bookId = rest.slice(0, exIdx);
  const tail = rest.slice(exIdx + 4); // após "-EX-"
  const dashIdx = tail.indexOf("-");
  if (dashIdx === -1) return null;
  const exemplar = tail.slice(0, dashIdx);
  return { bookId, exemplar, exemplarId: hasPrefix ? `EXEMPLAR-${rest}` : rest };
}

function isKnownExemplarQr(book, parsed, scannedCode) {
  const metadata = Array.isArray(book?.exemplares_meta) ? book.exemplares_meta : [];
  if (metadata.length) {
    return metadata.some(item => String(item.code) === parsed.exemplar &&
      (String(item.qr_data || "") === scannedCode || String(item.id || "") === scannedCode || `EXEMPLAR-${item.id}` === scannedCode));
  }

  const total = Number(book?.exemplares || book?.copies || 1);
  const codeNumber = Number(parsed.exemplar);
  return Number.isInteger(codeNumber) && codeNumber >= 1 && codeNumber <= total;
}

function _findBookByIdOrIsbn(identifier) {
  const books = Store.books();
  // Busca exata por ID
  let found = books.find(b => b.id === identifier);
  if (found) return found;
  // Busca exata por ISBN
  found = books.find(b => (b.isbn || "").trim() === String(identifier).trim());
  if (found) return found;
  // Busca case-insensitive se for UUID
  if (identifier && identifier.length === 36 && identifier.includes("-")) {
    found = books.find(b => (b.id || "").toLowerCase() === identifier.toLowerCase());
    if (found) return found;
  }
  return null;
}

function setLoanStudent(student) {
  if (!student) {
    pendingLoan.student = null;
    pendingLoan.studentQr = null;
    const infoEl = Utils.el("student-result");
    if (infoEl) infoEl.innerHTML = `<span style="color:var(--red)"><i class="ti ti-alert-circle"></i> Aluno não encontrado.</span>`;
    return;
  }

  pendingLoan.student = student;
  const infoEl = Utils.el("student-result");
  if (!infoEl) return;

  const loans  = Store.loans().filter(l => l.aluno_id === student.id && !l.devolvido_em);
  const overdue= loans.filter(l => Utils.daysLeft(l.data_devolucao_prevista) < 0);
  const status = overdue.length ? `<span class="badge badge-red">Irregular — ${overdue.length} atrasado(s)</span>`
               : loans.length   ? `<span class="badge badge-amber">${loans.length} empréstimo(s) ativo(s)</span>`
               : `<span class="badge badge-green">Regular</span>`;
  infoEl.innerHTML = `<div><strong>${student.nome||student.name}</strong> — ${student.turma||student.class} ${status}</div>`;
}

function lookupBook() {
  const inputVal = Utils.el("isbn-input").value.trim();
  const q = normalizeQueryValue(inputVal);
  if (!q) return;
  
  // Verifica se é um QR de exemplar
  const parsedExemplar = parseExemplarCode(inputVal);
  let found = null;
  let scannedExemplar = null;
  let scannedExemplarId = null;
  
  if (parsedExemplar) {
    found = _findBookByIdOrIsbn(parsedExemplar.bookId);
    scannedExemplar = parsedExemplar.exemplar;
    scannedExemplarId = parsedExemplar.exemplarId;
  } else {
    const books = Store.books();
    found = books.find(b =>
      normalizeQueryValue(b.isbn) === q ||
      normalizeQueryValue(b.id).startsWith(q) ||
      normalizeQueryValue(b.titulo || b.title).includes(q)
    );
  }
  
  const infoEl = Utils.el("book-result");
  if (!found) {
    if (infoEl) infoEl.innerHTML = `<span style="color:var(--red)"><i class="ti ti-alert-circle"></i> Livro não encontrado.</span>`;
    pendingLoan.book = null;
    return;
  }
  
  const loans  = Store.loans();
  const active = loans.filter(l => l.livro_id === found.id && !l.devolvido_em);
  const copyCodes = Array.isArray(found.exemplares_meta) && found.exemplares_meta.length
    ? found.exemplares_meta.map(item => String(item.code))
    : Array.from({length:found.exemplares||found.copies||1}, (_, i) => String(i + 1).padStart(3, "0"));
  const total  = copyCodes.length;
  const avail  = total - active.length;
  const dispEx = copyCodes.filter(ex => !active.find(l => String(l.exemplar) === ex));
  const genBadge = found.genero_nome ? `<span class="badge" style="background:${found.genero_cor||"#6366f1"}22;color:${found.genero_cor||"#6366f1"}">${found.genero_nome}</span>` : "";

  if (parsedExemplar && !isKnownExemplarQr(found, parsedExemplar, inputVal)) {
    if (infoEl) infoEl.innerHTML = `<span style="color:var(--red)"><i class="ti ti-alert-circle"></i> QR do exemplar removido ou inválido.</span>`;
    pendingLoan.book = null;
    return;
  }
  
  // Se foi escaneado um exemplar específico
  if (scannedExemplar && dispEx.includes(scannedExemplar)) {
    infoEl.innerHTML = `<div class="book-found"><strong>${found.titulo||found.title}</strong> — ${found.autor||found.author} ${genBadge}
       <br><small>Exemplar #${scannedExemplar} identificado pelo QR</small></div>`;
    selectExemplar(found.id, scannedExemplar, null, scannedExemplarId);
    return;
  } else if (scannedExemplar && !dispEx.includes(scannedExemplar)) {
    infoEl.innerHTML = `<div style="color:var(--red)"><i class="ti ti-alert-circle"></i> O exemplar #${scannedExemplar} não está disponível ou já foi emprestado.</div>`;
    pendingLoan.book = null;
    return;
  }
  
  infoEl.innerHTML = avail > 0
    ? `<div class="book-found"><strong>${found.titulo||found.title}</strong> — ${found.autor||found.author} ${genBadge}
       <br><small>${avail} de ${total} disponíveis</small>
       <div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap;">
         ${dispEx.map(ex => `<button class="btn btn-sm ${pendingLoan.exemplar===ex?"btn-primary":""}" onclick="selectExemplar('${found.id}','${ex}',this)">#${ex}</button>`).join("")}
       </div></div>`
    : `<div style="color:var(--red)"><i class="ti ti-alert-circle"></i> Todos os exemplares estão emprestados.</div>`;
  if (avail > 0) {
    pendingLoan.book = found;
    if (!pendingLoan.exemplar && dispEx.length) selectExemplar(found.id, dispEx[0]);
  }
}

function selectExemplar(bookId, ex, btn, exemplarId) {
  pendingLoan.book     = Store.bookById(bookId);
  pendingLoan.exemplar = ex;
  pendingLoan.exemplarId = exemplarId || null;
  Utils.qsa(".book-found .btn-sm").forEach(b => b.classList.remove("btn-primary"));
  btn?.classList.add("btn-primary");
}

function lookupStudent() {
  pendingLoan.studentQr = null;
  const q = normalizeQueryValue(Utils.el("student-input").value);
  if (!q) return;
  const studs = Store.students();
  const found = studs.find(s => {
    const id    = normalizeQueryValue(s.id);
    const card  = normalizeQueryValue(s.card || s.carteirinha);
    const name  = normalizeQueryValue(s.nome || s.name);
    return id === q || card === q || id.startsWith(q) || name.includes(q);
  });
  if (!found) {
    setLoanStudent(null);
    return;
  }
  setLoanStudent(found);
}

async function scanLoanStudent() {
  await QRScanner.start('student-input', async (res) => {
    const code = (res?.primary || '').trim();
    if (!code) {
      Utils.toast('Não foi possível ler o código. Tente novamente.', 'error');
      return;
    }

    const input = Utils.el('student-input');
    if (input) input.value = code;

    const scanned = await resolveQRCodeAsync(code);
    if (scanned.type === 'student' && scanned.data?.id) {
      const student = scanned.data;
      if (!Store.studentById(student.id)) {
        Store.setStudents([...Store.students(), student]);
      }
      if (input) input.value = student.carteirinha||student.card||student.id;
      setLoanStudent(student);
      pendingLoan.studentQr = code;
      showStudentHistory(student.id);
      Utils.toast(`Aluno identificado: ${student.nome||student.name}`, 'success');
      return;
    }

    if (scanned.type === 'admin') {
      Utils.toast('Este QR é de administrador. Use a tela de login por QR.', 'error');
      return;
    }

    if (scanned.type === 'book') {
      Utils.toast('Este QR é de livro. Escaneie a carteirinha do aluno.', 'error');
      return;
    }

    setLoanStudent(null);
  });
}

async function confirmLoan() {
  if (!pendingLoan.book)    { Utils.toast("Selecione um livro.",  "error"); return; }
  if (!pendingLoan.exemplar){ Utils.toast("Selecione um exemplar.","error"); return; }
  if (!pendingLoan.student) { Utils.toast("Selecione um aluno.", "error"); return; }
  if (!pendingLoan.studentQr) { Utils.toast("Leia a carteirinha do aluno antes de registrar o empréstimo.", "error"); return; }
  const days = currentUser?.role === "admin"
    ? parseInt(Utils.el("loan-days").value) || configuredLoanDays()
    : configuredLoanDays();
  const date = Utils.el("loan-date").value || Utils.today();
  const obsEl = Utils.el("loan-obs");
  const obs = obsEl ? obsEl.value.trim() : "";
  try {
    const payload = {
      livro_id: pendingLoan.book.id,
      aluno_id: pendingLoan.student.id,
      student_qr: pendingLoan.studentQr,
      exemplar: pendingLoan.exemplar,
      dias: days, data_emprestimo: date,
      observacao: obs, criado_por: currentUser?.login||"sistema",
    };
    if (pendingLoan.exemplarId) payload.exemplar_id = pendingLoan.exemplarId;
    await API.loans.create(payload);
    Utils.toast(`Empréstimo registrado — ${pendingLoan.book.titulo||pendingLoan.book.title}`, "success");
    resetLoanForm();
    await syncData();
    Charts.refresh();
    renderLoanScanPanel();
  } catch(e) {
    if (e.status === 409) {
      pendingLoan.book = null;
      pendingLoan.exemplar = null;
      pendingLoan.exemplarId = null;
      try {
        const [books, loans] = await Promise.all([API.books.list(), API.loans.list()]);
        Store.setBooks(books);
        Store.setLoans(loans);
        lookupBook();
        Utils.toast("A disponibilidade mudou. Os dados foram atualizados; confira os exemplares disponíveis.", "info");
      } catch (refreshError) {
        console.error("Falha ao atualizar empréstimos após conflito de disponibilidade:", refreshError);
        const bookResult = Utils.el("book-result");
        if (bookResult) bookResult.textContent = "Disponibilidade desatualizada. Atualize os dados antes de tentar novamente.";
        Utils.toast("O exemplar não está disponível e não foi possível atualizar a lista.", "error");
      }
      return;
    }
    Utils.toast("Erro: "+e.message,"error");
  }
}

function resetLoanForm() {
  pendingLoan = { book:null, exemplar:null, student:null, exemplarId:null, studentQr:null };
  ["isbn-input","student-input","loan-obs"].forEach(id => { const el=Utils.el(id); if(el) el.value=""; });
  Utils.el("loan-date").value = Utils.today();
  updateLoanDaysControl();
  Utils.el("loan-days").value = String(configuredLoanDays());
  Utils.el("book-result").innerHTML    = "";
  Utils.el("student-result").innerHTML = "";
  updateDueDate();
}

// ── Devolução ─────────────────────────────────────────────────────────
function openDevolution(loanId) {
  const loan = Store.loanById(loanId);
  if (!loan) return;
  const book = Store.bookById(loan.livro_id);
  const stud = Store.studentById(loan.aluno_id);
  pendingDevolutionId = loanId;
  pendingDevolutionStudentQr = null;
  pendingDevolutionQr = null;
  Utils.el("dev-info").innerHTML = `
    <strong>${stud?.nome||stud?.name||"—"}</strong> — ${book?.titulo||book?.title||"—"}
    <br><small>Exemplar #${loan.exemplar} · Previsto: ${Utils.fmtDate(loan.data_devolucao_prevista)}</small>`;
  Utils.el("dev-obs").value = "";
  Utils.el("dev-qr-status").textContent = "Leia a carteirinha do aluno e o QR do exemplar.";
  Utils.el("dev-confirm-btn").disabled = true;
  Utils.openModal("modal-devolution");
}

function _matchesDevolutionQr(loan, code) {
  const exemplarId = String(loan.exemplar_id ?? "").trim();
  const withoutPrefix = (value) => {
    const normalized = String(value ?? "").trim();
    return normalized.toLocaleUpperCase().startsWith("EXEMPLAR-")
      ? normalized.slice("EXEMPLAR-".length)
      : normalized;
  };
  if (exemplarId && withoutPrefix(code).toLocaleLowerCase() === withoutPrefix(exemplarId).toLocaleLowerCase()) {
    return true;
  }

  const parsed = parseExemplarCode(code);
  if (!parsed) return false;

  const normalizeCode = (value) => {
    const normalized = String(value ?? "").trim();
    return /^\d+$/.test(normalized) ? String(Number(normalized)) : normalized.toLocaleLowerCase();
  };

  return parsed.bookId.trim().toLocaleLowerCase() === String(loan.livro_id ?? "").trim().toLocaleLowerCase()
    && normalizeCode(parsed.exemplar) === normalizeCode(loan.exemplar);
}

function _verifiedDevolutionQr(loan, result) {
  const data = result?.data || {};
  const normalizeCode = (value) => {
    const normalized = String(value ?? "").trim();
    return /^\d+$/.test(normalized) ? String(Number(normalized)) : normalized.toLocaleLowerCase();
  };
  const scannedBookId = String(data.id ?? "").trim().toLocaleLowerCase();
  const loanBookId = String(loan.book_id ?? loan.livro_id ?? "").trim().toLocaleLowerCase();
  const scannedExemplar = data.exemplar_code ?? data.exemplar;

  if (result?.type === "book" && scannedBookId === loanBookId
      && normalizeCode(scannedExemplar) === normalizeCode(loan.exemplar)) {
    const exemplarId = String(data.exemplar_id ?? "").trim();
    if (exemplarId.toLocaleUpperCase().startsWith("EXEMPLAR-")) return exemplarId;
    if (exemplarId.includes("-EX-")) return `EXEMPLAR-${exemplarId}`;
    return `EXEMPLAR-${data.id}-EX-${scannedExemplar}-${exemplarId || "verified"}`;
  }

  return _matchesDevolutionQr(loan, result?.primary) ? String(result.primary).trim() : "";
}

async function scanDevolutionQr() {
  const loan = Store.loanById(pendingDevolutionId);
  if (!loan || loan.devolvido_em) return;

  const status = Utils.el("dev-qr-status");
  status.textContent = "Aponte a câmera para o QR do exemplar emprestado.";
  await QRScanner.start(null, (result) => {
    const verifiedQr = _verifiedDevolutionQr({
      livro_id: loan.livro_id,
      exemplar: loan.exemplar,
      exemplar_id: loan.exemplar_id,
    }, result);
    if (!verifiedQr) {
      pendingDevolutionQr = null;
      status.textContent = "QR não corresponde a este exemplar. Tente novamente.";
      Utils.el("dev-confirm-btn").disabled = true;
      Utils.toast("Leia o QR do exemplar indicado na devolução.", "error");
      return;
    }

    pendingDevolutionQr = verifiedQr;
    status.textContent = pendingDevolutionStudentQr
      ? "Carteirinha e QR do exemplar confirmados."
      : "QR do exemplar confirmado. Agora leia a carteirinha do aluno.";
    Utils.el("dev-confirm-btn").disabled = !pendingDevolutionStudentQr;
  });
}

async function scanDevolutionStudentCard() {
  const loan = Store.loanById(pendingDevolutionId);
  if (!loan || loan.devolvido_em) return;
  const status = Utils.el("dev-qr-status");
  status.textContent = "Aponte a câmera para a carteirinha do aluno.";
  await QRScanner.start(null, async (result) => {
    const code = String(result?.primary || "").trim();
    const scanned = await resolveQRCodeAsync(code);
    if (scanned.type !== "student" || String(scanned.data?.id || "") !== String(loan.aluno_id)) {
      pendingDevolutionStudentQr = null;
      status.textContent = "A carteirinha não corresponde ao aluno deste empréstimo.";
      Utils.el("dev-confirm-btn").disabled = true;
      Utils.toast("Leia a carteirinha do aluno associado a este empréstimo.", "error");
      return;
    }

    pendingDevolutionStudentQr = code;
    status.textContent = pendingDevolutionQr
      ? "Carteirinha e QR do exemplar confirmados."
      : "Carteirinha confirmada. Agora leia o QR do exemplar.";
    Utils.el("dev-confirm-btn").disabled = !pendingDevolutionQr;
  });
}

async function confirmDevolution() {
  if (!pendingDevolutionId) return;
  if (!pendingDevolutionQr || !pendingDevolutionStudentQr) {
    Utils.toast("Leia a carteirinha do aluno e o QR do exemplar antes de confirmar.", "error");
    return;
  }
  const obs = Utils.el("dev-obs").value.trim();
  try {
    await API.loans.return(pendingDevolutionId, {
      observacao: obs,
      student_qr: pendingDevolutionStudentQr,
      exemplar_qr: pendingDevolutionQr,
    });
    Utils.toast("Devolução registrada!", "success");
    Utils.closeModal("modal-devolution");
    pendingDevolutionId = null;
    pendingDevolutionStudentQr = null;
    pendingDevolutionQr = null;
    await syncData(); Charts.refresh();
    _refreshOpenStudentHistory();
    renderLoanScanPanel();
  } catch(e) { Utils.toast("Erro: "+e.message,"error"); }
}

// ── Renovação ─────────────────────────────────────────────────────────
let pendingRenewalId = null;
let pendingRenewalQr = null;

function openRenewal(loanId) {
  if (!isOperationAllowedForCurrentUser("allow_renew")) {
    Utils.toast("O administrador desativou renovações para este perfil.", "error");
    return;
  }
  const loan = Store.loanById(loanId);
  if (!loan) return;
  const book = Store.bookById(loan.livro_id);
  const stud = Store.studentById(loan.aluno_id);
  pendingRenewalId = loanId;
  pendingRenewalQr = null;
  pendingRenewalStudentQr = null;
  Utils.el("renew-info").innerHTML = `
    <strong>${stud?.nome||stud?.name||"—"}</strong> — ${book?.titulo||book?.title||"—"}
    <br><small>Exemplar #${loan.exemplar} · Prazo atual: ${Utils.fmtDate(loan.data_devolucao_prevista)}</small>`;
  Utils.el("renew-days").textContent = `${selfServiceSettings.renewal_days} dias`;
  Utils.el("renew-qr-status").textContent = "Leia a carteirinha do aluno e o QR do exemplar.";
  Utils.el("renew-confirm-btn").disabled = true;
  _updateRenewalPreview();
  Utils.openModal("modal-renewal");
}

async function scanRenewalQr() {
  const loan = Store.loanById(pendingRenewalId);
  if (!loan || loan.devolvido_em) return;

  const status = Utils.el("renew-qr-status");
  status.textContent = "Aponte a câmera para o QR Code do exemplar emprestado.";
  // Para integrar html5-qrcode no futuro, inicialize-o no contêiner renew-qr-viewport.
  await QRScanner.start(null, (result) => {
    const code = String(result?.primary || "").trim();
    if (!_matchesDevolutionQr(loan, code)) {
      pendingRenewalQr = null;
      status.textContent = "QR não corresponde a este exemplar. Tente novamente.";
      Utils.el("renew-confirm-btn").disabled = true;
      Utils.toast("Leia o QR Code do exemplar indicado na renovação.", "error");
      return;
    }

    pendingRenewalQr = code;
    status.textContent = pendingRenewalStudentQr
      ? "Carteirinha e QR do exemplar confirmados. A renovação pode ser concluída."
      : "QR do exemplar confirmado. Agora leia a carteirinha do aluno.";
    Utils.el("renew-confirm-btn").disabled = !pendingRenewalStudentQr;
    Utils.toast("Livro confirmado pelo QR Code.", "success");
  });
}

async function scanRenewalStudentCard() {
  const loan = Store.loanById(pendingRenewalId);
  if (!loan || loan.devolvido_em) return;
  const status = Utils.el("renew-qr-status");
  status.textContent = "Aponte a câmera para a carteirinha do aluno.";
  await QRScanner.start(null, async (result) => {
    const code = String(result?.primary || "").trim();
    const scanned = await resolveQRCodeAsync(code);
    if (scanned.type !== "student" || String(scanned.data?.id || "") !== String(loan.aluno_id)) {
      pendingRenewalStudentQr = null;
      status.textContent = "A carteirinha não corresponde ao aluno deste empréstimo.";
      Utils.el("renew-confirm-btn").disabled = true;
      Utils.toast("Leia a carteirinha do aluno associado a este empréstimo.", "error");
      return;
    }

    pendingRenewalStudentQr = code;
    status.textContent = pendingRenewalQr
      ? "Carteirinha e QR do exemplar confirmados. A renovação pode ser concluída."
      : "Carteirinha confirmada. Agora leia o QR do exemplar.";
    Utils.el("renew-confirm-btn").disabled = !pendingRenewalQr;
  });
}

function _updateRenewalPreview() {
  const loan = Store.loanById(pendingRenewalId);
  if (!loan) return;
  const days = selfServiceSettings.renewal_days;
  const base = loan.data_devolucao_prevista || Utils.today();
  Utils.el("renew-new-date-text").textContent = `Nova devolução prevista: ${Utils.fmtDate(Utils.addDays(base,days))} (+${days} dias)`;
}

async function confirmRenewal() {
  if (!isOperationAllowedForCurrentUser("allow_renew")) {
    Utils.toast("O administrador desativou renovações para este perfil.", "error");
    return;
  }
  if (!pendingRenewalId) return;
  if (!pendingRenewalQr || !pendingRenewalStudentQr) {
    Utils.toast("Leia a carteirinha do aluno e o QR do exemplar antes de renovar.", "error");
    return;
  }
  const days = selfServiceSettings.renewal_days;
  try {
    await API.loans.renew(pendingRenewalId, {
      dias: days,
      student_qr: pendingRenewalStudentQr,
      exemplar_qr: pendingRenewalQr,
    });
    Utils.toast(`Empréstimo renovado por +${days} dias!`, "success");
    Utils.closeModal("modal-renewal");
    pendingRenewalId = null;
    pendingRenewalQr = null;
    pendingRenewalStudentQr = null;
    await syncData(); Charts.refresh();
    _refreshOpenStudentHistory();
    renderLoanScanPanel();
  } catch(e) { Utils.toast("Erro: "+e.message,"error"); }
}

// Se o modal de histórico do aluno estiver aberto, redesenha com dados atualizados
function _refreshOpenStudentHistory() {
  if (Utils.el("modal-student-history")?.classList.contains("open") && _historyStudentId) {
    showStudentHistory(_historyStudentId);
  }
}

function resolveQRCode(code) {
  if (!code || typeof code !== "string") return { type: "unknown", data: null };
  const normalized = code.trim();
  if (normalized.startsWith("ADMIN-")) {
    return { type: "admin", data: { login: normalized.substring(6) || "admin" } };
  }
  const parsedExemplar = parseExemplarCode(normalized);
  if (parsedExemplar) {
    const book = _findBookByIdOrIsbn(parsedExemplar.bookId);
    if (book && isKnownExemplarQr(book, parsedExemplar, normalized)) {
      return { type: "book", data: { ...book, exemplar: parsedExemplar.exemplar, exemplarId: parsedExemplar.exemplarId, uniqueQrCode: normalized } };
    }
    return { type: "unknown", data: null };
  }
  const student = Store.students().find(s => s.id === normalized || (s.card||s.carteirinha||"") === normalized);
  if (student) return { type: "student", data: student };
  const book = _findBookByIdOrIsbn(normalized);
  if (book) return { type: "book", data: book };
  return { type: "unknown", data: null };
}

async function resolveQRCodeAsync(code) {
  const normalized = (code || "").trim();
  if (!normalized) return { type: "unknown", data: null };
  const local = resolveQRCode(normalized);
  if (local.type !== "unknown") return local;

  if (normalized.startsWith("ADMIN-")) {
    return { type: "admin", data: { login: normalized.substring(6) || "admin" } };
  }

  const parsedExemplar = parseExemplarCode(normalized);
  if (parsedExemplar) {
    const book = _findBookByIdOrIsbn(parsedExemplar.bookId);
    if (book && isKnownExemplarQr(book, parsedExemplar, normalized)) {
      return { type: "book", data: { ...book, exemplar: parsedExemplar.exemplar, exemplarId: parsedExemplar.exemplarId, uniqueQrCode: normalized } };
    }
    return { type: "unknown", data: null };
  }

  try {
    const student = await API.students.get(normalized);
    if (student?.id) {
      return { type: "student", data: student };
    }
  } catch (_err) {
    // Não encontrou aluno no backend.
  }

  try {
    const book = await API.books.get(normalized);
    if (book?.id) {
      return { type: "book", data: book };
    }
  } catch (_err) {
    // Não encontrou livro no backend.
  }

  return { type: "unknown", data: null };
}

async function openLoanScanner() {
  QRScanner.start(null, async (res) => {
    const code = (res?.primary || "").trim();
    if (!code) {
      Utils.toast("Não foi possível ler o código. Tente novamente.", "error");
      return;
    }

    const scanned = await resolveQRCodeAsync(code);
    if (scanned.type === "student" && scanned.data?.id) {
      if (pendingReturnLoanId) {
        const loan = Store.loanById(pendingReturnLoanId);
        if (loan && !loan.devolvido_em && String(loan.aluno_id) === String(scanned.data.id)) {
          if (!pendingReturnExemplarQr || !_matchesDevolutionQr(loan, pendingReturnExemplarQr)) {
            Utils.toast("O QR selecionado não corresponde ao exemplar deste empréstimo.", "error");
            return;
          }
          const loanId = pendingReturnLoanId;
          const exemplarQr = pendingReturnExemplarQr;
          pendingReturnLoanId = null;
          pendingReturnExemplarQr = null;
          openDevolution(loanId);
          pendingDevolutionStudentQr = code;
          pendingDevolutionQr = exemplarQr;
          Utils.el("dev-qr-status").textContent = "Carteirinha e exemplar confirmados. Confira os dados antes de concluir.";
          Utils.el("dev-confirm-btn").disabled = false;
          Utils.toast("Carteirinha confirmada. Confira o livro e o exemplar e confirme a devolução.", "info");
          return;
        }
        if (loan && !loan.devolvido_em) {
          const borrower = Store.studentById(loan.aluno_id);
          Utils.toast(`Este exemplar pertence a ${borrower?.nome||borrower?.name||"outro aluno"}.`, "error");
          return;
        }
      }
      scannedLoanStudentId = scanned.data.id;
      if (!Store.studentById(scanned.data.id)) await syncData();
      renderLoanScanPanel();
      Utils.qs('#emp-tabs .tab-btn[data-tab="novo"]')?.click();
      return;
    }
    if (scanned.type === "book" && scanned.data?.id) {
      const targetExemplar = scanned.data.exemplar || null;
      if (pendingReturnLoanId) {
        const pendingLoanRecord = Store.loanById(pendingReturnLoanId);
        if (pendingLoanRecord && !_matchesDevolutionQr(pendingLoanRecord, code)) {
          Utils.toast("Já existe um exemplar selecionado. Leia a carteirinha correspondente ou limpe a seleção.", "error");
          return;
        }
      }

      if (!targetExemplar) {
        const hasActiveLoans = Store.loans().some((loan) => loan.livro_id === scanned.data.id && !loan.devolvido_em);
        if (hasActiveLoans) {
          Utils.toast("Este QR identifica o livro, mas não a cópia. Leia o QR individual do exemplar para devolver.", "error");
          return;
        }
        const total = scanned.data.exemplares||scanned.data.copies||1;
        const active = Store.loans().filter(l=>l.livro_id===scanned.data.id && !l.devolvido_em).length;
        Utils.toast(`📖 ${scanned.data.titulo||scanned.data.title} — ${total-active} de ${total} disponíveis`, "info");
        return;
      }

      const activeLoan = Store.loans().find((loan) => {
        if (loan.devolvido_em) return false;
        return _matchesDevolutionQr(loan, code);
      });
      if (activeLoan) {
        const borrower = Store.studentById(activeLoan.aluno_id);
        pendingReturnLoanId = activeLoan.id;
        pendingReturnExemplarQr = code;
        scannedLoanStudentId = activeLoan.aluno_id;
        renderLoanScanPanel();
        Utils.toast(`📖 Exemplar emprestado para ${borrower?.nome||borrower?.name||"o aluno responsável"}. Leia a carteirinha do aluno para devolver.`, "info");
        return;
      }
      pendingReturnLoanId = null;
      pendingReturnExemplarQr = null;
      Utils.toast("Este exemplar não corresponde a um empréstimo ativo. Confira o QR lido.", "error");
      return;
    }
    if (scanned.type === "admin") {
      Utils.toast("Cartão administrativo lido. Use-o na tela de login.", "info");
      return;
    }
    Utils.toast("Código não reconhecido — tente outro QR ou digite manualmente.", "error");
  });
}

function selectLoanStudent(studentId) {
  const student = Store.studentById(studentId);
  if (!student) return;
  pendingLoan.studentQr = null;
  scannedLoanStudentId = studentId;
  const studentInput = Utils.el("student-input");
  if (studentInput) studentInput.value = student.card||student.carteirinha||student.id||"";
  lookupStudent();
}

function clearLoanScanStudent() {
  scannedLoanStudentId = null;
  pendingReturnLoanId = null;
  pendingReturnExemplarQr = null;
  renderLoanScanPanel();
}

function renderLoanScanPanel() {
  const panel = Utils.el("loan-scan-panel");
  if (!panel) return;
  if (!scannedLoanStudentId) {
    panel.innerHTML = `<div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;">
      <i class="ti ti-info-circle" style="font-size:1.3rem;color:var(--muted);"></i>
      <span>Use o botão "Escanear aluno" para ler a carteirinha de um aluno e exibir suas informações e histórico.</span>
    </div>`;
    return;
  }

  const student = Store.studentById(scannedLoanStudentId);
  if (!student) {
    panel.innerHTML = `<div style="color:var(--red)">Aluno não encontrado. Atualize os dados e tente novamente.</div>`;
    return;
  }

  const lockLoan = pendingReturnLoanId ? Store.loanById(pendingReturnLoanId) : null;
  const lockStudent = lockLoan ? Store.studentById(lockLoan.aluno_id) : null;
  const loans = Store.loans().filter(l => l.aluno_id === student.id).sort((a,b)=>b.data_emprestimo.localeCompare(a.data_emprestimo));
  const active = loans.filter(l => !l.devolvido_em);
  const overdue = active.filter(l => Utils.daysLeft(l.data_devolucao_prevista) < 0);
  const room = Store.rooms().find(r => r.id === student.sala_id);
  const status = overdue.length ? `Irregular — ${overdue.length} atraso(s)` : active.length ? `${active.length} empréstimo(s) ativo(s)` : `Regular`;
  const badgeClass = overdue.length ? "badge-red" : active.length ? "badge-amber" : "badge-green";

  const lockBlock = lockLoan && !lockLoan.devolvido_em
    ? `<div style="margin-bottom:0.9rem;padding:0.8rem;border:1px solid var(--amber);background:rgba(245,158,11,0.12);border-radius:10px;">
        <div style="font-weight:700;color:var(--amber);margin-bottom:0.25rem;"><i class="ti ti-lock"></i> Exemplar travado para devolução</div>
        <div><strong>${lockStudent?.nome||lockStudent?.name||"—"}</strong> está com este exemplar.</div>
        <div style="font-size:0.9rem;color:var(--muted);margin-top:0.2rem;">Leia a carteirinha do aluno para registrar a devolução.</div>
      </div>`
    : "";

  panel.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:0.75rem;flex-wrap:wrap;">
      <div style="min-width:240px;flex:1;">
        ${lockBlock}
        <div style="padding:0.75rem;border:1px solid var(--border);border-radius:10px;">
          <div style="font-weight:600;font-size:1rem;margin-bottom:0.25rem;">${student.nome||student.name||"—"}</div>
          <div style="font-size:0.9rem;color:var(--muted);">${student.carteirinha||student.card||student.id.slice(0,8)} · ${student.turma||student.class||"Sem turma"}${room?` · ${room.nome}`:""}</div>
          <div style="margin-top:0.75rem;"><span class="badge ${badgeClass}">${status}</span></div>
        </div>
      </div>
      <div style="display:flex;gap:0.5rem;flex-wrap:wrap;align-items:center;">
        <button class="btn btn-primary" onclick="selectLoanStudent('${student.id}')"><i class="ti ti-plus"></i> Usar aluno</button>
        <button class="btn btn-secondary" onclick="clearLoanScanStudent()"><i class="ti ti-x"></i> Limpar</button>
      </div>
    </div>
    <div style="margin-top:1rem;">
      <div style="font-size:0.95rem;font-weight:600;margin-bottom:0.5rem;">Empréstimos ativos</div>
      ${active.length ? active.map(l => {
        const book = Store.bookById(l.livro_id);
        const dl = Utils.daysLeft(l.data_devolucao_prevista);
        return `<div style="display:flex;justify-content:space-between;align-items:center;padding:0.65rem 0;border-bottom:1px solid var(--border);">
          <div style="min-width:0;">
            <strong style="display:block;margin-bottom:0.2rem;">${book?.titulo||book?.title||"—"} #${l.exemplar}</strong>
            <small style="color:var(--muted);">${Utils.fmtDate(l.data_devolucao_prevista)} · ${Utils.statusBadge(Store.loanStatus(l), dl)}</small>
          </div>
          <div style="display:flex;gap:0.35rem;flex-wrap:wrap;">
            <button class="btn btn-sm" onclick="openRenewal('${l.id}')"><i class="ti ti-rotate-clockwise"></i>Renovar</button>
            <button class="btn btn-sm btn-success" onclick="openDevolution('${l.id}')"><i class="ti ti-check"></i>Devolver</button>
          </div>
        </div>`;
      }).join("") : `<div class="empty-state" style="padding:1rem;">Nenhum empréstimo ativo para este aluno.</div>`}
    </div>
    <div style="margin-top:1rem;font-size:0.92rem;color:var(--muted);">Histórico total: ${loans.length} empréstimo(s). Último registro: ${loans.length ? Utils.fmtDate(loans[0].data_emprestimo) : "—"}.</div>
  `;
}


// ── Config ────────────────────────────────────────────────────────────
async function testConnection() {
  const btn = Utils.el("test-conn-btn");
  if (btn) btn.disabled = true;
  try {
    const r = await API.ready();
    Utils.toast(r.database === "conectado" ? "Supabase conectado!" : "Banco indisponível.", r.database==="conectado"?"success":"error");
  } catch { Utils.toast("Banco de dados indisponível.","error"); }
  finally { if (btn) btn.disabled = false; }
}

// Gera e abre para impressão a carteirinha do usuário admin logado
async function printAdminCard() {
  if (!currentUser?.login) return;
  const password = await Utils.promptPassword({
    title: "Gerar carteirinha administrativa",
    message: "Digite sua senha atual para confirmar a geração.",
    confirmText: "Gerar carteirinha",
  });
  if (password === null) return;
  if (!password) {
    Utils.toast("Informe sua senha para gerar a carteirinha.", "error");
    return;
  }
  Utils.toast("Gerando carteirinha...","info");
  const w = window.open("","_blank","width=700,height=350");
  if (!w) {
    Utils.toast("Pop-up bloqueado. Permita janelas e tente novamente.", "error");
    return;
  }

  const loading = `<!DOCTYPE html><html><head><title>Gerando carteirinha...</title><style>body{margin:0;padding:24px;font-family:Arial,sans-serif;background:#f8fafc;color:#0f172a;display:flex;align-items:center;justify-content:center;min-height:100vh;} .loading{padding:20px 28px;border-radius:12px;background:#fff;box-shadow:0 10px 24px rgba(15,23,42,.12);font-weight:600;}</style></head><body><div class="loading">Gerando carteirinha... Aguarde.</div></body></html>`;
  w.document.write(loading);
  w.document.close();

  try {
    const res = await API.qr.cardAdmin(currentUser.login, password);
    requestAnimationFrame(() => _showPrintCard([{ image: res.image, filename: res.filename }], w));
  } catch(e) {
    Utils.toast("Erro ao gerar carteirinha: "+e.message,"error");
    if (!w.closed) {
      w.document.write(`<!DOCTYPE html><html><head><title>Erro</title></head><body style="font-family:Arial,sans-serif;padding:24px;color:#0f172a;">Erro ao gerar carteirinha.</body></html>`);
      w.document.close();
    }
  }
}

// ── Câmera global (topbar) — ler QR de carteirinha de aluno ────────────
async function openGlobalScanner() {
  await QRScanner.start(null, async (res) => {
    const scanned = await resolveQRCodeAsync(res.primary);
    const currentPage = Utils.qs(".page.active")?.id;

    if (scanned.type === "student" && scanned.data?.id) {
      if (!Store.studentById(scanned.data.id)) await syncData();
      const student = Store.studentById(scanned.data.id) || scanned.data;

      if (currentPage !== "dashboard") navigateTo("dashboard");
      showStudentHistory(student.id);
      Utils.toast(`Histórico aberto para ${student.nome||student.name}.`, "success");
      return;
    }

    if (scanned.type === "book" && scanned.data?.id) {
      const targetExemplar = scanned.data.exemplar || null;
      const activeLoan = Store.loans().find((loan) => loan.livro_id === scanned.data.id && !loan.devolvido_em && (!targetExemplar || loan.exemplar === targetExemplar));
      if (activeLoan) {
        const student = Store.studentById(activeLoan.aluno_id);
        Utils.toast(`Este exemplar já está emprestado. Use o histórico do aluno para devolver ou renovar.`, "info");
        if (student) showStudentHistory(student.id);
        return;
      }
      Utils.toast(`Livro lido: ${scanned.data.titulo||scanned.data.title} — ${Math.max((scanned.data.exemplares||scanned.data.copies||1) - Store.loans().filter((loan) => loan.livro_id === scanned.data.id && !loan.devolvido_em).length, 0)} disponível(is).`, "info");
      return;
    }

    if (scanned.type === "admin") {
      Utils.toast("Este é um cartão administrativo. Faça login com ele na tela inicial.","info");
      return;
    }

    Utils.toast("Código não reconhecido — não corresponde a um aluno ou livro cadastrado.","error");
  });
}

function decodeQrPayload(code) {
  return resolveQRCode(code);
}

function setupRealtimeSync() {
  if (_realtimeEventSource || typeof EventSource === "undefined") return;
  if (window.location.hostname.endsWith(".app.github.dev")) return;

  const refreshFromRealtimeEvent = debounce(async (event) => {
    let payload = {};
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }

    if (currentUser?.role === "self_service") {
      if (payload.resource === "loans") await loadSelfServiceHistory();
      if (payload.resource === "settings") await loadSelfServiceSettings();
      return;
    }

    if (!currentUser) return;
    if (payload.resource === "settings") {
      await loadSelfServiceSettings();
      return;
    }
    if (payload.resource === "reports") {
      if (Utils.qs(".page.active")?.id === "page-relatorios") Charts.refresh();
      return;
    }
    const refreshers = {
      books: () => API.books.list().then(Store.setBooks),
      students: () => API.students.list().then(Store.setStudents),
      loans: () => API.loans.list().then(Store.setLoans),
      rooms: () => API.rooms.list().then(Store.setRooms),
      genres: () => API.genres.list().then(Store.setGenres),
    };
    const refresh = refreshers[payload.resource];
    if (!refresh) return;
    await refresh();
    _renderActivePage({ preserveLoanForm: true });
  }, 180);

  _realtimeEventSource = new EventSource("/api/events");
  _realtimeEventSource.onmessage = refreshFromRealtimeEvent;
  _realtimeEventSource.onerror = () => {
    if (isBrowserOffline()) {
      handleBrowserOffline();
    } else {
      setCloudConnectionStatus("Canal em tempo real indisponível; atualização periódica continua ativa.", "ti-alert-triangle");
    }
  };
  _realtimeEventSource.onopen = () => {
    const status = Utils.el("cloud-status");
    if (status && currentUser) {
      status.innerHTML = `<span style="color:var(--green)"><i class="ti ti-cloud-check"></i> Conectado — sincronização ativa</span>`;
    }
  };
}

function setupCrossInstanceSync() {
  if (_crossInstanceSyncTimer !== null) return;

  _crossInstanceSyncTimer = setInterval(() => {
    if (!currentUser || currentUser.role === "self_service" || document.hidden || _crossInstanceSyncInFlight) return;

    _crossInstanceSyncInFlight = true;
    syncAll({ force: true })
      .catch(error => console.warn("cross-instance sync:", error.message))
      .finally(() => { _crossInstanceSyncInFlight = false; });
  }, CROSS_INSTANCE_SYNC_INTERVAL_MS);
}

// ── Init ──────────────────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", async () => {
  Utils.el("database-wait-screen").style.display = "none";
  setupNetworkStatus();
  loadSelfServiceSettings();
  setupRealtimeSync();
  setupSelfServiceSettingsSync();
  setupCrossInstanceSync();
  loadSupabaseConfig?.().then((config) => {
    if (!config) {
      const status = Utils.el("cloud-status");
      if (status) {
        status.innerHTML = `<span style="color:var(--amber)"><i class="ti ti-cloud-off"></i> Aguardando conexão com o Supabase</span>`;
      }
    }
  });

  const savedSession = getSessionCookie();
  if (savedSession?.login && savedSession?.role) {
    if (isSessionExpired(savedSession)) {
      clearSessionCookie();
    } else {
      currentUser = {
        role: savedSession.role,
        login: savedSession.login,
        name: savedSession.name || savedSession.login,
        student: savedSession.student || null,
      };
      Utils.el("login-screen").style.display = "none";
      Utils.el("app").style.display = "flex";

      const ini = currentUser.name.split(" ").map(w => w[0]).slice(0, 2).join("").toUpperCase();
      Utils.el("sb-avatar-initials").textContent = ini;
      Utils.el("sb-user-name").textContent = currentUser.name;
      const roleBadge = Utils.el("sb-role-badge");
      roleBadge.innerHTML = currentUser.role === "librarian"
        ? `<span class="role-badge role-librarian"><i class="ti ti-id-badge2"></i>Bibliotecário</span>`
        : `<span class="role-badge role-admin"><i class="ti ti-shield-check"></i>Administrador</span>`;

      _applyRolePermissions();
      scheduleSessionTimeout();
      navigateTo(getInitialPage(currentUser));
      syncAll();
    }
  }

  document.addEventListener("click", () => resetSessionActivity());
  document.addEventListener("keydown", () => resetSessionActivity());
  document.addEventListener("mousemove", () => resetSessionActivity());
  document.addEventListener("touchstart", () => resetSessionActivity());
  document.addEventListener("scroll", () => resetSessionActivity(), { passive: true });

  // Login ao pressionar Enter
  Utils.el("login-pass")?.addEventListener("keydown", e => { if (e.key==="Enter") doLogin(); });
  Utils.el("login-user")?.addEventListener("keydown", e => { if (e.key==="Enter") doLogin(); });
  Utils.el("login-password-toggle")?.addEventListener("click", () => {
    const passwordInput = Utils.el("login-pass");
    const toggleButton = Utils.el("login-password-toggle");
    const showing = passwordInput.type === "text";
    passwordInput.type = showing ? "password" : "text";
    toggleButton.setAttribute("aria-label", showing ? "Mostrar senha" : "Ocultar senha");
    toggleButton.title = showing ? "Mostrar senha" : "Ocultar senha";
    toggleButton.innerHTML = `<i class="ti ${showing ? "ti-eye" : "ti-eye-off"}"></i>`;
  });

  // Botão login — apenas um handler
  Utils.el("login-btn")?.addEventListener("click", doLogin);
  Utils.el("self-service-open-btn")?.addEventListener("click", openSelfServiceLoginScreen);
  Utils.el("self-service-scan-btn")?.addEventListener("click", startSelfServiceLogin);
  Utils.el("self-service-exit-btn")?.addEventListener("click", returnFromSelfServiceLoginScreen);
  Utils.el("self-service-settings-save")?.addEventListener("click", saveSelfServiceSettings);
  Utils.el("self-service-borrow-scan-btn")?.addEventListener("click", startSelfServiceBookScan);

  // Ações principais sem depender de onclick inline (compatível com CSP mais restritiva)
  Utils.el("login-card-form")?.querySelector(".btn-qr-login")?.addEventListener("click", startQRLogin);
  Utils.el("app")?.querySelector(".logout-btn")?.addEventListener("click", doLogout);
  Utils.el("app")?.querySelector(".topbar-cam-btn")?.addEventListener("click", openGlobalScanner);
  Utils.el("mobile-nav-toggle")?.addEventListener("click", () => toggleMobileSidebar());
  Utils.el("sidebar-backdrop")?.addEventListener("click", () => toggleMobileSidebar(false));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") toggleMobileSidebar(false);
  });

  setupNavigationBindings();
  improveFormAccessibility();
  applyTheme(getPreferredTheme());

  // Data inicial
  const ld = Utils.el("loan-date");
  if (ld) { ld.value = Utils.today(); updateDueDate(); }
});