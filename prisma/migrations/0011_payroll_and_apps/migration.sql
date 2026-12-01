-- Payroll for South Africa, connections to other apps, and next-step suggestions.

-- ── Payroll ────────────────────────────────────────────────────────────────────────────────────────────
ALTER TABLE organizations
  ADD COLUMN sdl_registered BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN paye_reference TEXT,
  ADD COLUMN calendar_token_hash TEXT UNIQUE;
GRANT UPDATE (sdl_registered, paye_reference, calendar_token_hash) ON organizations TO nexus_app;

-- Salaries are private: the payroll routes are for owners, admins and accountants only (see routes.ts).
CREATE TABLE employees (
  id TEXT PRIMARY KEY DEFAULT gen_id('emp'),
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  employee_number TEXT,
  name TEXT NOT NULL,
  email TEXT,
  id_number TEXT,
  tax_number TEXT,
  birth_date DATE,
  start_date DATE NOT NULL,
  end_date DATE,
  job_title TEXT,
  salary NUMERIC(14,2) NOT NULL CHECK (salary >= 0),
  retirement NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (retirement >= 0),
  medical_members INT NOT NULL DEFAULT 0 CHECK (medical_members BETWEEN 0 AND 20),
  medical_aid NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (medical_aid >= 0),
  other_deductions NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (other_deductions >= 0),
  uif_exempt BOOLEAN NOT NULL DEFAULT false,
  bank_name TEXT,
  bank_account TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (end_date IS NULL OR end_date >= start_date)
);
CREATE INDEX employees_org ON employees (organization_id, name);

CREATE TABLE pay_runs (
  id TEXT PRIMARY KEY DEFAULT gen_id('pr'),
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  period DATE NOT NULL CHECK (EXTRACT(DAY FROM period) = 1),   -- the first day of the month paid
  pay_date DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','POSTED','PAID')),
  gross NUMERIC(14,2) NOT NULL DEFAULT 0, paye NUMERIC(14,2) NOT NULL DEFAULT 0, uif NUMERIC(14,2) NOT NULL DEFAULT 0,
  sdl NUMERIC(14,2) NOT NULL DEFAULT 0, net NUMERIC(14,2) NOT NULL DEFAULT 0, deductions_to_funds NUMERIC(14,2) NOT NULL DEFAULT 0,
  employer_cost NUMERIC(14,2) NOT NULL DEFAULT 0,
  journal_entry_id TEXT REFERENCES journal_entries(id),
  payment_journal_entry_id TEXT REFERENCES journal_entries(id),
  emp201_journal_entry_id TEXT REFERENCES journal_entries(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), posted_at TIMESTAMPTZ, paid_at TIMESTAMPTZ, emp201_paid_at TIMESTAMPTZ,
  UNIQUE (organization_id, period)
);

CREATE TABLE payslips (
  id TEXT PRIMARY KEY DEFAULT gen_id('ps'),
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  pay_run_id TEXT NOT NULL REFERENCES pay_runs(id) ON DELETE CASCADE,
  employee_id TEXT NOT NULL REFERENCES employees(id),
  employee_name TEXT NOT NULL,
  salary NUMERIC(14,2) NOT NULL DEFAULT 0, overtime NUMERIC(14,2) NOT NULL DEFAULT 0, allowances NUMERIC(14,2) NOT NULL DEFAULT 0,
  bonus NUMERIC(14,2) NOT NULL DEFAULT 0, gross NUMERIC(14,2) NOT NULL DEFAULT 0,
  retirement NUMERIC(14,2) NOT NULL DEFAULT 0, retirement_deductible NUMERIC(14,2) NOT NULL DEFAULT 0,
  medical_members INT NOT NULL DEFAULT 0, medical_aid NUMERIC(14,2) NOT NULL DEFAULT 0, medical_credit NUMERIC(14,2) NOT NULL DEFAULT 0,
  other_deductions NUMERIC(14,2) NOT NULL DEFAULT 0, taxable NUMERIC(14,2) NOT NULL DEFAULT 0,
  paye NUMERIC(14,2) NOT NULL DEFAULT 0, uif_employee NUMERIC(14,2) NOT NULL DEFAULT 0, uif_employer NUMERIC(14,2) NOT NULL DEFAULT 0,
  sdl NUMERIC(14,2) NOT NULL DEFAULT 0, net NUMERIC(14,2) NOT NULL DEFAULT 0,
  tax_year INT NOT NULL, tables_exact BOOLEAN NOT NULL DEFAULT true,
  emailed_at TIMESTAMPTZ,
  UNIQUE (pay_run_id, employee_id)
);
CREATE INDEX payslips_employee ON payslips (employee_id);

ALTER TABLE journal_entries DROP CONSTRAINT journal_entries_source_type_check;
ALTER TABLE journal_entries ADD CONSTRAINT journal_entries_source_type_check
  CHECK (source_type IN ('SALES','PURCHASE','RECEIPT','PAYMENT','JOURNAL','BANK_RECONCILIATION','VAT_SETTLEMENT','REVERSAL','PAYROLL'));

-- ── Connections to other apps ──────────────────────────────────────────────────────────────────────────
-- Where events go: a webhook (Zapier, Make, n8n, your own server), a Slack or Teams channel, or an email address.
-- The address is sealed (AES-GCM) because a webhook URL is itself a password; only a short hint is shown.
CREATE TABLE app_endpoints (
  id TEXT PRIMARY KEY DEFAULT gen_id('app'),
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  kind TEXT NOT NULL CHECK (kind IN ('WEBHOOK','SLACK','TEAMS','EMAIL')),
  name TEXT NOT NULL,
  target_sealed TEXT NOT NULL,
  target_hint TEXT NOT NULL,
  secret_sealed TEXT,                 -- webhooks only: signs every delivery (X-Nexus-Signature)
  events TEXT[] NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  created_by TEXT REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_status TEXT, last_error TEXT, last_delivered_at TIMESTAMPTZ
);
CREATE INDEX app_endpoints_org ON app_endpoints (organization_id);

-- An outbox: written in the same transaction as the change it reports, so an event is only sent for work that
-- really happened, then delivered (and retried) after the commit.
CREATE TABLE app_deliveries (
  id TEXT PRIMARY KEY DEFAULT gen_id('dlv'),
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  endpoint_id TEXT NOT NULL REFERENCES app_endpoints(id) ON DELETE CASCADE,
  event TEXT NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENT','FAILED')),
  attempts INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  response_code INT, error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), sent_at TIMESTAMPTZ
);
CREATE INDEX app_deliveries_due ON app_deliveries (status, next_attempt_at);
CREATE INDEX app_deliveries_endpoint ON app_deliveries (endpoint_id, created_at DESC);

-- Online shops: each order that is paid becomes an invoice, paid into the chosen bank account.
CREATE TABLE shop_connections (
  id TEXT PRIMARY KEY DEFAULT gen_id('shop'),
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  platform TEXT NOT NULL CHECK (platform IN ('SHOPIFY','WOOCOMMERCE')),
  name TEXT NOT NULL,
  secret_sealed TEXT NOT NULL,
  bank_account_id TEXT NOT NULL REFERENCES bank_accounts(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  tax_rate_id TEXT REFERENCES tax_rates(id),
  prices_include_vat BOOLEAN NOT NULL DEFAULT true,
  active BOOLEAN NOT NULL DEFAULT true,
  orders_imported INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), last_order_at TIMESTAMPTZ, last_error TEXT
);
CREATE TABLE shop_orders (
  id TEXT PRIMARY KEY DEFAULT gen_id('so'),
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  connection_id TEXT NOT NULL REFERENCES shop_connections(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL,
  number TEXT,
  invoice_id TEXT REFERENCES invoices(id),
  total NUMERIC(14,2),
  status TEXT NOT NULL CHECK (status IN ('IMPORTED','SKIPPED','FAILED')),
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (connection_id, external_id)
);

-- Google Drive backups (calendar uses a private subscription link instead, so it works with any calendar app).
CREATE TABLE google_connections (
  organization_id TEXT PRIMARY KEY REFERENCES organizations(id),
  email TEXT,
  refresh_token_sealed TEXT NOT NULL,
  folder_id TEXT,
  connected_by TEXT REFERENCES users(id),
  connected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_backup_at TIMESTAMPTZ, last_backup_file TEXT, last_error TEXT
);

-- Suggestions someone chose to hide, until a date.
CREATE TABLE suggestion_dismissals (
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  key TEXT NOT NULL,
  until TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (organization_id, key)
);

-- Row-level security: every table belongs to one company. The service role (scheduled jobs, the outbox and shop
-- webhooks, which arrive before anyone is signed in) can look across companies.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['employees','pay_runs','payslips','app_endpoints','app_deliveries','shop_connections','shop_orders','google_connections','suggestion_dismissals']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant ON %I USING (organization_id = current_setting(''app.current_org'', true)) WITH CHECK (organization_id = current_setting(''app.current_org'', true))', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO nexus_app, nexus_service', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['app_endpoints','app_deliveries','shop_connections','shop_orders','google_connections']
  LOOP
    EXECUTE format('CREATE POLICY service_role ON %I TO nexus_service USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;
