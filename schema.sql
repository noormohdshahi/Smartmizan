-- ============================================================
--  SMARTMIZAN — Complete Database Schema
--  Indian GST-compliant Accounting System
--  Compatible with PostgreSQL 14+ / Supabase
-- ============================================================

-- Enable UUID generation
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ─────────────────────────────────────────
-- 1. USERS
-- ─────────────────────────────────────────
CREATE TABLE users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT UNIQUE NOT NULL,
  password_hash TEXT,                          -- bcrypt hash (NULL for OAuth)
  name          TEXT,
  provider      TEXT DEFAULT 'email',          -- 'email' | 'google' | 'apple' | 'samsung'
  provider_id   TEXT,
  phone         TEXT,
  photo_url     TEXT,
  is_active     BOOLEAN DEFAULT TRUE,
  created_at    TIMESTAMPTZ DEFAULT NOW(),
  updated_at    TIMESTAMPTZ DEFAULT NOW()
);

-- ─────────────────────────────────────────
-- 2. SESSIONS (single-device enforcement)
-- ─────────────────────────────────────────
CREATE TABLE sessions (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token         TEXT UNIQUE NOT NULL,          -- JWT or opaque token
  device_id     TEXT,
  device_name   TEXT,
  ip_address    TEXT,
  is_active     BOOLEAN DEFAULT TRUE,
  last_active   TIMESTAMPTZ DEFAULT NOW(),
  expires_at    TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ DEFAULT NOW()
);

-- Only one active session per user (enforced at API level + this index)
CREATE UNIQUE INDEX sessions_user_active_idx ON sessions(user_id) WHERE is_active = TRUE;

-- ─────────────────────────────────────────
-- 3. COMPANIES
-- ─────────────────────────────────────────
CREATE TABLE companies (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name              TEXT NOT NULL,
  legal_name        TEXT,
  gstin             TEXT,                     -- 15-char GSTIN
  pan               TEXT,
  cin               TEXT,                     -- Company Incorporation Number
  state_code        TEXT,                     -- 2-digit state code e.g. '27' for Maharashtra
  state_name        TEXT,
  address           TEXT,
  city              TEXT,
  pincode           TEXT,
  phone             TEXT,
  email             TEXT,
  website           TEXT,
  logo_url          TEXT,
  financial_year    TEXT DEFAULT '04',        -- month FY starts: '04' = April
  currency          TEXT DEFAULT 'INR',
  inv_prefix        TEXT DEFAULT 'INV',
  inv_counter       INTEGER DEFAULT 1,
  bank_name         TEXT,
  bank_account      TEXT,
  bank_ifsc         TEXT,
  bank_branch       TEXT,
  upi_id            TEXT,
  pin_hash          TEXT,                     -- company PIN (bcrypt)
  is_gst_registered BOOLEAN DEFAULT TRUE,
  gst_scheme        TEXT DEFAULT 'regular',  -- 'regular' | 'composition' | 'unregistered'
  settings          JSONB DEFAULT '{}',
  created_at        TIMESTAMPTZ DEFAULT NOW(),
  updated_at        TIMESTAMPTZ DEFAULT NOW()
);

-- ─────────────────────────────────────────
-- 4. PARTIES (Customers & Suppliers)
-- ─────────────────────────────────────────
CREATE TABLE parties (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name              TEXT NOT NULL,
  type              TEXT NOT NULL CHECK (type IN ('customer','supplier','both')),
  gstin             TEXT,
  pan               TEXT,
  email             TEXT,
  phone             TEXT,
  address           TEXT,
  city              TEXT,
  state             TEXT,
  state_code        TEXT,
  pincode           TEXT,
  opening_balance   NUMERIC(18,2) DEFAULT 0,
  ob_type           TEXT DEFAULT 'Dr',        -- 'Dr' | 'Cr'
  credit_limit      NUMERIC(18,2) DEFAULT 0,
  credit_days       INTEGER DEFAULT 0,
  is_active         BOOLEAN DEFAULT TRUE,
  notes             TEXT,
  created_at        TIMESTAMPTZ DEFAULT NOW(),
  updated_at        TIMESTAMPTZ DEFAULT NOW()
);

-- ─────────────────────────────────────────
-- 5. LEDGERS / CHART OF ACCOUNTS
-- ─────────────────────────────────────────
CREATE TABLE ledgers (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  code            TEXT,                       -- account code e.g. '1001'
  group_name      TEXT NOT NULL,              -- Tally-style groups
  sub_group       TEXT,
  type            TEXT NOT NULL CHECK (type IN ('asset','liability','income','expense','equity')),
  opening_balance NUMERIC(18,2) DEFAULT 0,
  ob_type         TEXT DEFAULT 'Dr',
  is_system       BOOLEAN DEFAULT FALSE,      -- system ledgers can't be deleted
  gst_applicable  BOOLEAN DEFAULT FALSE,
  tax_rate        NUMERIC(5,2) DEFAULT 0,
  notes           TEXT,
  created_at      TIMESTAMPTZ DEFAULT NOW()
);

-- ─────────────────────────────────────────
-- 6. ITEMS (Products / Services / Stock)
-- ─────────────────────────────────────────
CREATE TABLE items (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  type            TEXT DEFAULT 'goods' CHECK (type IN ('goods','service')),
  hsn_sac         TEXT,                       -- HSN for goods, SAC for services
  unit            TEXT DEFAULT 'PCS',
  purchase_rate   NUMERIC(18,4) DEFAULT 0,
  sale_rate       NUMERIC(18,4) DEFAULT 0,
  mrp             NUMERIC(18,4) DEFAULT 0,
  gst_rate        NUMERIC(5,2) DEFAULT 0,     -- e.g. 18 for 18%
  cess_rate       NUMERIC(5,2) DEFAULT 0,
  opening_stock   NUMERIC(18,4) DEFAULT 0,
  current_stock   NUMERIC(18,4) DEFAULT 0,
  reorder_level   NUMERIC(18,4) DEFAULT 0,
  godown_id       UUID,
  is_active       BOOLEAN DEFAULT TRUE,
  notes           TEXT,
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  updated_at      TIMESTAMPTZ DEFAULT NOW()
);

-- ─────────────────────────────────────────
-- 7. GODOWNS / WAREHOUSES
-- ─────────────────────────────────────────
CREATE TABLE godowns (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  location    TEXT,
  description TEXT,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);

-- ─────────────────────────────────────────
-- 8. VOUCHERS (All transaction types)
-- ─────────────────────────────────────────
CREATE TABLE vouchers (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id           UUID REFERENCES users(id),
  voucher_type      TEXT NOT NULL CHECK (voucher_type IN (
                      'sale','purchase','receipt','payment','journal',
                      'credit_note','debit_note','stock_journal',
                      'opening_stock','contra'
                    )),
  voucher_no        TEXT NOT NULL,
  date              DATE NOT NULL,
  party_id          UUID REFERENCES parties(id),
  party_name        TEXT,                     -- cached for display
  party_gstin       TEXT,
  ref_no            TEXT,                     -- reference/cheque number
  ref_date          DATE,
  
  -- GST fields
  place_of_supply   TEXT,                     -- state code
  is_igst           BOOLEAN DEFAULT FALSE,    -- inter-state = IGST
  reverse_charge    BOOLEAN DEFAULT FALSE,
  
  -- Line items (denormalised for performance)
  items             JSONB DEFAULT '[]',       -- array of line items
  
  -- Ledger entries
  ledger_entries    JSONB DEFAULT '[]',       -- double-entry bookkeeping
  
  -- Totals
  subtotal          NUMERIC(18,2) DEFAULT 0,
  discount_amount   NUMERIC(18,2) DEFAULT 0,
  taxable_amount    NUMERIC(18,2) DEFAULT 0,
  cgst_amount       NUMERIC(18,2) DEFAULT 0,
  sgst_amount       NUMERIC(18,2) DEFAULT 0,
  igst_amount       NUMERIC(18,2) DEFAULT 0,
  cess_amount       NUMERIC(18,2) DEFAULT 0,
  tds_amount        NUMERIC(18,2) DEFAULT 0,
  total_amount      NUMERIC(18,2) DEFAULT 0,
  round_off         NUMERIC(18,2) DEFAULT 0,
  net_amount        NUMERIC(18,2) DEFAULT 0,
  
  -- Payment info
  payment_mode      TEXT,                     -- 'cash'|'bank'|'upi'|'credit'
  bank_ref          TEXT,
  
  -- Status
  status            TEXT DEFAULT 'posted' CHECK (status IN ('draft','posted','cancelled','locked')),
  is_amended        BOOLEAN DEFAULT FALSE,
  original_id       UUID,                     -- for amended vouchers
  
  narration         TEXT,
  internal_notes    TEXT,
  attachments       JSONB DEFAULT '[]',
  
  created_at        TIMESTAMPTZ DEFAULT NOW(),
  updated_at        TIMESTAMPTZ DEFAULT NOW()
);

-- ─────────────────────────────────────────
-- 9. TRANSACTIONS (GST-specific, mirrors vouchers)
-- ─────────────────────────────────────────
CREATE TABLE transactions (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  voucher_id        UUID REFERENCES vouchers(id) ON DELETE CASCADE,
  company_id        UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id           UUID REFERENCES users(id),
  date              DATE NOT NULL,
  type              TEXT NOT NULL CHECK (type IN ('sale','purchase','payment','receipt','journal','credit_note','debit_note')),
  party_name        TEXT,
  gstin             TEXT,
  invoice_no        TEXT,
  place_of_supply   TEXT,
  amount            NUMERIC(18,2) NOT NULL DEFAULT 0,
  gst_rate          NUMERIC(5,2) DEFAULT 0,
  gst_amount        NUMERIC(18,2) DEFAULT 0,
  cgst              NUMERIC(18,2) DEFAULT 0,
  sgst              NUMERIC(18,2) DEFAULT 0,
  igst              NUMERIC(18,2) DEFAULT 0,
  cess              NUMERIC(18,2) DEFAULT 0,
  total_amount      NUMERIC(18,2) DEFAULT 0,
  items             JSONB DEFAULT '[]',
  hsn_summary       JSONB DEFAULT '[]',       -- aggregated HSN data
  is_reverse_charge BOOLEAN DEFAULT FALSE,
  period            TEXT,                     -- 'YYYY-MM' for GST filing
  created_at        TIMESTAMPTZ DEFAULT NOW()
);

-- ─────────────────────────────────────────
-- 10. STOCK JOURNAL ENTRIES
-- ─────────────────────────────────────────
CREATE TABLE stock_journals (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  voucher_id      UUID REFERENCES vouchers(id) ON DELETE CASCADE,
  date            DATE NOT NULL,
  journal_type    TEXT NOT NULL CHECK (journal_type IN (
                    'manufacture','consumption','stock_transfer',
                    'stock_adjustment','opening_stock'
                  )),
  narration       TEXT,
  -- Source items (consumed)
  source_items    JSONB DEFAULT '[]',   -- [{item_id, name, qty, rate, godown_id}]
  -- Destination items (produced/transferred)
  dest_items      JSONB DEFAULT '[]',   -- [{item_id, name, qty, rate, godown_id}]
  created_at      TIMESTAMPTZ DEFAULT NOW()
);

-- ─────────────────────────────────────────
-- 11. STOCK LEDGER
-- ─────────────────────────────────────────
CREATE TABLE stock_ledger (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  item_id     UUID NOT NULL REFERENCES items(id),
  godown_id   UUID REFERENCES godowns(id),
  voucher_id  UUID REFERENCES vouchers(id),
  date        DATE NOT NULL,
  qty_in      NUMERIC(18,4) DEFAULT 0,
  qty_out     NUMERIC(18,4) DEFAULT 0,
  rate        NUMERIC(18,4) DEFAULT 0,
  balance_qty NUMERIC(18,4) DEFAULT 0,
  narration   TEXT,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);

-- ─────────────────────────────────────────
-- 12. GST RETURNS
-- ─────────────────────────────────────────
CREATE TABLE gst_returns (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id       UUID REFERENCES users(id),
  return_type   TEXT NOT NULL CHECK (return_type IN ('GSTR1','GSTR3B','GSTR9')),
  period        TEXT NOT NULL,               -- 'YYYY-MM'
  financial_year TEXT,                       -- 'YYYY-YYYY'
  data          JSONB NOT NULL DEFAULT '{}',
  status        TEXT DEFAULT 'draft' CHECK (status IN ('draft','filed','locked')),
  filed_at      TIMESTAMPTZ,
  arn           TEXT,                        -- Acknowledgement Reference Number
  created_at    TIMESTAMPTZ DEFAULT NOW(),
  updated_at    TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(company_id, return_type, period)
);

-- ─────────────────────────────────────────
-- 13. AUDIT TRAIL
-- ─────────────────────────────────────────
CREATE TABLE audit_log (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  UUID REFERENCES companies(id),
  user_id     UUID REFERENCES users(id),
  action      TEXT NOT NULL,                 -- 'create'|'update'|'delete'|'login'|'export'
  entity_type TEXT,                          -- 'voucher'|'party'|'item' etc
  entity_id   UUID,
  old_data    JSONB,
  new_data    JSONB,
  ip_address  TEXT,
  user_agent  TEXT,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);

-- ─────────────────────────────────────────
-- 14. SUBSCRIPTIONS / LICENSING
-- ─────────────────────────────────────────
CREATE TABLE subscriptions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES users(id),
  plan            TEXT DEFAULT 'free' CHECK (plan IN ('free','pro')),
  txn_id          TEXT,
  upi_phone       TEXT,
  amount_paid     NUMERIC(10,2) DEFAULT 0,
  activated_at    TIMESTAMPTZ,
  expires_at      TIMESTAMPTZ,
  autopay_due     TIMESTAMPTZ,
  status          TEXT DEFAULT 'active' CHECK (status IN ('active','expired','cancelled')),
  created_at      TIMESTAMPTZ DEFAULT NOW()
);

-- ─────────────────────────────────────────
-- INDEXES for performance
-- ─────────────────────────────────────────
CREATE INDEX idx_vouchers_company_date   ON vouchers(company_id, date DESC);
CREATE INDEX idx_vouchers_type           ON vouchers(company_id, voucher_type);
CREATE INDEX idx_vouchers_party          ON vouchers(party_id);
CREATE INDEX idx_transactions_company    ON transactions(company_id, date DESC);
CREATE INDEX idx_transactions_period     ON transactions(company_id, period);
CREATE INDEX idx_transactions_type       ON transactions(company_id, type);
CREATE INDEX idx_stock_ledger_item       ON stock_ledger(item_id, date DESC);
CREATE INDEX idx_audit_log_entity        ON audit_log(entity_type, entity_id);

-- ─────────────────────────────────────────
-- TRIGGERS — auto-update updated_at
-- ─────────────────────────────────────────
CREATE OR REPLACE FUNCTION update_updated_at()
RETURNS TRIGGER AS $$
BEGIN NEW.updated_at = NOW(); RETURN NEW; END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_users_updated          BEFORE UPDATE ON users          FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER trg_companies_updated      BEFORE UPDATE ON companies      FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER trg_vouchers_updated       BEFORE UPDATE ON vouchers       FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER trg_parties_updated        BEFORE UPDATE ON parties        FOR EACH ROW EXECUTE FUNCTION update_updated_at();
CREATE TRIGGER trg_items_updated          BEFORE UPDATE ON items          FOR EACH ROW EXECUTE FUNCTION update_updated_at();

-- ─────────────────────────────────────────
-- VIEWS
-- ─────────────────────────────────────────

-- Ledger balance view
CREATE VIEW ledger_balances AS
SELECT
  v.company_id,
  le->>'ledger_id'           AS ledger_id,
  le->>'ledger_name'         AS ledger_name,
  SUM(CASE WHEN (le->>'side')='Dr' THEN (le->>'amount')::NUMERIC ELSE 0 END) AS total_dr,
  SUM(CASE WHEN (le->>'side')='Cr' THEN (le->>'amount')::NUMERIC ELSE 0 END) AS total_cr
FROM vouchers v,
     jsonb_array_elements(v.ledger_entries) AS le
WHERE v.status = 'posted'
GROUP BY v.company_id, le->>'ledger_id', le->>'ledger_name';

-- Party balance view
CREATE VIEW party_balances AS
SELECT
  company_id,
  party_id,
  party_name,
  SUM(CASE WHEN voucher_type IN ('sale','debit_note')   THEN net_amount ELSE 0 END)
  - SUM(CASE WHEN voucher_type IN ('receipt')            THEN net_amount ELSE 0 END)
  - SUM(CASE WHEN voucher_type IN ('credit_note')        THEN net_amount ELSE 0 END) AS receivable,
  SUM(CASE WHEN voucher_type IN ('purchase','credit_note') THEN net_amount ELSE 0 END)
  - SUM(CASE WHEN voucher_type IN ('payment')             THEN net_amount ELSE 0 END)
  - SUM(CASE WHEN voucher_type IN ('debit_note')          THEN net_amount ELSE 0 END) AS payable
FROM vouchers
WHERE status = 'posted' AND party_id IS NOT NULL
GROUP BY company_id, party_id, party_name;

-- GST summary view  
CREATE VIEW gst_summary_by_period AS
SELECT
  company_id,
  period,
  type,
  SUM(amount)      AS taxable_value,
  SUM(cgst)        AS total_cgst,
  SUM(sgst)        AS total_sgst,
  SUM(igst)        AS total_igst,
  SUM(gst_amount)  AS total_gst,
  SUM(total_amount) AS total_invoice_value
FROM transactions
GROUP BY company_id, period, type;
