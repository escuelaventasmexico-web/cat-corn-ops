import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const db = new PGlite();

try {
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE FUNCTION public.finance_has_available_funds_access() RETURNS BOOLEAN
      LANGUAGE sql STABLE AS $$ SELECT current_setting('test.finance_access', true) = 'admin' $$;
    CREATE TABLE public.expenses (
      id INTEGER PRIMARY KEY, expense_date DATE, amount_mxn NUMERIC, liquidity_treatment TEXT
    );
    CREATE TABLE public.finance_expense_liquidity_adjustments (
      id INTEGER PRIMARY KEY, expense_id INTEGER, created_at TIMESTAMPTZ, liquidity_treatment TEXT
    );
    CREATE TABLE public.finance_credit_card_payments (
      id INTEGER PRIMARY KEY, payment_date DATE, amount_mxn NUMERIC, status TEXT,
      credit_card_id INTEGER, source_instrument TEXT
    );
    CREATE TABLE public.finance_credit_cards (id INTEGER PRIMARY KEY, name TEXT);
    INSERT INTO public.finance_credit_cards VALUES (1, 'Cat Corn Credito');

    INSERT INTO public.expenses VALUES
      (1, '2026-12-01', 804, 'IMMEDIATE'),
      (2, '2026-12-01', 1624, 'IMMEDIATE'),
      (3, '2026-12-01', 5000, 'IMMEDIATE'),
      (4, '2026-11-12', 3072.50, 'CREDIT');
    INSERT INTO public.finance_credit_card_payments VALUES
      (1, '2026-12-02', 5868, 'POSTED', 1, 'TRANSFER'),
      (2, '2026-11-03', 2137, 'POSTED', 1, 'TRANSFER');
  `);

  await db.exec(readFileSync(new URL(
    '../supabase/pending/20261202120000_finance_month_registered_outflows.sql', import.meta.url,
  ), 'utf8'));

  const selectOutflows = async month => (await db.query(
    'SELECT public.finance_month_registered_outflows($1::date) AS outflows', [month],
  )).rows[0].outflows;
  const decemberBefore = await db.exec(`
    SET test.finance_access = 'admin';
    SELECT public.finance_month_registered_outflows('2026-12-01');
    RESET test.finance_access;
  `);

  await db.exec(readFileSync(new URL(
    '../supabase/pending/20261202130000_finance_period_registered_outflows.sql', import.meta.url,
  ), 'utf8'));

  const selectPeriod = async (from, to) => (await db.query(
    'SELECT public.finance_period_registered_outflows($1::date, $2::date) AS outflows', [from, to],
  )).rows[0].outflows;

  await db.exec('SET ROLE anon');
  await assert.rejects(selectOutflows('2026-12-01'), { code: '42501' });
  await assert.rejects(selectPeriod('2026-12-01', '2026-12-31'), { code: '42501' });
  await db.exec('SET ROLE authenticated');
  await assert.rejects(selectOutflows('2026-12-01'), { code: '42501' });
  await assert.rejects(selectPeriod('2026-12-01', '2026-12-31'), { code: '42501' });
  await db.exec("SET test.finance_access = 'admin'");
  await assert.rejects(selectOutflows('2026-12-02'), { code: '22023' });

  const december = await selectOutflows('2026-12-01');
  assert.deepEqual(december, decemberBefore[1].rows[0].finance_month_registered_outflows);
  assert.deepEqual(december, { paid_expenses_mxn: 7428, card_payments_mxn: 5868, total_mxn: 13296 });
  const decemberPeriod = await selectPeriod('2026-12-01', '2026-12-31');
  assert.deepEqual(decemberPeriod, {
    ...december,
    card_payments: [{ id: 1, payment_date: '2026-12-02', card_name: 'Cat Corn Credito', amount_mxn: 5868, source_instrument: 'TRANSFER' }],
  });
  assert.deepEqual(await selectPeriod('2026-12-01', '2026-12-01'), {
    paid_expenses_mxn: 7428, card_payments_mxn: 0, total_mxn: 7428, card_payments: [],
  });
  assert.deepEqual(await selectPeriod('2026-12-02', null), {
    paid_expenses_mxn: 0, card_payments_mxn: 5868, total_mxn: 5868, card_payments: decemberPeriod.card_payments,
  });
  await assert.rejects(selectPeriod('2026-12-02', '2026-12-01'), { code: '22023' });
  assert.deepEqual(await selectOutflows('2026-11-01'), {
    paid_expenses_mxn: 0, card_payments_mxn: 2137, total_mxn: 2137,
  });
  assert.deepEqual(await selectOutflows('2027-01-01'), {
    paid_expenses_mxn: 0, card_payments_mxn: 0, total_mxn: 0,
  });

  await db.exec('RESET ROLE');
  const { rows: [{ total: expensePeriodTotal }] } = await db.query(`
    SELECT SUM(amount_mxn) AS total FROM public.expenses
    WHERE expense_date BETWEEN '2026-12-01' AND '2026-12-31'
  `);
  assert.equal(Number(expensePeriodTotal), 7428);
  // Compare with the production snapshot's opening balance and collections.
  const available = 12411 + 885 - december.paid_expenses_mxn - december.card_payments_mxn;
  assert.equal(available, 0);

  await db.exec(`
    INSERT INTO public.expenses VALUES
      (5, '2026-12-02', 250, 'CREDIT'),
      (6, '2026-12-03', 500, 'IMMEDIATE'),
      (7, '2026-12-31', 10, 'IMMEDIATE'),
      (8, '2027-01-01', 20, 'IMMEDIATE');
    INSERT INTO public.finance_expense_liquidity_adjustments VALUES
      (1, 6, '2026-12-03 12:00Z', 'IMMEDIATE'),
      (2, 6, '2026-12-03 12:00Z', 'CREDIT');
    INSERT INTO public.finance_credit_card_payments (id, payment_date, amount_mxn, status) VALUES
      (3, '2026-12-02', 5868, 'REVERSED'),
      (4, '2026-12-31', 10, 'POSTED'),
      (5, '2026-12-31', 10, 'POSTED'),
      (6, '2027-01-01', 20, 'POSTED');
  `);
  assert.deepEqual(await selectOutflows('2026-12-01'), {
    paid_expenses_mxn: 7438, card_payments_mxn: 5888, total_mxn: 13326,
  });
  const decemberWithReversal = await selectPeriod('2026-12-01', '2026-12-31');
  assert.equal(decemberWithReversal.total_mxn, 13326);
  assert.deepEqual(decemberWithReversal.card_payments.map(payment => payment.id), [4, 5, 1]);

  console.log({ expensePeriodTotal: Number(expensePeriodTotal), december, available });
} finally {
  await db.close();
}
