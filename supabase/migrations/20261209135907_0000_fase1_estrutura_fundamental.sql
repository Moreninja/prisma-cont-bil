/*
# Fase 1 — Estrutura fundamental (schema contábil completo)

1. Resumo
   - Cria as 24 tabelas da especificação do Controle Financeiro: entidades, membros,
     plano de contas, categorias financeiras, contatos, contas bancárias, importações,
     transações bancárias, transações financeiras, rateios, regras de classificação,
     períodos contábeis, lançamentos e partidas, vínculos, transferências, conciliações,
     anexos, câmbio, auditoria e configurações de usuário.
   - Adiciona as travas contábeis no próprio banco (partida dobrada, períodos encerrados,
     contas analíticas, idempotência, auditoria automática).

2. Segurança
   - RLS habilitada em todas as tabelas, com 4 políticas separadas (SELECT/INSERT/UPDATE/DELETE)
     escopadas em `authenticated` via função `is_entity_member(entity_id, papel)`.
   - Nenhum acesso para `anon`; GRANTs explícitos para `authenticated` e `service_role`.

3. Notas
   - Valores monetários em `numeric(18,2)`; taxas de câmbio em `numeric(18,8)`.
   - Funções `bootstrap_entity` e `create_entity` criam a entidade do usuário no primeiro acesso.
   - Função `post_journal_entry` grava um lançamento completo de forma atômica e idempotente.
*/

CREATE TABLE public.entities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  document text,
  functional_currency char(3) NOT NULL DEFAULT 'BRL',
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.entity_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  role text NOT NULL DEFAULT 'viewer' CHECK (role IN ('owner','admin','editor','viewer')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entity_id, user_id)
);
CREATE INDEX entity_members_user_idx ON public.entity_members (user_id);

CREATE OR REPLACE FUNCTION public.is_entity_member(_entity uuid, _min text DEFAULT 'viewer')
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.entity_members m
    WHERE m.entity_id = _entity AND m.user_id = auth.uid()
      AND (CASE m.role WHEN 'owner' THEN 4 WHEN 'admin' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
       >= (CASE _min WHEN 'owner' THEN 4 WHEN 'admin' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
  )
$$;
REVOKE EXECUTE ON FUNCTION public.is_entity_member(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_entity_member(uuid, text) TO authenticated, service_role;

CREATE TABLE public.chart_of_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
  code text NOT NULL CHECK (code ~ '^[0-9]+(\.[0-9]+)*$'),
  short_code text,
  description text NOT NULL CHECK (length(btrim(description)) > 0),
  account_type text NOT NULL CHECK (account_type IN ('synthetic','analytic')),
  parent_id uuid,
  level smallint NOT NULL CHECK (level BETWEEN 1 AND 12),
  nature smallint NOT NULL CHECK (nature BETWEEN 1 AND 5),
  currency char(3),
  is_active boolean NOT NULL DEFAULT true,
  allow_classification boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entity_id, code),
  UNIQUE (entity_id, id),
  CHECK (parent_id IS NULL OR parent_id <> id),
  FOREIGN KEY (entity_id, parent_id) REFERENCES public.chart_of_accounts (entity_id, id) ON DELETE RESTRICT
);
CREATE INDEX chart_of_accounts_parent_idx ON public.chart_of_accounts (entity_id, parent_id);
CREATE UNIQUE INDEX chart_of_accounts_short_code_idx ON public.chart_of_accounts (entity_id, short_code) WHERE short_code IS NOT NULL;
COMMENT ON COLUMN public.chart_of_accounts.nature IS '1 Ativo, 2 Passivo, 3 Patrimônio Líquido, 4 Resultado, 5 Auxiliar';

CREATE TABLE public.financial_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  ledger_account_id uuid NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entity_id, id),
  FOREIGN KEY (entity_id, ledger_account_id) REFERENCES public.chart_of_accounts (entity_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX financial_categories_name_idx ON public.financial_categories (entity_id, lower(name));
CREATE INDEX financial_categories_account_idx ON public.financial_categories (entity_id, ledger_account_id);

CREATE TABLE public.contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
  legal_name text NOT NULL CHECK (length(btrim(legal_name)) > 0),
  display_name text,
  tax_id text,
  person_type text NOT NULL DEFAULT 'company' CHECK (person_type IN ('individual','company')),
  kind text NOT NULL DEFAULT 'supplier' CHECK (kind IN ('supplier','customer','both','other')),
  default_category_id uuid,
  default_reference text,
  notes text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entity_id, id),
  FOREIGN KEY (entity_id, default_category_id) REFERENCES public.financial_categories (entity_id, id) ON DELETE RESTRICT
);
CREATE INDEX contacts_entity_name_idx ON public.contacts (entity_id, lower(legal_name));
CREATE INDEX contacts_tax_id_idx ON public.contacts (entity_id, tax_id);
CREATE INDEX contacts_category_idx ON public.contacts (entity_id, default_category_id);

CREATE TABLE public.bank_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
  institution_name text NOT NULL CHECK (length(btrim(institution_name)) > 0),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  bank_code text,
  branch text,
  account_number text,
  account_type text NOT NULL DEFAULT 'checking' CHECK (account_type IN ('checking','savings','investment','payment','reserve','benefit','other')),
  currency char(3) NOT NULL DEFAULT 'BRL',
  ledger_account_id uuid NOT NULL,
  opening_balance numeric(18,2),
  opening_balance_date date,
  is_active boolean NOT NULL DEFAULT true,
  color text,
  icon text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entity_id, id),
  FOREIGN KEY (entity_id, ledger_account_id) REFERENCES public.chart_of_accounts (entity_id, id) ON DELETE RESTRICT
);
CREATE INDEX bank_accounts_account_idx ON public.bank_accounts (entity_id, ledger_account_id);

CREATE TABLE public.import_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
  bank_account_id uuid,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','review','confirmed','cancelled','failed')),
  stats jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid NOT NULL DEFAULT auth.uid(),
  confirmed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entity_id, id),
  FOREIGN KEY (entity_id, bank_account_id) REFERENCES public.bank_accounts (entity_id, id) ON DELETE RESTRICT
);
CREATE INDEX import_batches_bank_idx ON public.import_batches (entity_id, bank_account_id);

CREATE TABLE public.imported_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
  batch_id uuid NOT NULL,
  file_name text NOT NULL,
  storage_path text,
  mime_type text,
  size_bytes bigint,
  sha256 text NOT NULL,
  format text NOT NULL CHECK (format IN ('pdf','csv','xls','xlsx','ofx')),
  detected_institution text,
  detected_account text,
  period_start date,
  period_end date,
  opening_balance numeric(18,2),
  closing_balance numeric(18,2),
  currency char(3),
  status text NOT NULL DEFAULT 'uploaded' CHECK (status IN ('uploaded','parsed','confirmed','rejected','failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entity_id, id),
  FOREIGN KEY (entity_id, batch_id) REFERENCES public.import_batches (entity_id, id) ON DELETE CASCADE
);
CREATE INDEX imported_files_batch_idx ON public.imported_files (entity_id, batch_id);
CREATE INDEX imported_files_hash_idx ON public.imported_files (entity_id, sha256);

CREATE TABLE public.bank_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
  bank_account_id uuid NOT NULL,
  txn_date date NOT NULL,
  sequence integer NOT NULL DEFAULT 0,
  original_description text NOT NULL,
  original_history text,
  complement text,
  external_id text,
  amount numeric(18,2) NOT NULL,
  direction text NOT NULL CHECK (direction IN ('in','out')),
  bank_balance numeric(18,2),
  currency char(3) NOT NULL DEFAULT 'BRL',
  original_amount numeric(18,2),
  exchange_rate numeric(18,8),
  imported_file_id uuid,
  source_ref text,
  dedupe_hash text,
  raw jsonb,
  processing_status text NOT NULL DEFAULT 'imported' CHECK (processing_status IN ('imported','review','duplicate','ignored')),
  imported_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entity_id, id),
  FOREIGN KEY (entity_id, bank_account_id) REFERENCES public.bank_accounts (entity_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (entity_id, imported_file_id) REFERENCES public.imported_files (entity_id, id) ON DELETE RESTRICT
);
CREATE INDEX bank_transactions_account_date_idx ON public.bank_transactions (entity_id, bank_account_id, txn_date, sequence);
CREATE INDEX bank_transactions_file_idx ON public.bank_transactions (entity_id, imported_file_id);
CREATE INDEX bank_transactions_external_idx ON public.bank_transactions (entity_id, bank_account_id, external_id);
CREATE INDEX bank_transactions_dedupe_idx ON public.bank_transactions (entity_id, dedupe_hash);

CREATE TABLE public.transaction_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
  bank_transaction_id uuid NOT NULL,
  imported_file_id uuid NOT NULL,
  source_page integer,
  source_line integer,
  raw jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (entity_id, bank_transaction_id) REFERENCES public.bank_transactions (entity_id, id) ON DELETE CASCADE,
  FOREIGN KEY (entity_id, imported_file_id) REFERENCES public.imported_files (entity_id, id) ON DELETE RESTRICT
);
CREATE INDEX transaction_sources_txn_idx ON public.transaction_sources (entity_id, bank_transaction_id);
CREATE INDEX transaction_sources_file_idx ON public.transaction_sources (entity_id, imported_file_id);

CREATE TABLE public.financial_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
  bank_transaction_id uuid,
  bank_account_id uuid NOT NULL,
  txn_date date NOT NULL,
  competence_date date NOT NULL,
  contact_id uuid,
  category_id uuid,
  reference text,
  amount numeric(18,2) NOT NULL,
  classification_status text NOT NULL DEFAULT 'pending' CHECK (classification_status IN ('pending','partial','classified','review','ignored')),
  accounting_status text NOT NULL DEFAULT 'pending' CHECK (accounting_status IN ('pending','posted')),
  reconciliation_status text NOT NULL DEFAULT 'pending' CHECK (reconciliation_status IN ('pending','reconciled')),
  ignore_reason text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entity_id, id),
  UNIQUE (bank_transaction_id),
  CHECK (classification_status <> 'ignored' OR length(btrim(coalesce(ignore_reason,''))) > 0),
  FOREIGN KEY (entity_id, bank_transaction_id) REFERENCES public.bank_transactions (entity_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (entity_id, bank_account_id) REFERENCES public.bank_accounts (entity_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (entity_id, contact_id) REFERENCES public.contacts (entity_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (entity_id, category_id) REFERENCES public.financial_categories (entity_id, id) ON DELETE RESTRICT
);
CREATE INDEX financial_transactions_date_idx ON public.financial_transactions (entity_id, txn_date);
CREATE INDEX financial_transactions_bank_idx ON public.financial_transactions (entity_id, bank_account_id);
CREATE INDEX financial_transactions_contact_idx ON public.financial_transactions (entity_id, contact_id);
CREATE INDEX financial_transactions_category_idx ON public.financial_transactions (entity_id, category_id);
CREATE INDEX financial_transactions_status_idx ON public.financial_transactions (entity_id, classification_status, accounting_status);

CREATE TABLE public.financial_splits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
  financial_transaction_id uuid NOT NULL,
  category_id uuid NOT NULL,
  contact_id uuid,
  reference text,
  amount numeric(18,2) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (entity_id, financial_transaction_id) REFERENCES public.financial_transactions (entity_id, id) ON DELETE CASCADE,
  FOREIGN KEY (entity_id, category_id) REFERENCES public.financial_categories (entity_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (entity_id, contact_id) REFERENCES public.contacts (entity_id, id) ON DELETE RESTRICT
);
CREATE INDEX financial_splits_txn_idx ON public.financial_splits (entity_id, financial_transaction_id);
CREATE INDEX financial_splits_category_idx ON public.financial_splits (entity_id, category_id);
CREATE INDEX financial_splits_contact_idx ON public.financial_splits (entity_id, contact_id);

CREATE TABLE public.classification_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
  name text NOT NULL,
  priority integer NOT NULL DEFAULT 100,
  is_active boolean NOT NULL DEFAULT true,
  match_type text NOT NULL DEFAULT 'contains' CHECK (match_type IN ('contains','starts_with','equals')),
  pattern text,
  institution_name text,
  bank_account_id uuid,
  direction text CHECK (direction IN ('in','out')),
  min_amount numeric(18,2),
  max_amount numeric(18,2),
  match_contact_id uuid,
  set_contact_id uuid,
  set_category_id uuid,
  set_reference text,
  apply_retroactively boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (entity_id, bank_account_id) REFERENCES public.bank_accounts (entity_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (entity_id, match_contact_id) REFERENCES public.contacts (entity_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (entity_id, set_contact_id) REFERENCES public.contacts (entity_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (entity_id, set_category_id) REFERENCES public.financial_categories (entity_id, id) ON DELETE RESTRICT
);
CREATE INDEX classification_rules_entity_idx ON public.classification_rules (entity_id, priority);
CREATE INDEX classification_rules_bank_idx ON public.classification_rules (entity_id, bank_account_id);
CREATE INDEX classification_rules_mcontact_idx ON public.classification_rules (entity_id, match_contact_id);
CREATE INDEX classification_rules_scontact_idx ON public.classification_rules (entity_id, set_contact_id);
CREATE INDEX classification_rules_scategory_idx ON public.classification_rules (entity_id, set_category_id);

CREATE TABLE public.accounting_periods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
  start_date date NOT NULL,
  end_date date NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','review','closed')),
  closed_at timestamptz,
  closed_by uuid,
  reopen_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date >= start_date),
  UNIQUE (entity_id, start_date)
);

CREATE TABLE public.journal_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
  entry_date date NOT NULL,
  description text NOT NULL CHECK (length(btrim(description)) > 0),
  origin text NOT NULL DEFAULT 'manual' CHECK (origin IN ('manual','financial','transfer','opening','closing','adjustment','reversal')),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted','reversed')),
  idempotency_key text,
  reversal_of uuid,
  created_by uuid NOT NULL DEFAULT auth.uid(),
  posted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entity_id, id),
  UNIQUE (entity_id, idempotency_key),
  FOREIGN KEY (entity_id, reversal_of) REFERENCES public.journal_entries (entity_id, id) ON DELETE RESTRICT
);
CREATE INDEX journal_entries_date_idx ON public.journal_entries (entity_id, entry_date);
CREATE INDEX journal_entries_reversal_idx ON public.journal_entries (entity_id, reversal_of);

CREATE TABLE public.journal_entry_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
  entry_id uuid NOT NULL,
  line_no integer NOT NULL DEFAULT 1,
  account_id uuid NOT NULL,
  debit numeric(18,2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit numeric(18,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  memo text,
  contact_id uuid,
  currency char(3),
  original_amount numeric(18,2),
  exchange_rate numeric(18,8),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entity_id, id),
  CHECK ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0)),
  FOREIGN KEY (entity_id, entry_id) REFERENCES public.journal_entries (entity_id, id) ON DELETE CASCADE,
  FOREIGN KEY (entity_id, account_id) REFERENCES public.chart_of_accounts (entity_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (entity_id, contact_id) REFERENCES public.contacts (entity_id, id) ON DELETE RESTRICT
);
CREATE INDEX journal_entry_lines_entry_idx ON public.journal_entry_lines (entity_id, entry_id);
CREATE INDEX journal_entry_lines_account_idx ON public.journal_entry_lines (entity_id, account_id);
CREATE INDEX journal_entry_lines_contact_idx ON public.journal_entry_lines (entity_id, contact_id);

CREATE TABLE public.financial_journal_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
  financial_transaction_id uuid NOT NULL,
  journal_entry_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (financial_transaction_id, journal_entry_id),
  FOREIGN KEY (entity_id, financial_transaction_id) REFERENCES public.financial_transactions (entity_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (entity_id, journal_entry_id) REFERENCES public.journal_entries (entity_id, id) ON DELETE CASCADE
);
CREATE INDEX financial_journal_links_txn_idx ON public.financial_journal_links (entity_id, financial_transaction_id);
CREATE INDEX financial_journal_links_entry_idx ON public.financial_journal_links (entity_id, journal_entry_id);

CREATE TABLE public.transfer_matches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
  outgoing_transaction_id uuid NOT NULL,
  incoming_transaction_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'suggested' CHECK (status IN ('suggested','confirmed','rejected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (outgoing_transaction_id <> incoming_transaction_id),
  FOREIGN KEY (entity_id, outgoing_transaction_id) REFERENCES public.financial_transactions (entity_id, id) ON DELETE CASCADE,
  FOREIGN KEY (entity_id, incoming_transaction_id) REFERENCES public.financial_transactions (entity_id, id) ON DELETE CASCADE
);
CREATE INDEX transfer_matches_out_idx ON public.transfer_matches (entity_id, outgoing_transaction_id);
CREATE INDEX transfer_matches_in_idx ON public.transfer_matches (entity_id, incoming_transaction_id);

CREATE TABLE public.reconciliations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
  account_id uuid NOT NULL,
  bank_account_id uuid,
  period_start date NOT NULL,
  period_end date NOT NULL,
  statement_balance numeric(18,2),
  ledger_balance numeric(18,2),
  difference numeric(18,2),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','reconciled','divergent')),
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entity_id, id),
  CHECK (period_end >= period_start),
  FOREIGN KEY (entity_id, account_id) REFERENCES public.chart_of_accounts (entity_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (entity_id, bank_account_id) REFERENCES public.bank_accounts (entity_id, id) ON DELETE RESTRICT
);
CREATE INDEX reconciliations_account_idx ON public.reconciliations (entity_id, account_id);
CREATE INDEX reconciliations_bank_idx ON public.reconciliations (entity_id, bank_account_id);

CREATE TABLE public.reconciliation_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
  reconciliation_id uuid NOT NULL,
  journal_entry_line_id uuid,
  bank_transaction_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (journal_entry_line_id IS NOT NULL OR bank_transaction_id IS NOT NULL),
  FOREIGN KEY (entity_id, reconciliation_id) REFERENCES public.reconciliations (entity_id, id) ON DELETE CASCADE,
  FOREIGN KEY (entity_id, journal_entry_line_id) REFERENCES public.journal_entry_lines (entity_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (entity_id, bank_transaction_id) REFERENCES public.bank_transactions (entity_id, id) ON DELETE RESTRICT
);
CREATE INDEX reconciliation_items_rec_idx ON public.reconciliation_items (entity_id, reconciliation_id);
CREATE INDEX reconciliation_items_line_idx ON public.reconciliation_items (entity_id, journal_entry_line_id);
CREATE INDEX reconciliation_items_txn_idx ON public.reconciliation_items (entity_id, bank_transaction_id);

CREATE TABLE public.attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
  storage_path text NOT NULL,
  file_name text NOT NULL,
  mime_type text,
  size_bytes bigint,
  financial_transaction_id uuid,
  journal_entry_id uuid,
  uploaded_by uuid NOT NULL DEFAULT auth.uid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (entity_id, financial_transaction_id) REFERENCES public.financial_transactions (entity_id, id) ON DELETE CASCADE,
  FOREIGN KEY (entity_id, journal_entry_id) REFERENCES public.journal_entries (entity_id, id) ON DELETE CASCADE
);
CREATE INDEX attachments_txn_idx ON public.attachments (entity_id, financial_transaction_id);
CREATE INDEX attachments_entry_idx ON public.attachments (entity_id, journal_entry_id);

CREATE TABLE public.exchange_rates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_id uuid NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
  currency char(3) NOT NULL,
  rate_date date NOT NULL,
  rate numeric(18,8) NOT NULL CHECK (rate > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entity_id, currency, rate_date)
);

CREATE TABLE public.audit_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entity_id uuid NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
  table_name text NOT NULL,
  record_id uuid,
  action text NOT NULL CHECK (action IN ('insert','update','delete')),
  old_values jsonb,
  new_values jsonb,
  user_id uuid,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_entity_idx ON public.audit_logs (entity_id, created_at DESC);
CREATE INDEX audit_logs_record_idx ON public.audit_logs (entity_id, table_name, record_id);

CREATE TABLE public.user_settings (
  user_id uuid PRIMARY KEY,
  active_entity_id uuid REFERENCES public.entities(id) ON DELETE SET NULL,
  theme text NOT NULL DEFAULT 'light' CHECK (theme IN ('light','dark','system')),
  preferences jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX user_settings_entity_idx ON public.user_settings (active_entity_id);

CREATE OR REPLACE FUNCTION public.set_updated_at() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['chart_of_accounts','financial_categories','contacts','bank_accounts','import_batches','imported_files',
    'bank_transactions','transaction_sources','financial_transactions','financial_splits','classification_rules','accounting_periods',
    'journal_entries','journal_entry_lines','financial_journal_links','transfer_matches','reconciliations','reconciliation_items',
    'attachments','exchange_rates']
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO authenticated', t);
    EXECUTE format('GRANT ALL ON public.%I TO service_role', t);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY "members read" ON public.%I FOR SELECT TO authenticated USING (public.is_entity_member(entity_id, ''viewer''))', t);
    EXECUTE format('CREATE POLICY "editors insert" ON public.%I FOR INSERT TO authenticated WITH CHECK (public.is_entity_member(entity_id, ''editor''))', t);
    EXECUTE format('CREATE POLICY "editors update" ON public.%I FOR UPDATE TO authenticated USING (public.is_entity_member(entity_id, ''editor'')) WITH CHECK (public.is_entity_member(entity_id, ''editor''))', t);
    EXECUTE format('CREATE POLICY "editors delete" ON public.%I FOR DELETE TO authenticated USING (public.is_entity_member(entity_id, ''editor''))', t);
    EXECUTE format('CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.set_updated_at()', t);
  END LOOP;
END $$;

GRANT SELECT, UPDATE ON public.entities TO authenticated;
GRANT ALL ON public.entities TO service_role;
ALTER TABLE public.entities ENABLE ROW LEVEL SECURITY;
CREATE POLICY "members read entity" ON public.entities FOR SELECT TO authenticated USING (public.is_entity_member(id, 'viewer'));
CREATE POLICY "admins update entity" ON public.entities FOR UPDATE TO authenticated USING (public.is_entity_member(id, 'admin')) WITH CHECK (public.is_entity_member(id, 'admin'));
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.entities FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

GRANT SELECT, INSERT, UPDATE, DELETE ON public.entity_members TO authenticated;
GRANT ALL ON public.entity_members TO service_role;
ALTER TABLE public.entity_members ENABLE ROW LEVEL SECURITY;
CREATE POLICY "members read members" ON public.entity_members FOR SELECT TO authenticated USING (public.is_entity_member(entity_id, 'viewer'));
CREATE POLICY "owners insert members" ON public.entity_members FOR INSERT TO authenticated WITH CHECK (public.is_entity_member(entity_id, 'owner'));
CREATE POLICY "owners update members" ON public.entity_members FOR UPDATE TO authenticated USING (public.is_entity_member(entity_id, 'owner')) WITH CHECK (public.is_entity_member(entity_id, 'owner'));
CREATE POLICY "owners delete members" ON public.entity_members FOR DELETE TO authenticated USING (public.is_entity_member(entity_id, 'owner'));
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.entity_members FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

GRANT SELECT ON public.audit_logs TO authenticated;
GRANT ALL ON public.audit_logs TO service_role;
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
CREATE POLICY "members read audit" ON public.audit_logs FOR SELECT TO authenticated USING (public.is_entity_member(entity_id, 'viewer'));

GRANT SELECT, INSERT, UPDATE ON public.user_settings TO authenticated;
GRANT ALL ON public.user_settings TO service_role;
ALTER TABLE public.user_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY "own settings read" ON public.user_settings FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY "own settings insert" ON public.user_settings FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid() AND (active_entity_id IS NULL OR public.is_entity_member(active_entity_id, 'viewer')));
CREATE POLICY "own settings update" ON public.user_settings FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid() AND (active_entity_id IS NULL OR public.is_entity_member(active_entity_id, 'viewer')));
CREATE TRIGGER set_updated_at BEFORE UPDATE ON public.user_settings FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE FUNCTION public.bootstrap_entity(_name text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE _uid uuid := auth.uid(); _id uuid;
BEGIN
  IF _uid IS NULL THEN RAISE EXCEPTION 'Não autenticado' USING ERRCODE = '42501'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(_uid::text, 0));
  SELECT m.entity_id INTO _id FROM public.entity_members m WHERE m.user_id = _uid ORDER BY m.created_at LIMIT 1;
  IF _id IS NULL THEN
    INSERT INTO public.entities (name, created_by) VALUES (coalesce(nullif(btrim(_name), ''), 'Minha entidade'), _uid) RETURNING id INTO _id;
    INSERT INTO public.entity_members (entity_id, user_id, role) VALUES (_id, _uid, 'owner');
  END IF;
  INSERT INTO public.user_settings (user_id, active_entity_id) VALUES (_uid, _id)
    ON CONFLICT (user_id) DO UPDATE SET active_entity_id = coalesce(public.user_settings.active_entity_id, EXCLUDED.active_entity_id);
  RETURN _id;
END $$;
REVOKE EXECUTE ON FUNCTION public.bootstrap_entity(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bootstrap_entity(text) TO authenticated;

CREATE OR REPLACE FUNCTION public.create_entity(_name text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE _uid uuid := auth.uid(); _id uuid;
BEGIN
  IF _uid IS NULL THEN RAISE EXCEPTION 'Não autenticado' USING ERRCODE = '42501'; END IF;
  IF length(btrim(coalesce(_name, ''))) = 0 THEN RAISE EXCEPTION 'Informe o nome da entidade'; END IF;
  INSERT INTO public.entities (name, created_by) VALUES (btrim(_name), _uid) RETURNING id INTO _id;
  INSERT INTO public.entity_members (entity_id, user_id, role) VALUES (_id, _uid, 'owner');
  RETURN _id;
END $$;
REVOKE EXECUTE ON FUNCTION public.create_entity(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_entity(text) TO authenticated;

CREATE OR REPLACE FUNCTION public.audit_row() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE _old jsonb; _new jsonb; _entity uuid; _rec uuid;
BEGIN
  IF TG_OP <> 'INSERT' THEN _old := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN _new := to_jsonb(NEW); END IF;
  IF TG_OP = 'UPDATE' AND (_old - 'updated_at') = (_new - 'updated_at') THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'entities' THEN _entity := (coalesce(_new, _old)->>'id')::uuid;
  ELSE _entity := (coalesce(_new, _old)->>'entity_id')::uuid; END IF;
  _rec := (coalesce(_new, _old)->>'id')::uuid;
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM public.entities e WHERE e.id = _entity) THEN RETURN OLD; END IF;
  INSERT INTO public.audit_logs (entity_id, table_name, record_id, action, old_values, new_values, user_id, reason)
  VALUES (_entity, TG_TABLE_NAME, _rec, lower(TG_OP), _old, _new, auth.uid(), nullif(current_setting('app.audit_reason', true), ''));
  RETURN coalesce(NEW, OLD);
END $$;
REVOKE EXECUTE ON FUNCTION public.audit_row() FROM PUBLIC, anon, authenticated;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['entities','entity_members','chart_of_accounts','bank_accounts','contacts','financial_categories',
    'classification_rules','financial_transactions','financial_splits','journal_entries','journal_entry_lines','accounting_periods','reconciliations']
  LOOP
    EXECUTE format('CREATE TRIGGER audit_row AFTER INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.audit_row()', t);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.chart_of_accounts_validate() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE _ptype text;
BEGIN
  IF NEW.parent_id IS NOT NULL THEN
    SELECT account_type INTO _ptype FROM public.chart_of_accounts WHERE id = NEW.parent_id AND entity_id = NEW.entity_id;
    IF _ptype IS NULL THEN RAISE EXCEPTION 'Conta superior não encontrada nesta entidade'; END IF;
    IF _ptype <> 'synthetic' THEN RAISE EXCEPTION 'A conta superior deve ser sintética'; END IF;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.account_type = 'synthetic' AND OLD.account_type = 'analytic' THEN
      IF EXISTS (SELECT 1 FROM public.journal_entry_lines l WHERE l.account_id = NEW.id) THEN
        RAISE EXCEPTION 'Conta com lançamentos não pode se tornar sintética'; END IF;
      IF EXISTS (SELECT 1 FROM public.bank_accounts b WHERE b.ledger_account_id = NEW.id)
         OR EXISTS (SELECT 1 FROM public.financial_categories c WHERE c.ledger_account_id = NEW.id) THEN
        RAISE EXCEPTION 'Conta vinculada a conta bancária ou categoria não pode se tornar sintética'; END IF;
    END IF;
    IF NEW.account_type = 'analytic' AND OLD.account_type = 'synthetic'
       AND EXISTS (SELECT 1 FROM public.chart_of_accounts c WHERE c.parent_id = NEW.id) THEN
      RAISE EXCEPTION 'Conta com contas subordinadas não pode se tornar analítica'; END IF;
    IF NEW.code <> OLD.code AND EXISTS (SELECT 1 FROM public.journal_entry_lines l WHERE l.account_id = NEW.id) THEN
      RAISE EXCEPTION 'O código de uma conta com lançamentos não pode ser alterado'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER chart_of_accounts_validate BEFORE INSERT OR UPDATE ON public.chart_of_accounts
  FOR EACH ROW EXECUTE FUNCTION public.chart_of_accounts_validate();

CREATE OR REPLACE FUNCTION public.require_analytic_account() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE _type text;
BEGIN
  SELECT account_type INTO _type FROM public.chart_of_accounts WHERE id = NEW.ledger_account_id AND entity_id = NEW.entity_id;
  IF _type IS DISTINCT FROM 'analytic' THEN RAISE EXCEPTION 'A conta contábil vinculada deve ser analítica'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER require_analytic_account BEFORE INSERT OR UPDATE OF ledger_account_id ON public.bank_accounts
  FOR EACH ROW EXECUTE FUNCTION public.require_analytic_account();
CREATE TRIGGER require_analytic_account BEFORE INSERT OR UPDATE OF ledger_account_id ON public.financial_categories
  FOR EACH ROW EXECUTE FUNCTION public.require_analytic_account();

CREATE OR REPLACE FUNCTION public.import_chart_of_accounts(_entity uuid, _accounts jsonb)
RETURNS integer LANGUAGE plpgsql SET search_path = public AS $$
DECLARE _n integer; _missing text;
BEGIN
  IF NOT public.is_entity_member(_entity, 'editor') THEN RAISE EXCEPTION 'Sem permissão nesta entidade' USING ERRCODE = '42501'; END IF;
  IF jsonb_typeof(_accounts) <> 'array' OR jsonb_array_length(_accounts) = 0 THEN RAISE EXCEPTION 'Nenhuma conta informada'; END IF;

  INSERT INTO public.chart_of_accounts (entity_id, code, description, account_type, level, nature, currency)
  SELECT _entity, btrim(a->>'code'), btrim(a->>'description'), a->>'account_type', (a->>'level')::smallint, (a->>'nature')::smallint,
         nullif(upper(btrim(coalesce(a->>'currency',''))), '')
  FROM jsonb_array_elements(_accounts) a;
  GET DIAGNOSTICS _n = ROW_COUNT;

  SELECT string_agg(btrim(a->>'code'), ', ') INTO _missing
  FROM jsonb_array_elements(_accounts) a
  WHERE nullif(btrim(coalesce(a->>'parent_code','')), '') IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.chart_of_accounts p WHERE p.entity_id = _entity AND p.code = btrim(a->>'parent_code'));
  IF _missing IS NOT NULL THEN RAISE EXCEPTION 'Conta superior inexistente para: %', _missing; END IF;

  UPDATE public.chart_of_accounts c SET parent_id = p.id
  FROM jsonb_array_elements(_accounts) a
  JOIN public.chart_of_accounts p ON p.entity_id = _entity AND p.code = btrim(a->>'parent_code')
  WHERE c.entity_id = _entity AND c.code = btrim(a->>'code');
  RETURN _n;
END $$;
REVOKE EXECUTE ON FUNCTION public.import_chart_of_accounts(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.import_chart_of_accounts(uuid, jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.assert_period_open(_entity uuid, _date date) RETURNS void LANGUAGE plpgsql STABLE SET search_path = public AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.accounting_periods p WHERE p.entity_id = _entity AND p.status = 'closed' AND _date BETWEEN p.start_date AND p.end_date) THEN
    RAISE EXCEPTION 'O período contábil de % está encerrado', to_char(_date, 'DD/MM/YYYY');
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.journal_entries_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE _d numeric(18,2); _c numeric(18,2); _n integer;
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.assert_period_open(OLD.entity_id, OLD.entry_date);
    IF OLD.status <> 'draft' AND EXISTS (SELECT 1 FROM public.entities e WHERE e.id = OLD.entity_id) THEN
      RAISE EXCEPTION 'Lançamento confirmado não pode ser excluído; faça o estorno'; END IF;
    RETURN OLD;
  END IF;
  PERFORM public.assert_period_open(NEW.entity_id, NEW.entry_date);
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN RAISE EXCEPTION 'Um lançamento nasce como rascunho e é confirmado depois de receber as partidas'; END IF;
    RETURN NEW;
  END IF;
  PERFORM public.assert_period_open(OLD.entity_id, OLD.entry_date);
  IF OLD.status = 'posted' AND NEW.status = 'posted'
     AND (NEW.entry_date <> OLD.entry_date OR NEW.entity_id <> OLD.entity_id OR NEW.origin <> OLD.origin) THEN
    RAISE EXCEPTION 'Reabra o lançamento antes de alterá-lo'; END IF;
  IF OLD.status = 'reversed' AND NEW.status <> 'reversed' THEN RAISE EXCEPTION 'Lançamento estornado não pode ser reaberto'; END IF;
  IF NEW.status = 'posted' AND OLD.status <> 'posted' THEN
    SELECT coalesce(sum(debit),0), coalesce(sum(credit),0), count(*) INTO _d, _c, _n FROM public.journal_entry_lines WHERE entry_id = NEW.id;
    IF _n < 2 THEN RAISE EXCEPTION 'O lançamento precisa de ao menos duas partidas'; END IF;
    IF _d <> _c THEN RAISE EXCEPTION 'Lançamento desequilibrado: débitos % e créditos %', _d, _c; END IF;
    NEW.posted_at := now();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER journal_entries_guard BEFORE INSERT OR UPDATE OR DELETE ON public.journal_entries
  FOR EACH ROW EXECUTE FUNCTION public.journal_entries_guard();

CREATE OR REPLACE FUNCTION public.journal_entry_lines_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE _status text; _date date; _type text; _active boolean; _entry uuid; _entity uuid;
BEGIN
  _entry := CASE WHEN TG_OP = 'DELETE' THEN OLD.entry_id ELSE NEW.entry_id END;
  _entity := CASE WHEN TG_OP = 'DELETE' THEN OLD.entity_id ELSE NEW.entity_id END;
  SELECT status, entry_date INTO _status, _date FROM public.journal_entries WHERE id = _entry;
  IF _status IS NULL THEN RETURN coalesce(NEW, OLD); END IF;
  PERFORM public.assert_period_open(_entity, _date);
  IF _status <> 'draft' THEN RAISE EXCEPTION 'As partidas só podem ser alteradas enquanto o lançamento é rascunho'; END IF;
  IF TG_OP <> 'DELETE' THEN
    SELECT account_type, is_active INTO _type, _active FROM public.chart_of_accounts WHERE id = NEW.account_id AND entity_id = NEW.entity_id;
    IF _type IS DISTINCT FROM 'analytic' THEN RAISE EXCEPTION 'Apenas contas analíticas podem receber lançamentos'; END IF;
    IF NOT _active THEN RAISE EXCEPTION 'Conta inativa não pode receber lançamentos'; END IF;
  END IF;
  RETURN coalesce(NEW, OLD);
END $$;
CREATE TRIGGER journal_entry_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON public.journal_entry_lines
  FOR EACH ROW EXECUTE FUNCTION public.journal_entry_lines_guard();

CREATE OR REPLACE FUNCTION public.accounting_periods_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status = 'closed' AND NEW.status <> 'closed' THEN
    IF NOT public.is_entity_member(NEW.entity_id, 'admin') THEN RAISE EXCEPTION 'Apenas administradores podem reabrir um período' USING ERRCODE = '42501'; END IF;
    IF length(btrim(coalesce(NEW.reopen_reason, ''))) = 0 THEN RAISE EXCEPTION 'Informe a justificativa da reabertura'; END IF;
    NEW.closed_at := NULL; NEW.closed_by := NULL;
  END IF;
  IF NEW.status = 'closed' AND (TG_OP = 'INSERT' OR OLD.status <> 'closed') THEN
    NEW.closed_at := now(); NEW.closed_by := auth.uid();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER accounting_periods_guard BEFORE INSERT OR UPDATE ON public.accounting_periods
  FOR EACH ROW EXECUTE FUNCTION public.accounting_periods_guard();

CREATE OR REPLACE FUNCTION public.post_journal_entry(_entity uuid, _entry_date date, _description text, _lines jsonb,
  _origin text DEFAULT 'manual', _idempotency_key text DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SET search_path = public AS $$
DECLARE _id uuid;
BEGIN
  IF NOT public.is_entity_member(_entity, 'editor') THEN RAISE EXCEPTION 'Sem permissão nesta entidade' USING ERRCODE = '42501'; END IF;
  IF _idempotency_key IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(_entity::text || ':' || _idempotency_key, 0));
    SELECT id INTO _id FROM public.journal_entries WHERE entity_id = _entity AND idempotency_key = _idempotency_key;
    IF _id IS NOT NULL THEN RETURN _id; END IF;
  END IF;
  IF jsonb_typeof(_lines) <> 'array' THEN RAISE EXCEPTION 'Partidas inválidas'; END IF;
  INSERT INTO public.journal_entries (entity_id, entry_date, description, origin, idempotency_key)
  VALUES (_entity, _entry_date, _description, _origin, _idempotency_key) RETURNING id INTO _id;
  INSERT INTO public.journal_entry_lines (entity_id, entry_id, line_no, account_id, debit, credit, memo, contact_id)
  SELECT _entity, _id, ord::integer, (l->>'account_id')::uuid, coalesce((l->>'debit')::numeric(18,2), 0), coalesce((l->>'credit')::numeric(18,2), 0),
         l->>'memo', nullif(l->>'contact_id', '')::uuid
  FROM jsonb_array_elements(_lines) WITH ORDINALITY AS x(l, ord);
  UPDATE public.journal_entries SET status = 'posted' WHERE id = _id;
  RETURN _id;
END $$;
REVOKE EXECUTE ON FUNCTION public.post_journal_entry(uuid, date, text, jsonb, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.post_journal_entry(uuid, date, text, jsonb, text, text) TO authenticated;