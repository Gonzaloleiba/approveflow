'use strict';

/* ════════════════════════════════════════════════════
   APPROVEFLOW — script.js
   Arquitectura: SPA Vanilla JS sin frameworks
   Patrón: State → Render (unidireccional)
   ════════════════════════════════════════════════════ */

/* ────────────────────────────────────────────────────
   1. CONFIGURACIÓN Y CONSTANTES
   Definimos todo lo que no cambia en runtime.
   ──────────────────────────────────────────────────── */

/** Usuarios del sistema con sus roles y credenciales */
const USERS = [
  {
    id: 'u1',
    username: 'empleado',
    password: 'emp123',
    name: 'María García',
    role: 'empleado',
    initials: 'MG',
  },
  {
    id: 'u2',
    username: 'supervisor',
    password: 'sup456',
    name: 'Carlos López',
    role: 'supervisor',
    initials: 'CL',
  },
  {
    id: 'u3',
    username: 'gerente',
    password: 'ger789',
    name: 'Roberto Martínez',
    role: 'gerente',
    initials: 'RM',
  },
];

/** Monto máximo (ARS) que puede aprobar un Supervisor sin escalarlo a Gerencia */
const SUPERVISOR_LIMIT = 500_000;

/** Claves de localStorage para persistencia entre sesiones */
const LS_FACTURAS = 'approveflow_facturas';
const LS_AUDIT    = 'approveflow_audit';

/**
 * API de tipo de cambio: open.er-api.com
 * ✅ 100% gratuita · Sin API key · Soporta CORS desde el browser
 * Devuelve tasas en base USD → rates.ARS = cuántos pesos vale 1 dólar
 */
const EXCHANGE_API_URL = 'https://open.er-api.com/v6/latest/USD';

/** Tasa de fallback si la API no responde */
const FALLBACK_RATE_ARS_PER_USD = 1000;


/* ────────────────────────────────────────────────────
   2. ESTADO GLOBAL (State Management)
   Un único objeto centralizado — similar al store en Redux.
   Toda modificación pasa por las funciones de dominio,
   nunca se muta state directamente desde los renders.
   ──────────────────────────────────────────────────── */
let state = {
  currentUser:   null,    // Usuario logueado (objeto USERS)
  currentView:   'dashboard',
  exchangeRate:  null,    // ARS por 1 USD, desde la API
  facturas:      [],      // Array de objetos Factura
  auditLog:      [],      // Array de objetos AuditEntry
  filterStatus:  'all',   // Filtro activo en la vista Facturas
};


/* ════════════════════════════════════════════════════
   3. MÓDULO: AUTH — JWT SIMULADO
   Propósito educativo: demuestra la estructura real de
   un JWT (Header.Payload.Signature en Base64) sin
   criptografía real (que requeriría backend).
   ════════════════════════════════════════════════════ */

/**
 * createToken(user)
 * Genera un JWT simulado usando btoa() (Base64 nativo del browser).
 *
 * Un JWT real tiene 3 partes separadas por ".":
 *   1. Header  — algoritmo y tipo
 *   2. Payload — datos del usuario + expiración
 *   3. Signature — HMAC del header+payload con clave secreta
 *
 * Aquí la firma es simbólica. En producción, el backend
 * firmaría con HS256 o RS256 y el cliente solo verificaría.
 */
function createToken(user) {
  const header = btoa(
    JSON.stringify({ alg: 'HS256', typ: 'JWT' })
  );
  const payload = btoa(
    JSON.stringify({
      sub:  user.id,
      name: user.name,
      role: user.role,
      iat:  Date.now(),
      exp:  Date.now() + 8 * 60 * 60 * 1000, // expira en 8 horas
    })
  );
  // Firma simbólica: en producción usarías crypto.subtle.sign()
  const signature = btoa(`${header}.${payload}.APPROVEFLOW_SECRET`);
  return `${header}.${payload}.${signature}`;
}

/**
 * decodeToken(token)
 * Extrae y parsea el Payload (parte central) del JWT.
 * En un JWT real, también verificarías la firma aquí.
 */
function decodeToken(token) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    return JSON.parse(atob(parts[1]));
  } catch {
    return null;
  }
}

/**
 * verifySession()
 * Verifica si hay un token válido en sessionStorage.
 * sessionStorage persiste mientras la pestaña esté abierta,
 * pero se borra al cerrar el navegador — ideal para auth.
 * Diferencia clave con localStorage: más seguro para tokens.
 */
function verifySession() {
  const token = sessionStorage.getItem('approveflow_token');
  if (!token) return null;

  const payload = decodeToken(token);
  if (!payload) return null;

  // Verificar expiración — el token tiene una vida de 8h
  if (payload.exp < Date.now()) {
    sessionStorage.removeItem('approveflow_token');
    return null;
  }

  return USERS.find(u => u.id === payload.sub) || null;
}

/**
 * login(username, password)
 * Autentica al usuario, genera el JWT y lo guarda en sessionStorage.
 * Retorna { success: boolean, error?: string }
 */
function login(username, password) {
  const user = USERS.find(u => u.username === username && u.password === password);
  if (!user) {
    return { success: false, error: 'Usuario o contraseña incorrectos.' };
  }

  const token = createToken(user);
  sessionStorage.setItem('approveflow_token', token);
  state.currentUser = user;

  addAuditEntry('LOGIN', user, 'Sistema', `Inicio de sesión como ${user.role}`);
  return { success: true };
}

/**
 * logout()
 * Cierra sesión: registra en auditoría, persiste, limpia estado y sessionStorage.
 */
function logout() {
  if (state.currentUser) {
    addAuditEntry('LOGOUT', state.currentUser, 'Sistema', 'Cierre de sesión manual');
    save();
  }
  sessionStorage.removeItem('approveflow_token');
  state.currentUser = null;
  state.currentView = 'dashboard';
  renderApp();
}


/* ════════════════════════════════════════════════════
   4. MÓDULO: API — TIPO DE CAMBIO
   ════════════════════════════════════════════════════ */

/**
 * fetchExchangeRate()
 * Consulta la API de tipo de cambio de forma asíncrona.
 * Patrón: async/await con manejo de error y fallback.
 *
 * Por qué async/await en lugar de .then():
 * El código resulta más legible y el manejo de errores
 * con try/catch es más explícito.
 */
async function fetchExchangeRate() {
  setExchangeDisplay('Actualizando...', false);
  try {
    const response = await fetch(EXCHANGE_API_URL);
    if (!response.ok) throw new Error(`HTTP error: ${response.status}`);

    const data = await response.json();

    // data.rates.ARS = cuántos pesos argentinos vale 1 dólar americano
    if (!data.rates || !data.rates.ARS) throw new Error('ARS not in response');

    state.exchangeRate = data.rates.ARS;
    setExchangeDisplay(`1 USD = $${formatNum(state.exchangeRate, 0)} ARS`, true);
    console.log('[ApproveFlow] Exchange rate loaded:', state.exchangeRate);

  } catch (err) {
    console.warn('[ApproveFlow] Exchange API failed, using fallback:', err.message);
    state.exchangeRate = FALLBACK_RATE_ARS_PER_USD;
    setExchangeDisplay(`1 USD ≈ $${formatNum(state.exchangeRate, 0)} ARS *`, false);
  }
}

function setExchangeDisplay(text, isLive) {
  const el = document.getElementById('exchange-value');
  if (!el) return;
  el.textContent = text;
  el.style.color = isLive ? '#34D399' : '#94A3B8';
}

/** Convierte un monto en ARS a USD según la tasa actual */
function arsToUsd(ars) {
  if (!state.exchangeRate || state.exchangeRate === 0) return null;
  return ars / state.exchangeRate;
}


/* ════════════════════════════════════════════════════
   5. MÓDULO: AUDIT LOG
   Patrón Event Sourcing simplificado:
   cada acción importante queda registrada inmutablemente.
   ════════════════════════════════════════════════════ */

/**
 * addAuditEntry(action, user, target, detail)
 * Prepend (unshift) para mostrar los más recientes primero.
 *
 * @param {string} action   - Tipo de acción: LOGIN, LOGOUT, CREATE, APPROVE, REJECT
 * @param {object} user     - Usuario que ejecutó la acción
 * @param {string} target   - Objeto afectado (número de factura o 'Sistema')
 * @param {string} detail   - Descripción legible de la acción
 */
function addAuditEntry(action, user, target, detail) {
  state.auditLog.unshift({
    id:        `aud_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    action,
    userId:    user?.id   || 'system',
    userName:  user?.name || 'Sistema',
    userRole:  user?.role || 'system',
    target,
    detail,
    timestamp: new Date().toISOString(),
  });
}


/* ════════════════════════════════════════════════════
   6. MÓDULO: DOMINIO — OPERACIONES CON FACTURAS
   ════════════════════════════════════════════════════ */

/** Genera el número correlativo de factura en formato F-XXXX */
function generateFacturaNumber() {
  const max = state.facturas.reduce((n, f) => {
    const num = parseInt(f.number.replace('F-', ''), 10);
    return num > n ? num : n;
  }, 0);
  return `F-${String(max + 1).padStart(4, '0')}`;
}

/**
 * createFactura(formData)
 * Construye el objeto Factura, lo agrega al estado y lo audita.
 * El estado de una nueva factura siempre es 'pendiente'.
 *
 * @param {{ provider, date, type, amount, notes }} formData
 * @returns {object} La factura creada
 */
function createFactura(formData) {
  const amount = parseFloat(formData.amount);
  const usd    = arsToUsd(amount);

  const factura = {
    id:             `fac_${Date.now()}`,
    number:         generateFacturaNumber(),
    provider:       formData.provider.trim(),
    type:           formData.type,
    amount_ars:     amount,
    amount_usd:     usd,
    date:           formData.date,
    status:         'pendiente',
    createdBy:      state.currentUser.id,
    createdByName:  state.currentUser.name,
    approvedBy:     null,
    approvedByName: null,
    notes:          formData.notes?.trim() || '',
    created_at:     new Date().toISOString(),
  };

  state.facturas.unshift(factura);
  addAuditEntry(
    'CREATE',
    state.currentUser,
    factura.number,
    `Factura ${factura.number} creada · Proveedor: ${factura.provider} · $${formatNum(amount, 0)} ARS`
  );
  save();
  return factura;
}

/**
 * approveFactura(facturaId)
 * Aplica las reglas de negocio RBAC:
 * - Empleado: sin permiso
 * - Supervisor: solo si amount_ars <= SUPERVISOR_LIMIT
 * - Gerente: cualquier monto
 *
 * @returns {{ success: boolean, error?: string }}
 */
function approveFactura(facturaId) {
  const factura = state.facturas.find(f => f.id === facturaId);
  if (!factura) return { success: false, error: 'Factura no encontrada.' };

  const { role } = state.currentUser;

  if (role === 'empleado') {
    return { success: false, error: 'No tenés permisos para aprobar facturas.' };
  }
  if (role === 'supervisor' && factura.amount_ars > SUPERVISOR_LIMIT) {
    return {
      success: false,
      error: `Supervisores pueden aprobar hasta $${formatNum(SUPERVISOR_LIMIT, 0)} ARS. Esta factura requiere aprobación del Gerente.`,
    };
  }

  factura.status         = 'aprobada';
  factura.approvedBy     = state.currentUser.id;
  factura.approvedByName = state.currentUser.name;
  factura.approved_at    = new Date().toISOString();

  addAuditEntry(
    'APPROVE',
    state.currentUser,
    factura.number,
    `${factura.number} aprobada por ${state.currentUser.name} · $${formatNum(factura.amount_ars, 0)} ARS`
  );
  save();
  return { success: true };
}

/**
 * rejectFactura(facturaId, reason)
 * Rechaza la factura con motivo opcional.
 * El empleado que la creó podrá ver el motivo para corregirla.
 *
 * @returns {{ success: boolean, error?: string }}
 */
function rejectFactura(facturaId, reason) {
  const factura = state.facturas.find(f => f.id === facturaId);
  if (!factura) return { success: false, error: 'Factura no encontrada.' };

  if (state.currentUser.role === 'empleado') {
    return { success: false, error: 'No tenés permisos para rechazar facturas.' };
  }

  factura.status          = 'rechazada';
  factura.rejectedBy      = state.currentUser.id;
  factura.rejectedByName  = state.currentUser.name;
  factura.reject_reason   = reason || 'Sin especificar';
  factura.rejected_at     = new Date().toISOString();

  addAuditEntry(
    'REJECT',
    state.currentUser,
    factura.number,
    `${factura.number} rechazada por ${state.currentUser.name} · Motivo: ${factura.reject_reason}`
  );
  save();
  return { success: true };
}


/* ════════════════════════════════════════════════════
   7. MÓDULO: PERSISTENCIA — localStorage
   ════════════════════════════════════════════════════ */

/**
 * save()
 * Serializa el estado a JSON y lo persiste en localStorage.
 * Llamado después de cada mutación importante del estado.
 * Separamos facturas y auditLog por claridad y tamaño.
 */
function save() {
  localStorage.setItem(LS_FACTURAS, JSON.stringify(state.facturas));
  localStorage.setItem(LS_AUDIT,    JSON.stringify(state.auditLog));
}

/**
 * load()
 * Carga el estado desde localStorage al iniciar la app.
 * Si no hay datos, carga el conjunto de demostración.
 */
function load() {
  try {
    const f = localStorage.getItem(LS_FACTURAS);
    const a = localStorage.getItem(LS_AUDIT);
    state.facturas  = f ? JSON.parse(f) : [];
    state.auditLog  = a ? JSON.parse(a) : [];
  } catch {
    state.facturas = [];
    state.auditLog = [];
  }
  if (state.facturas.length === 0) loadDemoData();
}

/**
 * loadDemoData()
 * Pre-carga datos realistas para que la herramienta nunca
 * se vea vacía cuando la abre un reclutador por primera vez.
 * SOLUCIONA el problema identificado en la auditoría anterior.
 */
function loadDemoData() {
  state.facturas = [
    {
      id: 'demo1', number: 'F-0001',
      provider: 'Distribuidora Omega S.A.', type: 'A',
      amount_ars: 125000, amount_usd: 125,
      date: '2025-05-28', status: 'aprobada',
      createdBy: 'u1', createdByName: 'María García',
      approvedBy: 'u2', approvedByName: 'Carlos López',
      notes: 'Insumos de oficina Q2 — papel, tóner, elementos de escritura',
      created_at: '2025-05-28T09:15:00Z', approved_at: '2025-05-28T11:30:00Z',
    },
    {
      id: 'demo2', number: 'F-0002',
      provider: 'Tecnología Sur S.R.L.', type: 'A',
      amount_ars: 850000, amount_usd: 850,
      date: '2025-06-03', status: 'aprobada',
      createdBy: 'u1', createdByName: 'María García',
      approvedBy: 'u3', approvedByName: 'Roberto Martínez',
      notes: 'Servidor NAS + UPS sala de sistemas — monto > $500k requirió Gerencia',
      created_at: '2025-06-03T10:00:00Z', approved_at: '2025-06-03T16:45:00Z',
    },
    {
      id: 'demo3', number: 'F-0003',
      provider: 'Servicios Integrales Norte', type: 'B',
      amount_ars: 48000, amount_usd: 48,
      date: '2025-06-08', status: 'rechazada',
      createdBy: 'u1', createdByName: 'María García',
      approvedBy: null, approvedByName: null,
      rejectedBy: 'u2', rejectedByName: 'Carlos López',
      reject_reason: 'Falta remito firmado y número de orden de compra',
      notes: 'Servicio de limpieza mensual',
      created_at: '2025-06-08T08:30:00Z', rejected_at: '2025-06-08T10:20:00Z',
    },
    {
      id: 'demo4', number: 'F-0004',
      provider: 'Papelería El Centro', type: 'B',
      amount_ars: 22500, amount_usd: 22.5,
      date: '2025-06-12', status: 'pendiente',
      createdBy: 'u1', createdByName: 'María García',
      approvedBy: null, approvedByName: null,
      notes: 'Carpetas archivo, clips, marcadores permanentes',
      created_at: '2025-06-12T14:00:00Z',
    },
    {
      id: 'demo5', number: 'F-0005',
      provider: 'Constructora Pérez & Hnos.', type: 'A',
      amount_ars: 720000, amount_usd: 720,
      date: '2025-06-13', status: 'pendiente',
      createdBy: 'u1', createdByName: 'María García',
      approvedBy: null, approvedByName: null,
      notes: 'Refacción baños planta baja — cotización aprobada en reunión 06/06',
      created_at: '2025-06-13T09:00:00Z',
    },
  ];

  state.auditLog = [
    {
      id: 'ad1', action: 'APPROVE', userId: 'u2', userName: 'Carlos López',
      userRole: 'supervisor', target: 'F-0001',
      detail: 'F-0001 aprobada por Carlos López · $125.000 ARS',
      timestamp: '2025-05-28T11:30:00Z',
    },
    {
      id: 'ad2', action: 'CREATE', userId: 'u1', userName: 'María García',
      userRole: 'empleado', target: 'F-0002',
      detail: 'Factura F-0002 creada · Proveedor: Tecnología Sur S.R.L. · $850.000 ARS',
      timestamp: '2025-06-03T10:00:00Z',
    },
    {
      id: 'ad3', action: 'APPROVE', userId: 'u3', userName: 'Roberto Martínez',
      userRole: 'gerente', target: 'F-0002',
      detail: 'F-0002 aprobada por Roberto Martínez · $850.000 ARS',
      timestamp: '2025-06-03T16:45:00Z',
    },
    {
      id: 'ad4', action: 'REJECT', userId: 'u2', userName: 'Carlos López',
      userRole: 'supervisor', target: 'F-0003',
      detail: 'F-0003 rechazada · Motivo: Falta remito firmado y número de orden de compra',
      timestamp: '2025-06-08T10:20:00Z',
    },
    {
      id: 'ad5', action: 'CREATE', userId: 'u1', userName: 'María García',
      userRole: 'empleado', target: 'F-0005',
      detail: 'Factura F-0005 creada · Proveedor: Constructora Pérez & Hnos. · $720.000 ARS',
      timestamp: '2025-06-13T09:00:00Z',
    },
  ];
}


/* ════════════════════════════════════════════════════
   8. MÓDULO: UTILIDADES / FORMATTERS
   ════════════════════════════════════════════════════ */

/**
 * formatNum(n, decimals)
 * Formatea números con separador de miles argentino (puntos).
 * Evita el clásico error de float: 0.1 + 0.2 = 0.30000000000004
 */
function formatNum(n, decimals = 2) {
  if (n === null || n === undefined || isNaN(n)) return '—';
  return new Intl.NumberFormat('es-AR', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(n);
}

function formatDate(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString('es-AR', {
    day: '2-digit', month: '2-digit', year: 'numeric',
  });
}

function formatDateTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('es-AR', {
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
}

/** Genera el HTML de un badge de estado de factura */
function statusBadge(status) {
  const map = {
    pendiente: '⏳ Pendiente',
    aprobada:  '✓ Aprobada',
    rechazada: '✗ Rechazada',
  };
  return `<span class="badge badge-${status}">${map[status] || status}</span>`;
}

/** Genera el HTML del badge coloreado para entradas del audit log */
function auditActionBadge(action) {
  const map = {
    LOGIN:   ['🔐', 'LOGIN'],
    LOGOUT:  ['🔓', 'LOGOUT'],
    CREATE:  ['📄', 'CREATE'],
    APPROVE: ['✅', 'APPROVE'],
    REJECT:  ['❌', 'REJECT'],
  };
  const [icon, label] = map[action] || ['·', action];
  const cls = action.toLowerCase();
  return `<span class="audit-action audit-${cls}">${icon} ${label}</span>`;
}


/* ════════════════════════════════════════════════════
   9. MÓDULO: NAVEGACIÓN
   ════════════════════════════════════════════════════ */

/**
 * navigate(view)
 * Cambia la vista activa sin recargar la página.
 * Patrón Router mínimo: state.currentView controla qué renderizar.
 */
function navigate(view) {
  state.currentView = view;
  renderMainContent();

  // Actualiza clases activas en la barra de navegación
  document.querySelectorAll('.nav-item').forEach(el => {
    el.classList.toggle('active', el.dataset.view === view);
  });
}

/* ════════════════════════════════════════════════════
   10. MÓDULO: TOAST NOTIFICATIONS
   ════════════════════════════════════════════════════ */

/**
 * showToast(message, type)
 * Muestra una notificación flotante que desaparece sola en 3s.
 * @param {string} message
 * @param {'success'|'error'|'warn'} type
 */
function showToast(message, type = 'success') {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.textContent = message;
  container.appendChild(toast);

  setTimeout(() => {
    toast.style.animation = 'toastOut 0.2s ease forwards';
    setTimeout(() => toast.remove(), 200);
  }, 3000);
}


/* ════════════════════════════════════════════════════
   11. MÓDULO: RENDERS
   Cada función de render retorna HTML (string) o
   lo inyecta directamente en el DOM.
   Principio: los renders leen state, nunca lo modifican.
   ════════════════════════════════════════════════════ */

/* ── 11a. RENDER LOGIN ──────────────────────────────── */
function renderLogin() {
  document.getElementById('app').innerHTML = `
    <div class="login-screen">
      <div class="login-card">

        <div class="login-logo">
          <div class="logo-icon">AF</div>
          <div>
            <div class="logo-name">ApproveFlow</div>
            <div class="logo-tag">Sistema de Aprobaciones</div>
          </div>
        </div>

        <h1 class="login-title">Iniciar sesión</h1>
        <p class="login-subtitle">Ingresá con tus credenciales para acceder al sistema.</p>

        <div class="form-group">
          <label class="form-label" for="login-user">Usuario</label>
          <input
            type="text"
            id="login-user"
            class="form-input"
            placeholder="Ingresá tu usuario"
            autocomplete="username"
          />
        </div>
        <div class="form-group">
          <label class="form-label" for="login-pass">Contraseña</label>
          <input
            type="password"
            id="login-pass"
            class="form-input"
            placeholder="Ingresá tu contraseña"
            autocomplete="current-password"
          />
        </div>

        <button class="btn-login" id="login-btn">Ingresar al sistema →</button>
        <div class="login-error" id="login-error"></div>

        <div class="login-hint">
          <div class="login-hint-title">Credenciales de prueba</div>
          <div class="login-hint-row">
            <span class="login-hint-role hint-empleado">Empleada</span>
            <span class="login-hint-creds">empleado / emp123</span>
          </div>
          <div class="login-hint-row">
            <span class="login-hint-role hint-supervisor">Supervisor</span>
            <span class="login-hint-creds">supervisor / sup456</span>
          </div>
          <div class="login-hint-row">
            <span class="login-hint-role hint-gerente">Gerente</span>
            <span class="login-hint-creds">gerente / ger789</span>
          </div>
        </div>

      </div>
    </div>
  `;

  document.getElementById('login-btn').addEventListener('click', handleLogin);
  document.getElementById('login-pass').addEventListener('keydown', e => {
    if (e.key === 'Enter') handleLogin();
  });
  // Auto-focus para mejor UX
  document.getElementById('login-user').focus();
}

/* ── 11b. RENDER APP SHELL ──────────────────────────── */
function renderApp() {
  if (!state.currentUser) {
    renderLogin();
    return;
  }

  const u = state.currentUser;
  const avatarClass = `av-${u.role}`;
  const roleLabel = { empleado: 'Empleada', supervisor: 'Supervisor', gerente: 'Gerente' }[u.role] || u.role;

  // Menú filtrado por rol: cada usuario solo ve lo que puede usar
  const navItems = [
    { view: 'dashboard',      icon: '◈', label: 'Dashboard',        roles: ['empleado', 'supervisor', 'gerente'] },
    { view: 'nueva-factura',  icon: '+', label: 'Nueva Factura',     roles: ['empleado'] },
    { view: 'facturas',       icon: '☰', label: 'Facturas',          roles: ['empleado', 'supervisor', 'gerente'] },
    { view: 'auditoria',      icon: '◎', label: 'Log de Auditoría',  roles: ['gerente'] },
  ].filter(item => item.roles.includes(u.role));

  document.getElementById('app').innerHTML = `
    <div class="app-shell">

      <aside class="sidebar">
        <div class="sidebar-header">
          <div class="sidebar-logo">
            <div class="sidebar-logo-icon">AF</div>
            <div>
              <div class="sidebar-logo-name">ApproveFlow</div>
              <div class="sidebar-logo-ver">Vanilla JS · v1.0</div>
            </div>
          </div>
        </div>

        <div class="exchange-badge">
          <div class="exchange-badge-label">Tipo de cambio</div>
          <div class="exchange-badge-value exchange-loading" id="exchange-value">
            ${state.exchangeRate ? `1 USD = $${formatNum(state.exchangeRate, 0)} ARS` : 'Cargando...'}
          </div>
        </div>

        <nav class="sidebar-nav">
          <div class="nav-section-label">Navegación</div>
          ${navItems.map(item => `
            <div
              class="nav-item ${state.currentView === item.view ? 'active' : ''}"
              data-view="${item.view}"
              onclick="navigate('${item.view}')"
            >
              <span class="nav-icon">${item.icon}</span>
              ${item.label}
            </div>
          `).join('')}
        </nav>

        <div class="sidebar-footer">
          <div class="user-card">
            <div class="user-avatar ${avatarClass}">${u.initials}</div>
            <div class="user-info">
              <div class="user-name">${u.name}</div>
              <div class="user-role-tag">${roleLabel}</div>
            </div>
            <button class="logout-btn" onclick="logout()" title="Cerrar sesión">⏏</button>
          </div>
        </div>
      </aside>

      <main class="main-content" id="main-content"></main>

    </div>
  `;

  renderMainContent();
}

/** Despacha al render de la vista activa */
function renderMainContent() {
  const main = document.getElementById('main-content');
  if (!main) return;

  switch (state.currentView) {
    case 'dashboard':     main.innerHTML = getDashboardHTML();     break;
    case 'nueva-factura': main.innerHTML = getNuevaFacturaHTML();  bindNuevaFacturaEvents(); break;
    case 'facturas':      main.innerHTML = getFacturasHTML();      break;
    case 'auditoria':     main.innerHTML = getAuditoriaHTML();     break;
    default:              main.innerHTML = getDashboardHTML();
  }
}

/* ── 11c. VISTA: DASHBOARD ──────────────────────────── */
function getDashboardHTML() {
  const u   = state.currentUser;
  const all = state.facturas;

  // Empleado solo ve sus propias facturas; supervisores y gerentes ven todas
  const visible = u.role === 'empleado'
    ? all.filter(f => f.createdBy === u.id)
    : all;

  const total    = visible.length;
  const pending  = visible.filter(f => f.status === 'pendiente').length;
  const approved = visible.filter(f => f.status === 'aprobada').length;
  const rejected = visible.filter(f => f.status === 'rechazada').length;
  const totalARS = visible
    .filter(f => f.status === 'aprobada')
    .reduce((sum, f) => sum + f.amount_ars, 0);

  // Alerta de alto valor para Gerente
  const highValuePending = (u.role === 'gerente')
    ? all.filter(f => f.status === 'pendiente' && f.amount_ars > SUPERVISOR_LIMIT)
    : [];

  const recentActivity = state.auditLog.slice(0, 6);

  return `
    <div class="page-header">
      <h1 class="page-title">Bienvenido, ${u.name.split(' ')[0]} 👋</h1>
      <p class="page-subtitle">
        ${new Date().toLocaleDateString('es-AR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}
      </p>
    </div>

    ${highValuePending.length > 0 ? `
      <div class="alert alert-warning" style="margin-bottom: 20px;">
        ⚠️ Tenés <strong>${highValuePending.length}</strong> factura(s) de alto valor
        (más de $${formatNum(SUPERVISOR_LIMIT, 0)} ARS) pendientes de tu aprobación.
        <a style="color: #92400E; font-weight: 600; cursor: pointer; margin-left: 6px;"
           onclick="navigate('facturas')">Ver facturas →</a>
      </div>
    ` : ''}

    <div class="metrics-grid">
      <div class="metric-card c-accent">
        <div class="metric-label">Total facturas</div>
        <div class="metric-value">${total}</div>
        <div class="metric-sub">${u.role === 'empleado' ? 'Mis comprobantes' : 'En el sistema'}</div>
      </div>
      <div class="metric-card c-warning">
        <div class="metric-label">Pendientes</div>
        <div class="metric-value">${pending}</div>
        <div class="metric-sub">Esperando aprobación</div>
      </div>
      <div class="metric-card c-success">
        <div class="metric-label">Aprobadas</div>
        <div class="metric-value">${approved}</div>
        <div class="metric-sub">$${formatNum(totalARS, 0)} ARS total</div>
      </div>
      <div class="metric-card c-danger">
        <div class="metric-label">Rechazadas</div>
        <div class="metric-value">${rejected}</div>
        <div class="metric-sub">Requieren corrección</div>
      </div>
    </div>

    <div class="two-col">
      <div class="card">
        <div class="card-header">
          <span class="card-title">Actividad reciente</span>
          <span class="card-count">${recentActivity.length} eventos</span>
        </div>
        <div class="table-wrapper">
          <table>
            <thead>
              <tr>
                <th>Acción</th>
                <th>Usuario</th>
                <th>Detalle</th>
                <th>Hora</th>
              </tr>
            </thead>
            <tbody>
              ${recentActivity.length === 0
                ? `<tr><td colspan="4"><div class="empty-state"><div class="empty-title">Sin actividad aún</div></div></td></tr>`
                : recentActivity.map(e => `
                  <tr>
                    <td>${auditActionBadge(e.action)}</td>
                    <td style="font-size: 12px; white-space: nowrap;">${e.userName}</td>
                    <td style="font-size: 11px; color: var(--text-secondary);">${e.detail.substring(0, 50)}${e.detail.length > 50 ? '…' : ''}</td>
                    <td style="font-size: 11px; color: var(--text-muted); white-space: nowrap;">${formatDateTime(e.timestamp)}</td>
                  </tr>
                `).join('')
              }
            </tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <span class="card-title">Facturas recientes</span>
          <a style="font-size: 12px; color: var(--accent); cursor: pointer;"
             onclick="navigate('facturas')">Ver todas →</a>
        </div>
        <div class="table-wrapper">
          <table>
            <thead>
              <tr><th>Número</th><th>Proveedor</th><th>Importe</th><th>Estado</th></tr>
            </thead>
            <tbody>
              ${visible.slice(0, 5).map(f => `
                <tr>
                  <td class="mono">${f.number}</td>
                  <td style="font-size: 12px;">${f.provider.substring(0, 24)}${f.provider.length > 24 ? '…' : ''}</td>
                  <td>
                    <div class="amount-ars ${f.amount_ars > SUPERVISOR_LIMIT ? 'amount-high' : ''}">
                      $${formatNum(f.amount_ars, 0)}
                    </div>
                  </td>
                  <td>${statusBadge(f.status)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

/* ── 11d. VISTA: NUEVA FACTURA ──────────────────────── */
function getNuevaFacturaHTML() {
  const today = new Date().toISOString().split('T')[0];
  const rateInfo = state.exchangeRate
    ? `Tipo de cambio: 1 USD = $${formatNum(state.exchangeRate, 0)} ARS · `
    : '';

  return `
    <div class="page-header">
      <h1 class="page-title">Nueva Factura</h1>
      <p class="page-subtitle">Cargá un comprobante para enviarlo a aprobación</p>
    </div>

    <div class="card" style="max-width: 660px;">
      <div class="card-header">
        <span class="card-title">Datos del comprobante</span>
      </div>
      <div class="card-body">
        <div class="form-grid">

          <div class="form-group">
            <label class="form-label" for="f-provider">Proveedor / Razón Social</label>
            <input type="text" id="f-provider" class="form-input"
              placeholder="Ej: Distribuidora Omega S.A." />
          </div>

          <div class="form-group">
            <label class="form-label" for="f-date">Fecha de emisión</label>
            <input type="date" id="f-date" class="form-input" value="${today}" />
          </div>

          <div class="form-group">
            <label class="form-label" for="f-type">Tipo de comprobante</label>
            <select id="f-type" class="form-select">
              <option value="A">Factura A — IVA discriminado</option>
              <option value="B">Factura B — Consumidor final</option>
              <option value="C">Factura C — Monotributista</option>
              <option value="M">Factura M</option>
            </select>
          </div>

          <div class="form-group">
            <label class="form-label" for="f-amount">Importe total (ARS)</label>
            <input type="number" id="f-amount" class="form-input"
              placeholder="0.00" min="0.01" step="0.01" />
            <div id="usd-preview" style="display: none;"></div>
            <div class="form-hint">
              ${rateInfo}Montos &gt; $${formatNum(SUPERVISOR_LIMIT, 0)} requieren aprobación del Gerente.
            </div>
          </div>

          <div class="form-group span-2">
            <label class="form-label" for="f-notes">
              Observaciones <span style="font-weight: 400; color: var(--text-muted);">(opcional)</span>
            </label>
            <textarea id="f-notes" class="form-input form-textarea"
              placeholder="Descripción del gasto, proyecto relacionado, número de OC..."></textarea>
          </div>
        </div>

        <div id="approval-alert"></div>

        <div class="btn-group" style="margin-top: 20px;">
          <button class="btn btn-primary" id="btn-submit-factura">Enviar a aprobación</button>
          <button class="btn btn-outline" onclick="navigate('facturas')">Cancelar</button>
        </div>
      </div>
    </div>
  `;
}

function bindNuevaFacturaEvents() {
  const amountInput = document.getElementById('f-amount');
  if (!amountInput) return;

  amountInput.addEventListener('input', function () {
    const val = parseFloat(this.value);
    const preview = document.getElementById('usd-preview');
    const alertEl = document.getElementById('approval-alert');

    if (val > 0 && state.exchangeRate) {
      const usd = arsToUsd(val);

      preview.style.display = 'block';
      preview.innerHTML = `
        <div class="currency-preview">
          ≈ <strong>USD ${formatNum(usd, 2)}</strong> al tipo de cambio actual
        </div>`;

      alertEl.innerHTML = val > SUPERVISOR_LIMIT
        ? `<div class="alert alert-warning">⚠️ Monto superior a $${formatNum(SUPERVISOR_LIMIT, 0)} ARS. Solo el <strong>Gerente</strong> puede aprobarlo.</div>`
        : `<div class="alert alert-info">✓ Monto dentro del límite. Puede ser aprobado por <strong>Supervisor</strong> o <strong>Gerente</strong>.</div>`;
    } else {
      preview.style.display = 'none';
      alertEl.innerHTML = '';
    }
  });

  document.getElementById('btn-submit-factura').addEventListener('click', handleCreateFactura);
}

/* ── 11e. VISTA: FACTURAS ───────────────────────────── */
function getFacturasHTML() {
  const u = state.currentUser;
  const canApprove = u.role === 'supervisor' || u.role === 'gerente';

  let facturas = u.role === 'empleado'
    ? state.facturas.filter(f => f.createdBy === u.id)
    : state.facturas;

  if (state.filterStatus !== 'all') {
    facturas = facturas.filter(f => f.status === state.filterStatus);
  }

  const title    = u.role === 'empleado' ? 'Mis Facturas' : 'Gestión de Facturas';
  const subtitle = u.role === 'empleado'
    ? 'Seguí el estado de tus comprobantes'
    : u.role === 'supervisor'
      ? `Podés aprobar facturas hasta $${formatNum(SUPERVISOR_LIMIT, 0)} ARS`
      : 'Aprobá o rechazá facturas de cualquier monto';

  return `
    <div class="page-header">
      <h1 class="page-title">${title}</h1>
      <p class="page-subtitle">${subtitle}</p>
    </div>

    <div class="filters-bar">
      <select class="filter-select" onchange="handleStatusFilter(this.value)">
        <option value="all"       ${state.filterStatus === 'all'       ? 'selected' : ''}>Todos los estados</option>
        <option value="pendiente" ${state.filterStatus === 'pendiente' ? 'selected' : ''}>⏳ Pendientes</option>
        <option value="aprobada"  ${state.filterStatus === 'aprobada'  ? 'selected' : ''}>✓ Aprobadas</option>
        <option value="rechazada" ${state.filterStatus === 'rechazada' ? 'selected' : ''}>✗ Rechazadas</option>
      </select>
      <span class="filter-count">${facturas.length} resultado(s)</span>
    </div>

    <div class="card">
      <div class="table-wrapper">
        <table>
          <thead>
            <tr>
              <th>Número</th>
              <th>Proveedor</th>
              <th>Tipo</th>
              <th>Importe</th>
              <th>Fecha</th>
              ${canApprove ? '<th>Creado por</th>' : ''}
              <th>Estado</th>
              ${canApprove ? '<th>Acciones</th>' : ''}
            </tr>
          </thead>
          <tbody>
            ${facturas.length === 0
              ? `<tr><td colspan="${canApprove ? 8 : 6}">
                  <div class="empty-state">
                    <div class="empty-icon">📄</div>
                    <div class="empty-title">Sin resultados</div>
                    <div class="empty-desc">No hay facturas con el filtro seleccionado.</div>
                  </div>
                </td></tr>`
              : facturas.map(f => {
                const isHighValue    = f.amount_ars > SUPERVISOR_LIMIT;
                const canAct         = canApprove && f.status === 'pendiente';
                const supervisorBlock = u.role === 'supervisor' && isHighValue;
                const canApproveThis = canAct && !supervisorBlock;

                return `
                  <tr>
                    <td class="mono">${f.number}</td>
                    <td>
                      <div style="font-size: 13px; font-weight: 500;">${f.provider}</div>
                      ${f.notes ? `<div style="font-size: 11px; color: var(--text-muted); margin-top: 2px;">${f.notes.substring(0, 45)}${f.notes.length > 45 ? '…' : ''}</div>` : ''}
                    </td>
                    <td>
                      <span class="badge" style="background: #F1F5F9; color: #475569; border-color: #E2E8F0;">Fac. ${f.type}</span>
                    </td>
                    <td>
                      <div class="amount-ars ${isHighValue ? 'amount-high' : ''}">$${formatNum(f.amount_ars, 0)}</div>
                      ${f.amount_usd ? `<div class="amount-usd">≈ USD ${formatNum(f.amount_usd, 2)}</div>` : ''}
                      ${isHighValue ? '<div class="high-value-tag">alto valor</div>' : ''}
                    </td>
                    <td style="font-size: 12px; color: var(--text-secondary); white-space: nowrap;">${formatDate(f.date)}</td>
                    ${canApprove ? `<td style="font-size: 12px;">${f.createdByName}</td>` : ''}
                    <td>
                      ${statusBadge(f.status)}
                      ${f.status === 'rechazada' && f.reject_reason
                        ? `<div style="font-size: 11px; color: var(--text-muted); margin-top: 3px;">↳ ${f.reject_reason}</div>`
                        : ''}
                      ${supervisorBlock && f.status === 'pendiente'
                        ? `<div style="font-size: 10px; color: var(--warning); font-weight: 600; margin-top: 3px;">REQUIERE GERENTE</div>`
                        : ''}
                    </td>
                    ${canApprove ? `
                      <td>
                        ${canApproveThis ? `
                          <div class="btn-group">
                            <button class="btn btn-sm btn-approve" onclick="handleApprove('${f.id}')">✓ Aprobar</button>
                            <button class="btn btn-sm btn-reject"  onclick="handleReject('${f.id}')">✗ Rechazar</button>
                          </div>
                        ` : supervisorBlock ? `
                          <span style="font-size: 11px; color: var(--text-muted); font-style: italic;">Solo Gerente</span>
                        ` : '—'}
                      </td>
                    ` : ''}
                  </tr>
                `;
              }).join('')
            }
          </tbody>
        </table>
      </div>
    </div>
  `;
}

/* ── 11f. VISTA: AUDITORÍA ──────────────────────────── */
function getAuditoriaHTML() {
  // Protección RBAC en render: si de alguna forma llega aquí sin ser gerente, redirigir
  if (state.currentUser.role !== 'gerente') {
    navigate('dashboard');
    return '';
  }

  return `
    <div class="page-header">
      <h1 class="page-title">Log de Auditoría</h1>
      <p class="page-subtitle">Registro inmutable de todas las acciones realizadas en el sistema</p>
    </div>

    <div class="card">
      <div class="card-header">
        <span class="card-title">Historial completo de eventos</span>
        <span class="card-count">${state.auditLog.length} registros</span>
      </div>
      <div class="table-wrapper">
        <table>
          <thead>
            <tr>
              <th>Timestamp</th>
              <th>Acción</th>
              <th>Usuario</th>
              <th>Rol</th>
              <th>Objetivo</th>
              <th>Detalle</th>
            </tr>
          </thead>
          <tbody>
            ${state.auditLog.length === 0
              ? `<tr><td colspan="6"><div class="empty-state"><div class="empty-title">Sin registros aún</div></div></td></tr>`
              : state.auditLog.map(e => `
                <tr>
                  <td style="font-size: 11px; color: var(--text-muted); white-space: nowrap;">${formatDateTime(e.timestamp)}</td>
                  <td>${auditActionBadge(e.action)}</td>
                  <td style="font-size: 12px; font-weight: 500;">${e.userName}</td>
                  <td><span class="role-badge role-${e.userRole}">${e.userRole}</span></td>
                  <td class="mono" style="color: var(--accent);">${e.target}</td>
                  <td style="font-size: 12px; color: var(--text-secondary);">${e.detail}</td>
                </tr>
              `).join('')
            }
          </tbody>
        </table>
      </div>
    </div>
  `;
}


/* ════════════════════════════════════════════════════
   12. MÓDULO: EVENT HANDLERS
   Los handlers conectan los eventos del DOM con la
   lógica de dominio. Validación → Acción → Feedback.
   ════════════════════════════════════════════════════ */

function handleLogin() {
  const username = document.getElementById('login-user').value.trim();
  const password = document.getElementById('login-pass').value;
  const errorEl  = document.getElementById('login-error');

  errorEl.textContent = '';

  if (!username || !password) {
    errorEl.textContent = 'Completá usuario y contraseña.';
    return;
  }

  const result = login(username, password);
  if (!result.success) {
    errorEl.textContent = result.error;
    document.getElementById('login-pass').value = '';
    return;
  }

  // Cargar tipo de cambio en background después del login
  fetchExchangeRate();
  renderApp();
}

function handleCreateFactura() {
  const provider = document.getElementById('f-provider').value.trim();
  const date     = document.getElementById('f-date').value;
  const type     = document.getElementById('f-type').value;
  const amount   = document.getElementById('f-amount').value;
  const notes    = document.getElementById('f-notes').value.trim();

  if (!provider)              { showToast('Ingresá el nombre del proveedor.', 'error'); return; }
  if (!date)                  { showToast('Seleccioná la fecha de emisión.', 'error'); return; }
  if (!amount || +amount <= 0){ showToast('Ingresá un importe válido mayor a cero.', 'error'); return; }

  const factura = createFactura({ provider, date, type, amount, notes });
  showToast(`Factura ${factura.number} enviada a aprobación ✓`, 'success');
  navigate('facturas');
}

function handleStatusFilter(value) {
  state.filterStatus = value;
  renderMainContent();
}

function handleApprove(facturaId) {
  const result = approveFactura(facturaId);
  if (result.success) {
    showToast('Factura aprobada correctamente ✓', 'success');
  } else {
    showToast(result.error, 'error');
  }
  renderMainContent();
}

function handleReject(facturaId) {
  const reason = prompt('Motivo del rechazo (opcional — el empleado lo verá):') ?? '';
  if (reason === null) return; // usuario canceló el prompt

  const result = rejectFactura(facturaId, reason);
  if (result.success) {
    showToast('Factura rechazada.', 'warn');
  } else {
    showToast(result.error, 'error');
  }
  renderMainContent();
}


/* ════════════════════════════════════════════════════
   13. INICIALIZACIÓN
   Punto de entrada de la aplicación. Se ejecuta una
   vez cuando el browser carga el script.
   ════════════════════════════════════════════════════ */

/**
 * init()
 * 1. Carga datos persistidos (localStorage)
 * 2. Verifica si hay una sesión activa (sessionStorage)
 * 3. Renderiza la pantalla correcta
 */
function init() {
  load();

  const sessionUser = verifySession();
  if (sessionUser) {
    state.currentUser = sessionUser;
    fetchExchangeRate(); // No bloquea — la UI aparece inmediatamente
    renderApp();
  } else {
    renderLogin();
  }
}

init();
