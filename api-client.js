/**
 * SMARTMIZAN Frontend API Client
 * Complete integration with backend API
 * Handles: auth, transactions, GST reports, PDF, inventory
 */

const API_BASE = 'https://api.smartmizan.app'; // Change to your backend URL

// ══════════════════════════════════════════════════════════
//  HTTP HELPER
// ══════════════════════════════════════════════════════════

class APIError extends Error {
  constructor(message, status, data) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

async function apiRequest(method, path, data = null, options = {}) {
  const token = localStorage.getItem('smartmizan_jwt');

  const config = {
    method: method.toUpperCase(),
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { 'Authorization': `Bearer ${token}` } : {}),
      ...options.headers,
    },
  };

  if (data && method.toUpperCase() !== 'GET') {
    config.body = JSON.stringify(data);
  }

  let url = `${API_BASE}${path}`;
  if (data && method.toUpperCase() === 'GET') {
    const params = new URLSearchParams(data);
    url += '?' + params.toString();
  }

  try {
    const res = await fetch(url, config);
    const json = await res.json().catch(() => ({}));

    if (!res.ok) {
      // Handle session invalidated (kicked by another device)
      if (res.status === 401 && json.code === 'SESSION_INVALID') {
        localStorage.removeItem('smartmizan_jwt');
        // Trigger re-login (frontend handles this)
        window.dispatchEvent(new CustomEvent('auth:kicked'));
        throw new APIError('Session expired', 401, json);
      }
      throw new APIError(json.error || 'Request failed', res.status, json);
    }

    return json;
  } catch (err) {
    if (err instanceof APIError) throw err;
    throw new APIError('Network error', 0, { message: err.message });
  }
}

const get    = (path, params) => apiRequest('GET',    path, params);
const post   = (path, data)   => apiRequest('POST',   path, data);
const put    = (path, data)   => apiRequest('PUT',    path, data);
const del    = (path)         => apiRequest('DELETE', path);

// ══════════════════════════════════════════════════════════
//  AUTH
// ══════════════════════════════════════════════════════════

const Auth = {
  async login(email, password, deviceInfo = {}) {
    const res = await post('/api/auth/login', {
      email, password,
      device_id:   deviceInfo.id   || getDeviceId(),
      device_name: deviceInfo.name || getDeviceName(),
    });
    localStorage.setItem('smartmizan_jwt', res.token);
    return res;
  },

  async register(email, password, name, phone) {
    return post('/api/auth/register', { email, password, name, phone });
  },

  async oauth(provider, userData) {
    const res = await post('/api/auth/oauth', {
      provider,
      ...userData,
      device_id:   getDeviceId(),
      device_name: getDeviceName(),
    });
    localStorage.setItem('smartmizan_jwt', res.token);
    return res;
  },

  async logout() {
    try { await post('/api/auth/logout', {}); } catch (_) {}
    localStorage.removeItem('smartmizan_jwt');
  },

  async me() {
    return get('/api/auth/me');
  },

  async checkSession() {
    return get('/api/auth/session/check');
  },

  async changePassword(currentPassword, newPassword) {
    return post('/api/auth/change-password', {
      current_password: currentPassword,
      new_password:     newPassword,
    });
  },

  isLoggedIn() {
    return !!localStorage.getItem('smartmizan_jwt');
  },
};

// ══════════════════════════════════════════════════════════
//  SESSION POLL (single-device kick detection)
// ══════════════════════════════════════════════════════════

let _sessionPollTimer = null;

function startSessionPoll() {
  stopSessionPoll();
  _sessionPollTimer = setInterval(async () => {
    try {
      await Auth.checkSession();
    } catch (err) {
      if (err.status === 401) {
        stopSessionPoll();
        window.dispatchEvent(new CustomEvent('auth:kicked'));
      }
    }
  }, 8000);
}

function stopSessionPoll() {
  if (_sessionPollTimer) { clearInterval(_sessionPollTimer); _sessionPollTimer = null; }
}

// ══════════════════════════════════════════════════════════
//  COMPANIES
// ══════════════════════════════════════════════════════════

const Companies = {
  list:   ()         => get('/api/companies'),
  get:    (id)       => get(`/api/companies/${id}`),
  create: (data)     => post('/api/companies', data),
  update: (id, data) => put(`/api/companies/${id}`, data),
};

// ══════════════════════════════════════════════════════════
//  TRANSACTIONS
// ══════════════════════════════════════════════════════════

const Transactions = {
  /**
   * Create a transaction with auto GST calculation
   */
  async create(txnData) {
    return post('/api/transactions', txnData);
  },

  /**
   * List transactions with filters
   * @param {object} filters - { company_id, type, from_date, to_date, period, limit, offset }
   */
  async list(filters) {
    return get('/api/transactions', filters);
  },

  async get(id) {
    return get(`/api/transactions/${id}`);
  },

  /**
   * Get GST summary for a period
   */
  async gstSummary(companyId, params = {}) {
    return get('/api/transactions/summary/gst', { company_id: companyId, ...params });
  },
};

// ══════════════════════════════════════════════════════════
//  GST REPORTS
// ══════════════════════════════════════════════════════════

const GST = {
  /**
   * Generate GSTR-1 data
   * @param {string} companyId
   * @param {string} period - 'YYYY-MM'
   */
  async gstr1(companyId, period) {
    return get('/api/gst/gstr1', { company_id: companyId, period });
  },

  /**
   * Generate GSTR-3B data
   */
  async gstr3b(companyId, period) {
    return get('/api/gst/gstr3b', { company_id: companyId, period });
  },

  /**
   * Export GSTR-1 as JSON (for GST portal upload)
   */
  async exportGSTR1JSON(companyId, period) {
    const token = localStorage.getItem('smartmizan_jwt');
    const res = await fetch(`${API_BASE}/api/gst/gstr1/export?company_id=${companyId}&period=${period}&format=json`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    const blob = await res.blob();
    downloadBlob(blob, `GSTR1_${period}.json`, 'application/json');
  },

  /**
   * Export GSTR-1 as CSV
   */
  async exportGSTR1CSV(companyId, period) {
    const token = localStorage.getItem('smartmizan_jwt');
    const res = await fetch(`${API_BASE}/api/gst/gstr1/export?company_id=${companyId}&period=${period}&format=csv`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    const blob = await res.blob();
    downloadBlob(blob, `GSTR1_${period}.csv`, 'text/csv');
  },

  /**
   * Get GST summary
   */
  async summary(companyId, params = {}) {
    return get('/api/gst/summary', { company_id: companyId, ...params });
  },

  /**
   * Get available periods
   */
  async periods(companyId) {
    return get('/api/gst/periods', { company_id: companyId });
  },

  /**
   * Lock/file a return
   */
  async lockReturn(companyId, returnType, period, arn = null) {
    return post('/api/gst/returns/lock', {
      company_id: companyId,
      return_type: returnType,
      period,
      arn,
    });
  },
};

// ══════════════════════════════════════════════════════════
//  REPORTS
// ══════════════════════════════════════════════════════════

const Reports = {
  /**
   * Balance Sheet — horizontal format
   * @param {string} format - 'detailed' | 'condensed'
   */
  async balanceSheet(companyId, asAt = null, format = 'detailed') {
    const params = { company_id: companyId, format };
    if (asAt) params.as_at = asAt;
    return get('/api/reports/balance-sheet', params);
  },

  /**
   * Profit & Loss Statement
   * @param {string} format - 'detailed' | 'condensed'
   */
  async profitLoss(companyId, fromDate, toDate, format = 'detailed') {
    return get('/api/reports/profit-loss', {
      company_id: companyId, from_date: fromDate, to_date: toDate, format
    });
  },

  async trialBalance(companyId, asAt = null) {
    const params = { company_id: companyId };
    if (asAt) params.as_at = asAt;
    return get('/api/reports/trial-balance', params);
  },

  async receivables(companyId, asAt = null) {
    return get('/api/reports/receivables', { company_id: companyId, as_at: asAt });
  },

  async payables(companyId, asAt = null) {
    return get('/api/reports/payables', { company_id: companyId, as_at: asAt });
  },

  async gstSummary(companyId, period) {
    return get('/api/reports/gst', { company_id: companyId, period });
  },
};

// ══════════════════════════════════════════════════════════
//  INVOICE PDF
// ══════════════════════════════════════════════════════════

const PDF = {
  /**
   * Download invoice PDF from backend (full professional PDF)
   */
  async downloadInvoice(voucherId) {
    const token = localStorage.getItem('smartmizan_jwt');
    const res = await fetch(`${API_BASE}/api/pdf/invoice/${voucherId}`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    if (!res.ok) throw new Error('PDF generation failed');
    const blob = await res.blob();
    const voucher_no = res.headers.get('Content-Disposition')?.match(/filename="(.+)"/)?.[1] || 'invoice.pdf';
    downloadBlob(blob, voucher_no, 'application/pdf');
  },

  /**
   * Open invoice PDF in new tab (for print)
   */
  async printInvoice(voucherId) {
    const token = localStorage.getItem('smartmizan_jwt');
    const url = `${API_BASE}/api/pdf/invoice/${voucherId}?token=${token}`;
    window.open(url, '_blank');
  },

  /**
   * Download GSTR-1 PDF
   */
  async downloadGSTR1(companyId, period) {
    const token = localStorage.getItem('smartmizan_jwt');
    const res = await fetch(`${API_BASE}/api/pdf/gstr1/${companyId}/${period}`, {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    const blob = await res.blob();
    downloadBlob(blob, `GSTR1_${period}.pdf`, 'application/pdf');
  },
};

// ══════════════════════════════════════════════════════════
//  INVENTORY
// ══════════════════════════════════════════════════════════

const Inventory = {
  /**
   * Get stock summary
   */
  async stockSummary(companyId, godownId = null) {
    return get('/api/inventory/stock-summary', {
      company_id: companyId,
      ...(godownId ? { godown_id: godownId } : {}),
    });
  },

  /**
   * Create stock journal (manufacture / consumption / transfer)
   * @param {object} data - { company_id, date, journal_type, source_items, dest_items, narration }
   *
   * journal_type options:
   *   'manufacture'       — Raw materials IN → Finished goods OUT
   *   'consumption'       — Materials consumed (qty_out only)
   *   'stock_transfer'    — Move between godowns
   *   'stock_adjustment'  — Physical count correction
   *   'opening_stock'     — Initial stock entry
   */
  async createStockJournal(data) {
    return post('/api/inventory/stock-journal', data);
  },

  /**
   * Stock adjustment (physical count)
   */
  async stockAdjustment(companyId, itemId, godownId, qtyActual, narration, date) {
    return post('/api/inventory/stock-adjustment', {
      company_id: companyId, item_id: itemId, godown_id: godownId,
      qty_actual: qtyActual, narration, date,
    });
  },

  /**
   * Get item stock ledger (movement history)
   */
  async stockLedger(companyId, itemId, fromDate, toDate) {
    return get(`/api/inventory/stock-ledger/${itemId}`, {
      company_id: companyId, from_date: fromDate, to_date: toDate,
    });
  },
};

// ══════════════════════════════════════════════════════════
//  PARTIES & ITEMS
// ══════════════════════════════════════════════════════════

const Parties = {
  list:   (companyId, type) => get('/api/parties', { company_id: companyId, type }),
  create: (data)           => post('/api/parties', data),
  update: (id, data)       => put(`/api/parties/${id}`, data),
  delete: (id)             => del(`/api/parties/${id}`),
};

const Items = {
  list:   (companyId)  => get('/api/items', { company_id: companyId }),
  create: (data)       => post('/api/items', data),
  update: (id, data)   => put(`/api/items/${id}`, data),
};

// ══════════════════════════════════════════════════════════
//  GST CALCULATION (Client-side — mirrors backend engine)
//  Use this for real-time preview before saving
// ══════════════════════════════════════════════════════════

const GSTCalc = {
  /**
   * Calculate GST for a line item
   */
  calculateItem(amount, gstRate, isIGST = false) {
    const taxable   = parseFloat(amount || 0);
    const rate      = parseFloat(gstRate || 0);
    const gstAmount = Math.round(taxable * rate) / 100;
    const cgst      = isIGST ? 0 : Math.round(gstAmount * 50) / 100;
    const sgst      = isIGST ? 0 : Math.round(gstAmount * 50) / 100;
    const igst      = isIGST ? gstAmount : 0;
    return { taxable, gst_rate: rate, gst_amount: round2(gstAmount), cgst: round2(cgst), sgst: round2(sgst), igst: round2(igst), total: round2(taxable + gstAmount) };
  },

  /**
   * Calculate full invoice
   */
  calculateInvoice(items, companyStateCode, placeOfSupply) {
    const isIGST = companyStateCode !== placeOfSupply;
    let subtotal = 0, totalTaxable = 0, totalCGST = 0, totalSGST = 0, totalIGST = 0;

    const processedItems = items.map(item => {
      const qty      = parseFloat(item.qty || 0);
      const rate     = parseFloat(item.rate || 0);
      const discPct  = parseFloat(item.discount_percent || 0);
      const amount   = round2(qty * rate);
      const disc     = round2(amount * discPct / 100);
      const taxable  = round2(amount - disc);
      const gst      = this.calculateItem(taxable, item.gst_rate, isIGST);
      subtotal      += amount;
      totalTaxable  += taxable;
      totalCGST     += gst.cgst;
      totalSGST     += gst.sgst;
      totalIGST     += gst.igst;
      return { ...item, amount, discount_amount: disc, taxable_amount: taxable, ...gst };
    });

    const totalGST  = round2(totalCGST + totalSGST + totalIGST);
    const gross     = round2(totalTaxable + totalGST);
    const roundOff  = round2(Math.round(gross) - gross);
    const netAmount = round2(gross + roundOff);

    return {
      items: processedItems,
      subtotal:       round2(subtotal),
      taxable_amount: round2(totalTaxable),
      cgst_amount:    round2(totalCGST),
      sgst_amount:    round2(totalSGST),
      igst_amount:    round2(totalIGST),
      gst_amount:     totalGST,
      round_off:      roundOff,
      net_amount:     netAmount,
      is_igst:        isIGST,
    };
  },
};

// ══════════════════════════════════════════════════════════
//  UTILITIES
// ══════════════════════════════════════════════════════════

function round2(n) { return Math.round((parseFloat(n)||0) * 100) / 100; }

function downloadBlob(blob, filename, mimeType) {
  const url = URL.createObjectURL(new Blob([blob], { type: mimeType }));
  const a   = document.createElement('a');
  a.href    = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function getDeviceId() {
  let id = localStorage.getItem('smartmizan_device_id');
  if (!id) {
    id = 'dev_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    localStorage.setItem('smartmizan_device_id', id);
  }
  return id;
}

function getDeviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua))    return 'iPhone';
  if (/iPad/.test(ua))      return 'iPad';
  if (/Android/.test(ua)) { const m = ua.match(/Android.*;\s([^)]+)/); return m ? m[1].trim() : 'Android'; }
  if (/Windows/.test(ua))   return 'Windows PC';
  if (/Mac/.test(ua))       return 'Mac';
  return 'Browser';
}

// ── Exports ──────────────────────────────────────────────────
// ESM export
export { Auth, Companies, Transactions, GST, Reports, PDF, Inventory, Parties, Items, GSTCalc, startSessionPoll, stopSessionPoll };

// CommonJS export (for Node.js testing)
if (typeof module !== 'undefined') {
  module.exports = { Auth, Companies, Transactions, GST, Reports, PDF, Inventory, Parties, Items, GSTCalc };
}
