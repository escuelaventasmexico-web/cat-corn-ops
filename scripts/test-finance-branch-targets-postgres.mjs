import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transform } from 'esbuild';
import { summarizeNonRefundedSales } from '../lib/financeMetrics.js';

const { PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const db = new PGlite();
const source = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const { code } = await transform(source('lib/financeBranchTargets.ts'), { loader: 'ts', format: 'esm' });
const { buildBranchTargetProgress } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);

try {
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE FUNCTION public.finance_has_available_funds_access() RETURNS BOOLEAN
      LANGUAGE sql STABLE AS $$ SELECT current_setting('test.finance_access', true) = 'admin' $$;

    CREATE TABLE public.monthly_targets (
      month_start DATE PRIMARY KEY, sales_target_mxn NUMERIC(10,2) NOT NULL, notes TEXT, updated_at TIMESTAMPTZ
    );
    ALTER TABLE public.monthly_targets ENABLE ROW LEVEL SECURITY;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.monthly_targets TO authenticated;
    CREATE POLICY legacy ON public.monthly_targets TO authenticated USING (true) WITH CHECK (true);
    INSERT INTO public.monthly_targets VALUES
      ('2026-11-01',48000,'Nota histórica','2026-11-01 12:00Z'),
      ('2026-12-01',50000,'Nota de diciembre','2026-12-01 12:00Z');

    CREATE TABLE public.branches (id INTEGER PRIMARY KEY, code TEXT);
    INSERT INTO public.branches VALUES (1,'chipitlan_01'), (2,'aurrera_la_luna_02'), (3,'other_site');
    CREATE TABLE public.cash_register_sessions (id INTEGER PRIMARY KEY, branch_id INTEGER);
    INSERT INTO public.cash_register_sessions VALUES (1,1);
    CREATE TABLE public.sales (
      id INTEGER PRIMARY KEY, total NUMERIC, created_at TIMESTAMPTZ, is_refunded BOOLEAN,
      sale_origin TEXT, promotion_code TEXT, branch_id INTEGER DEFAULT 1, cash_session_id INTEGER
    );
  `);
  const queryOne = async (sql, params = []) => (await db.query(sql, params)).rows[0];
  const target = month => queryOne('SELECT * FROM public.monthly_targets WHERE month_start=$1', [month]);
  const novemberBefore = await target('2026-11-01');
  await db.exec(source('supabase/pending/20261202150000_finance_branch_sales_targets.sql'));
  assert.deepEqual(await target('2026-11-01'), {
    ...novemberBefore, chipitlan_target_mxn: null, aurrera_target_mxn: null,
  });
  const december = await target('2026-12-01');
  assert.equal(Number(december.sales_target_mxn), 51_000);
  assert.equal(Number(december.chipitlan_target_mxn), 20_500);
  assert.equal(Number(december.aurrera_target_mxn), 30_500);
  assert.equal(december.notes, 'Nota de diciembre');

  const snapshot = async (month = '2026-12-01') => (await queryOne(
    'SELECT public.finance_month_branch_target_progress($1::date) AS result', [month],
  )).result;
  await db.exec('SET ROLE anon');
  await assert.rejects(snapshot(), { code: '42501' });
  await db.exec('SET ROLE authenticated');
  await assert.rejects(snapshot(), { code: '42501' });
  await assert.rejects(db.exec("INSERT INTO public.monthly_targets (month_start,sales_target_mxn) VALUES ('2027-01-01',1)"), { code: '42501' });
  await db.exec("UPDATE public.monthly_targets SET notes='No autorizado' WHERE month_start='2026-12-01'");
  assert.equal((await target('2026-12-01')).notes, december.notes);
  await db.exec("SET test.finance_access = 'admin'");
  assert.equal(buildBranchTargetProgress(await snapshot('2026-11-01')), null);
  await assert.rejects(snapshot('2026-12-02'), { code: '22023' });
  await assert.rejects(db.exec("UPDATE public.monthly_targets SET sales_target_mxn=100 WHERE month_start='2026-12-01'"), { code: '23514' });
  await db.exec(`INSERT INTO public.monthly_targets (month_start,sales_target_mxn,chipitlan_target_mxn,aurrera_target_mxn,notes)
    VALUES ('2026-12-01',52000,21000,31000,'Nota editada') ON CONFLICT (month_start) DO UPDATE SET
      sales_target_mxn=EXCLUDED.sales_target_mxn, chipitlan_target_mxn=EXCLUDED.chipitlan_target_mxn,
      aurrera_target_mxn=EXCLUDED.aurrera_target_mxn, notes=EXCLUDED.notes;`);
  assert.equal(Number((await target('2026-12-01')).sales_target_mxn), 52_000);
  assert.equal((await target('2026-12-01')).notes, 'Nota editada');
  assert.deepEqual(await target('2026-11-01'), {
    ...novemberBefore, chipitlan_target_mxn: null, aurrera_target_mxn: null,
  });
  await db.exec('RESET ROLE');
  await db.exec(`UPDATE public.monthly_targets SET sales_target_mxn=51000,chipitlan_target_mxn=20500,aurrera_target_mxn=30500 WHERE month_start='2026-12-01';
    INSERT INTO public.sales VALUES
      (1,1000,'2026-12-01 06:00Z',false,'pos',null,1),
      (2,2000,'2026-12-01 12:00Z',false,'pos',null,2),
      (3,400,'2026-12-01 12:00Z',false,'order','ORDER_CHECKOUT',DEFAULT),
      (4,70,'2026-12-01 12:00Z',false,'delivery',null,2),
      (5,50,'2026-12-01 12:00Z',false,'delivery',null,3),
      (6,60,'2026-12-01 12:00Z',false,'pos',null,null),
      (7,9999,'2026-12-01 05:59:59Z',false,'pos',null,2),
      (8,9999,'2027-01-01 06:00Z',false,'pos',null,2),
      (9,9999,'2026-12-01 12:00Z',true,'pos',null,2);`);
  const before = await snapshot();
  const start = buildBranchTargetProgress(before);
  assert.deepEqual(before.sales, { chipitlan_01: 1000, aurrera_la_luna_02: 2070, orders: 400, delivery: 50, other: 60 });
  assert.equal(start.consolidated.target, 51_000);
  assert.equal(start.consolidated.percentage, 3070 / 51000 * 100);

  await db.exec("INSERT INTO public.sales VALUES (10,130,'2026-12-01 12:00Z',false,'pos',null,2)");
  const after = buildBranchTargetProgress(await snapshot());
  assert.deepEqual(after.branches[0], start.branches[0]);
  assert.equal(after.branches[1].sales, 2200);
  assert.equal(after.branches[1].remaining, 28300);
  assert.equal(after.consolidated.sales, 3200);
  assert.equal(after.consolidated.percentage, 3200 / 51000 * 100);
  await db.exec('UPDATE public.sales SET is_refunded=true WHERE id=10');
  assert.deepEqual(buildBranchTargetProgress(await snapshot()), start);

  const productionDateRuleRows = await db.query(`SELECT total, is_refunded FROM public.sales
    WHERE (created_at AT TIME ZONE 'America/Mexico_City')::date BETWEEN '2026-12-01'
      AND LEAST(DATE '2026-12-31', (CURRENT_TIMESTAMP AT TIME ZONE 'America/Mexico_City')::date)`);
  const netSales = summarizeNonRefundedSales(productionDateRuleRows.rows).total;
  assert.equal(netSales, Object.values(before.sales).reduce((sum, amount) => sum + amount, 0));
  assert.equal(start.consolidated.sales + 400 + 50 + 60 + 250, netSales + 250, 'B2B remains outside branch progress');

  await db.exec(`INSERT INTO public.sales VALUES
    (11, 12,'2026-12-01 12:00Z',false,'order','ORDER_CHECKOUT',1,1),
    (12, 15,'2026-12-01 12:00Z',false,'order','ORDER_CHECKOUT',2,NULL);`);
  assert.deepEqual((await snapshot()).sales, { ...before.sales, chipitlan_01: 1012, aurrera_la_luna_02: 2085 });
  console.log('OK: metas de diciembre y noviembre, permisos, venta y devolución aisladas, y conciliación de canales.');
} finally {
  await db.close();
}
