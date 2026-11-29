import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const pgliteModule = process.env.PGLITE_MODULE || '@electric-sql/pglite';
const { PGlite } = await import(pgliteModule);
const migration = readFileSync(
  new URL('../supabase/applied-manually/20261129120000_finance_available_funds_pos_refunds.sql', import.meta.url),
  'utf8',
);

const db = new PGlite();

const scalar = async (sql, params = []) => {
  const result = await db.query(sql, params);
  return result.rows[0];
};

await db.exec(`
  CREATE ROLE anon;
  CREATE ROLE authenticated;

  CREATE TABLE public.user_profiles (
    id UUID PRIMARY KEY,
    role TEXT NOT NULL,
    is_active BOOLEAN NOT NULL
  );

  CREATE TABLE public.branches (
    id UUID PRIMARY KEY,
    code TEXT NOT NULL,
    name TEXT NOT NULL
  );

  CREATE TABLE public.finance_month_opening_balances (
    id UUID PRIMARY KEY,
    month_start DATE NOT NULL UNIQUE,
    amount_mxn NUMERIC NOT NULL,
    cutoff_business_date DATE NOT NULL,
    notes TEXT
  );

  CREATE TABLE public.finance_opening_day_movement_decisions (
    opening_balance_id UUID NOT NULL,
    source_type TEXT NOT NULL,
    source_id UUID NOT NULL,
    position TEXT NOT NULL,
    UNIQUE (opening_balance_id, source_type, source_id)
  );

  CREATE TABLE public.sales (
    id UUID PRIMARY KEY,
    branch_id UUID REFERENCES public.branches(id),
    total NUMERIC NOT NULL,
    payment_method TEXT NOT NULL,
    cash_amount NUMERIC DEFAULT 0,
    card_amount NUMERIC DEFAULT 0,
    transfer_amount NUMERIC DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL,
    sale_origin TEXT,
    is_refunded BOOLEAN NOT NULL DEFAULT false,
    refunded_at TIMESTAMPTZ
  );

  CREATE TABLE public.refunds_log (
    id UUID PRIMARY KEY,
    sale_id UUID NOT NULL REFERENCES public.sales(id),
    amount NUMERIC NOT NULL,
    created_at TIMESTAMPTZ
  );

  CREATE TABLE public.expenses (
    id UUID PRIMARY KEY,
    expense_date DATE NOT NULL,
    amount_mxn NUMERIC NOT NULL
  );

  -- A cash withdrawal is custody evidence. The available-funds RPC does not
  -- count it as a second economic event for a refund already in refunds_log.
  CREATE TABLE public.cash_withdrawals (
    id UUID PRIMARY KEY,
    sale_id UUID REFERENCES public.sales(id),
    amount NUMERIC NOT NULL,
    created_at TIMESTAMPTZ NOT NULL
  );

  CREATE OR REPLACE FUNCTION public.finance_has_available_funds_access()
  RETURNS BOOLEAN LANGUAGE sql STABLE AS $$ SELECT true $$;

  CREATE OR REPLACE FUNCTION public.finance_is_after_opening(
    p_opening_id UUID,
    p_cutoff_business_date DATE,
    p_movement_business_date DATE,
    p_source_type TEXT,
    p_source_id UUID
  ) RETURNS BOOLEAN
  LANGUAGE plpgsql STABLE
  AS $$
  DECLARE
    v_position TEXT;
  BEGIN
    IF p_movement_business_date > p_cutoff_business_date THEN RETURN true; END IF;
    IF p_movement_business_date < p_cutoff_business_date THEN RETURN false; END IF;
    SELECT decision.position INTO v_position
    FROM public.finance_opening_day_movement_decisions decision
    WHERE decision.opening_balance_id = p_opening_id
      AND decision.source_type = p_source_type
      AND decision.source_id = p_source_id;
    IF v_position = 'AFTER_OPENING' THEN RETURN true; END IF;
    IF v_position = 'BEFORE_OPENING' THEN RETURN false; END IF;
    RETURN NULL;
  END;
  $$;

  CREATE OR REPLACE FUNCTION public.finance_month_available_funds(p_month_start DATE)
  RETURNS JSONB
  LANGUAGE plpgsql
  AS $$
  DECLARE
    v_opening_id UUID;
    v_cutoff_date DATE;
    v_month_end DATE := (p_month_start + INTERVAL '1 month')::DATE;
    v_opening_amount NUMERIC := 0;
    v_pos NUMERIC := 0;
    v_b2b NUMERIC := 0;
    v_expenses NUMERIC := 0;
    v_card_payments NUMERIC := 0;
    v_refund_count INTEGER := 0;
    v_refund_amount NUMERIC := 0;
    v_known NUMERIC;
  BEGIN
    SELECT opening.id, opening.cutoff_business_date, opening.amount_mxn
    INTO v_opening_id, v_cutoff_date, v_opening_amount
    FROM public.finance_month_opening_balances opening
    WHERE opening.month_start = p_month_start;

    IF NOT FOUND THEN
      RETURN jsonb_build_object(
        'status', 'MISSING_OPENING', 'is_exact', false,
        'opening_balance', NULL, 'known_available_mxn', NULL,
        'inflows', jsonb_build_object('pos_collections_mxn', 0, 'b2b_collections_mxn', 0),
        'outflows', jsonb_build_object('immediate_expenses_mxn', 0, 'credit_card_payments_mxn', 0),
        'informational', jsonb_build_object('credit_purchases_mxn', 0),
        'limitations', '{}'::JSONB, 'ambiguous_movements', '[]'::JSONB,
        'opening_day_pos', jsonb_build_object('count', 0, 'sales', '[]'::JSONB)
      );
    END IF;

    SELECT COALESCE(SUM(sale.total), 0)
    INTO v_pos
    FROM public.sales sale
    WHERE lower(COALESCE(sale.sale_origin, 'pos')) = 'pos'
      AND (sale.created_at AT TIME ZONE 'America/Mexico_City')::DATE < v_month_end
      AND public.finance_is_after_opening(
        v_opening_id, v_cutoff_date,
        (sale.created_at AT TIME ZONE 'America/Mexico_City')::DATE,
        'POS_SALE', sale.id
      ) IS TRUE;

    SELECT COALESCE(SUM(expense.amount_mxn), 0)
    INTO v_expenses
    FROM public.expenses expense
    WHERE expense.expense_date < v_month_end
      AND expense.expense_date > v_cutoff_date;

    SELECT COUNT(*), COALESCE(SUM(sale.total), 0)
    INTO v_refund_count, v_refund_amount
    FROM public.sales sale
    WHERE sale.is_refunded
      AND sale.refunded_at IS NOT NULL
      AND (sale.refunded_at AT TIME ZONE 'America/Mexico_City')::DATE < v_month_end
      AND public.finance_is_after_opening(
        v_opening_id, v_cutoff_date,
        (sale.refunded_at AT TIME ZONE 'America/Mexico_City')::DATE,
        'POS_REFUND', sale.id
      ) IS TRUE;

    v_known := round((v_opening_amount + v_pos + v_b2b - v_expenses - v_card_payments)::NUMERIC, 2);
    RETURN jsonb_build_object(
      'status', 'INCOMPLETE', 'is_exact', false,
      'opening_balance', jsonb_build_object(
        'id', v_opening_id, 'amount_mxn', v_opening_amount,
        'cutoff_business_date', v_cutoff_date, 'notes', NULL
      ),
      'inflows', jsonb_build_object('pos_collections_mxn', v_pos, 'b2b_collections_mxn', v_b2b),
      'outflows', jsonb_build_object(
        'immediate_expenses_mxn', v_expenses,
        'credit_card_payments_mxn', v_card_payments
      ),
      'informational', jsonb_build_object('credit_purchases_mxn', 0),
      'known_available_mxn', v_known, 'available_mxn', NULL,
      'limitations', jsonb_build_object(
        'ambiguous_cutoff_movements', jsonb_build_object('count', 0, 'amount_mxn', 0),
        'pending_expenses', jsonb_build_object('count', 0, 'amount_mxn', 0),
        'refunded_pos_sales', jsonb_build_object('count', v_refund_count, 'amount_mxn', v_refund_amount),
        'order_sales', jsonb_build_object('count', 0, 'amount_mxn', 0),
        'delivery_sales', jsonb_build_object('count', 0, 'amount_mxn', 0),
        'unsupported_pos_payments', jsonb_build_object('count', 0, 'amount_mxn', 0)
      ),
      'ambiguous_movements', '[]'::JSONB,
      'opening_day_pos', jsonb_build_object(
        'default_position', NULL, 'count', 0, 'amount_mxn', 0,
        'exception_count', 0, 'sales', '[]'::JSONB
      )
    );
  END;
  $$;

  CREATE OR REPLACE FUNCTION public.finance_month_available_funds_v2(p_month_start DATE)
  RETURNS JSONB LANGUAGE sql AS $$
    SELECT public.finance_month_available_funds(p_month_start)
  $$;

  INSERT INTO public.user_profiles VALUES
    ('00000000-0000-0000-0000-000000000001', 'admin', true);
  INSERT INTO public.branches VALUES
    ('a4ce8e5f-6bfa-4f1a-8d96-8f1a7ce00101', 'chipitlan_01', 'Chipitlán 01'),
    ('e7d54d51-57b3-4aae-9cf5-09aa7ce00202', 'aurrera_la_luna_02', 'Aurrera La Luna 02');
`);

const uuid = number => `10000000-0000-0000-0000-${String(number).padStart(12, '0')}`;
const chipitlanId = 'a4ce8e5f-6bfa-4f1a-8d96-8f1a7ce00101';
const aurreraId = 'e7d54d51-57b3-4aae-9cf5-09aa7ce00202';

await db.exec(`
  INSERT INTO public.finance_month_opening_balances VALUES
    ('20000000-0000-0000-0000-000000000001', DATE '2026-11-01', 0, DATE '2026-11-01', 'audited fixture'),
    ('20000000-0000-0000-0000-000000000002', DATE '2027-03-01', 0, DATE '2027-03-01', 'void fixture'),
    ('20000000-0000-0000-0000-000000000003', DATE '2027-02-01', 1000, DATE '2027-02-01', 'cross-cutoff fixture');

  INSERT INTO public.sales (
    id, branch_id, total, payment_method, cash_amount, created_at,
    sale_origin, is_refunded, refunded_at
  ) VALUES
    ('${uuid(1)}', '${chipitlanId}', 100, 'CASH', 100, TIMESTAMPTZ '2026-11-02 10:00:00-06', 'pos', true, TIMESTAMPTZ '2026-11-03 10:00:00-06'),
    ('${uuid(2)}', '${chipitlanId}', 100, 'CASH', 100, TIMESTAMPTZ '2026-11-02 10:01:00-06', 'pos', true, TIMESTAMPTZ '2026-11-03 10:01:00-06'),
    ('${uuid(3)}', '${chipitlanId}', 100, 'CASH', 100, TIMESTAMPTZ '2026-11-02 10:02:00-06', 'pos', true, TIMESTAMPTZ '2026-11-03 10:02:00-06'),
    ('${uuid(4)}', '${chipitlanId}', 110, 'CASH', 110, TIMESTAMPTZ '2026-11-02 10:03:00-06', 'pos', true, TIMESTAMPTZ '2026-11-03 10:03:00-06'),
    ('${uuid(5)}', '${aurreraId}', 100, 'CASH', 100, TIMESTAMPTZ '2026-11-02 11:00:00-06', 'pos', true, TIMESTAMPTZ '2026-11-03 11:00:00-06'),
    ('${uuid(6)}', '${aurreraId}', 125, 'CASH', 125, TIMESTAMPTZ '2026-11-02 11:01:00-06', 'pos', true, TIMESTAMPTZ '2026-11-03 11:01:00-06'),
    ('${uuid(7)}', '${aurreraId}', 130, 'CASH', 130, TIMESTAMPTZ '2026-11-02 11:02:00-06', 'pos', true, TIMESTAMPTZ '2026-11-03 11:02:00-06'),
    ('${uuid(8)}', '${chipitlanId}', 36624, 'CASH', 36624, TIMESTAMPTZ '2026-11-04 10:00:00-06', 'pos', false, NULL),
    ('${uuid(9)}', '${chipitlanId}', 90, 'CASH', 90, TIMESTAMPTZ '2027-03-02 10:00:00-06', 'pos', true, TIMESTAMPTZ '2027-03-02 10:05:00-06'),
    ('${uuid(10)}', '${aurreraId}', 125, 'CASH', 125, TIMESTAMPTZ '2027-01-31 10:00:00-06', 'pos', true, TIMESTAMPTZ '2027-02-03 10:00:00-06');

  INSERT INTO public.refunds_log (id, sale_id, amount, created_at)
  SELECT
    ('30000000-0000-0000-0000-' || lpad(sequence::TEXT, 12, '0'))::UUID,
    ('10000000-0000-0000-0000-' || lpad(sequence::TEXT, 12, '0'))::UUID,
    amount,
    TIMESTAMPTZ '2026-11-03 12:00:00-06' + sequence * INTERVAL '1 minute'
  FROM unnest(ARRAY[100,100,100,110,100,125,130]::NUMERIC[]) WITH ORDINALITY AS fixture(amount, sequence);

  INSERT INTO public.refunds_log VALUES
    ('30000000-0000-0000-0000-000000000010', '${uuid(10)}', 125, TIMESTAMPTZ '2027-02-03 10:00:00-06');

  INSERT INTO public.expenses VALUES
    ('40000000-0000-0000-0000-000000000001', DATE '2026-11-05', 20307.86);
`);

await db.exec(migration);

const novemberBefore = await scalar(`
  SELECT public.finance_month_available_funds(DATE '2026-11-01') AS snapshot
`);
const novemberAfter = await scalar(`
  SELECT public.finance_month_available_funds_v2(DATE '2026-11-01') AS snapshot
`);

assert.equal(Number(novemberBefore.snapshot.known_available_mxn), 17081.14);
assert.equal(Number(novemberAfter.snapshot.inflows.pos_collections_mxn), 37389);
assert.equal(Number(novemberAfter.snapshot.outflows.pos_refunds_mxn), 765);
assert.equal(Number(novemberAfter.snapshot.inflows.pos_net_collections_mxn), 36624);
assert.equal(Number(novemberAfter.snapshot.known_available_mxn), 16316.14);
assert.equal(Number(novemberAfter.snapshot.informational.pos_refunds_applied_count), 7);

const branchAmounts = Object.fromEntries(
  novemberAfter.snapshot.informational.pos_refunds_by_branch
    .map(branch => [branch.branch_name, Number(branch.amount_mxn)]),
);
assert.equal(branchAmounts['Chipitlán 01'], 410);
assert.equal(branchAmounts['Aurrera La Luna 02'], 355);

await db.exec(`
  INSERT INTO public.cash_withdrawals VALUES
    ('50000000-0000-0000-0000-000000000001', '${uuid(1)}', 100, TIMESTAMPTZ '2026-11-06 10:00:00-06');
  INSERT INTO public.refunds_log VALUES
    ('30000000-0000-0000-0000-000000000011', '${uuid(1)}', 100, TIMESTAMPTZ '2026-11-07 10:00:00-06');
`);

const afterSeparateCashEvidence = await scalar(`
  SELECT
    public.finance_month_available_funds_v2(DATE '2026-11-01') AS snapshot,
    (SELECT COUNT(*) FROM public.cash_withdrawals) AS cash_outflow_count,
    (SELECT SUM(amount) FROM public.cash_withdrawals) AS cash_outflow_amount
`);
assert.equal(Number(afterSeparateCashEvidence.cash_outflow_count), 1);
assert.equal(Number(afterSeparateCashEvidence.cash_outflow_amount), 100);
assert.equal(Number(afterSeparateCashEvidence.snapshot.outflows.pos_refunds_mxn), 765,
  'a separate cash-withdrawal record and duplicate refund log must not reapply the refund');
assert.equal(Number(afterSeparateCashEvidence.snapshot.known_available_mxn), 16316.14);

const voided = await scalar(`
  SELECT public.finance_month_available_funds_v2(DATE '2027-03-01') AS snapshot
`);
assert.equal(Number(voided.snapshot.inflows.pos_collections_mxn), 0);
assert.equal(Number(voided.snapshot.outflows.pos_refunds_mxn), 0);
assert.equal(Number(voided.snapshot.known_available_mxn), 0);

const crossCutoff = await scalar(`
  SELECT public.finance_month_available_funds_v2(DATE '2027-02-01') AS snapshot
`);
assert.equal(Number(crossCutoff.snapshot.inflows.pos_collections_mxn), 0);
assert.equal(Number(crossCutoff.snapshot.outflows.pos_refunds_mxn), 125);
assert.equal(Number(crossCutoff.snapshot.known_available_mxn), 875);

console.log(JSON.stringify({
  postgres: 'PGlite/PostgreSQL',
  before: Number(novemberBefore.snapshot.known_available_mxn),
  after: Number(novemberAfter.snapshot.known_available_mxn),
  delta: Number(novemberAfter.snapshot.known_available_mxn)
    - Number(novemberBefore.snapshot.known_available_mxn),
  posGross: Number(novemberAfter.snapshot.inflows.pos_collections_mxn),
  refundsApplied: Number(novemberAfter.snapshot.outflows.pos_refunds_mxn),
  posNet: Number(novemberAfter.snapshot.inflows.pos_net_collections_mxn),
  branches: branchAmounts,
  separateCashOutflow: {
    count: Number(afterSeparateCashEvidence.cash_outflow_count),
    amount: Number(afterSeparateCashEvidence.cash_outflow_amount),
    balanceAfterRecording: Number(afterSeparateCashEvidence.snapshot.known_available_mxn),
  },
  voidedWithoutCollection: Number(voided.snapshot.known_available_mxn),
  preCutoffSalePostCutoffRefund: Number(crossCutoff.snapshot.known_available_mxn),
}, null, 2));

await db.close();
