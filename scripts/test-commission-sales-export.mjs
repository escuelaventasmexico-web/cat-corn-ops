import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import ExcelJS from 'exceljs';

const { PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const db = new PGlite();
const sql = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const uuid = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const [angelica, gerardo, admin, outsider, partner, piece, rejected, order, comodato] =
  Array.from({ length: 9 }, (_, i) => uuid(i + 1));

try {
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS UUID LANGUAGE sql STABLE AS $$
      SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::UUID
    $$;
    CREATE TABLE public.user_profiles (id UUID PRIMARY KEY, full_name TEXT, role TEXT, is_active BOOLEAN);
    CREATE TABLE public.commercial_partners (id UUID PRIMARY KEY, business_name TEXT);
    CREATE TABLE public.commercial_partner_movements (id UUID PRIMARY KEY, movement_date DATE);
    CREATE TABLE public.wholesale_orders (id UUID PRIMARY KEY, order_date DATE, order_folio TEXT);
    CREATE TABLE public.seller_piece_sales (id UUID PRIMARY KEY, sale_date TIMESTAMPTZ, folio TEXT, status TEXT);
    CREATE TABLE public.sales (id UUID PRIMARY KEY, created_at TIMESTAMPTZ);
    CREATE TABLE public.commission_events (
      id UUID PRIMARY KEY, seller_id UUID, partner_id UUID, source_type TEXT, source_id UUID,
      source_folio TEXT, product_name TEXT, product_variant TEXT, product_size TEXT,
      quantity NUMERIC, unit_commission NUMERIC, commission_amount NUMERIC, status TEXT,
      earned_at TIMESTAMPTZ, metadata JSONB NOT NULL DEFAULT '{}'
    );
    CREATE VIEW public.v_commission_event_payment_balances AS
      SELECT id AS commission_event_id, 0 AS remaining_amount,
        CASE WHEN status='paid' THEN commission_amount ELSE 0 END AS paid_amount
      FROM public.commission_events;
    INSERT INTO public.user_profiles VALUES
      ('${angelica}', 'Angélica', 'vendedora', true), ('${gerardo}', 'Gerardo', 'socios_comerciales', true),
      ('${admin}', 'Admin', 'admin', true), ('${outsider}', 'Inactivo', 'vendedora', false);
    INSERT INTO public.commercial_partners VALUES ('${partner}', 'Socio de prueba');
    INSERT INTO public.commercial_partner_movements VALUES ('${comodato}', '2026-12-01');
    INSERT INTO public.wholesale_orders VALUES ('${order}', '2026-11-28', 'M-100');
    INSERT INTO public.sales VALUES ('${uuid(10)}', '2026-11-12 12:00Z');
    INSERT INTO public.seller_piece_sales VALUES
      ('${piece}', '2026-12-01 00:00Z', 'P-100', 'confirmed'),
      ('${rejected}', '2026-12-01 00:00Z', 'P-101', 'payment_rejected');
    INSERT INTO public.commission_events VALUES
      ('${uuid(11)}', '${angelica}', null, 'piece_sale', '${piece}', null, 'Dulce', null, '50 g', 4, 1.25, 5, 'paid', '2026-12-02 12:00Z', '{}'),
      ('${uuid(12)}', '${angelica}', '${partner}', 'wholesale_sale', '${order}', null, 'Salado', null, '50 g', 10, 0.5, 5, 'available', '2026-12-03 12:00Z', '{"shared_order_split":true}'),
      ('${uuid(13)}', '${angelica}', '${partner}', 'wholesale_sale', '${order}', null, 'Caramelo', null, '90 g', 8, null, 3, 'pending', '2026-12-03 12:00Z', '{"shared_order_split":true}'),
      ('${uuid(14)}', '${gerardo}', '${partner}', 'wholesale_sale', '${order}', null, 'Salado', null, '50 g', 10, 0.5, 5, 'available', '2026-12-03 12:00Z', '{"shared_order_split":true}'),
      ('${uuid(15)}', '${angelica}', null, 'adjustment', null, null, null, null, null, null, null, -2, 'paid', '2026-12-04 12:00Z', '{"description":"Corrección"}'),
      ('${uuid(16)}', '${angelica}', null, 'piece_sale', '${rejected}', null, 'Rechazada', null, null, 1, 500, 500, 'available', '2026-12-04 12:00Z', '{}'),
      ('${uuid(17)}', '${angelica}', '${partner}', 'wholesale_sale', '${order}', null, 'Cancelada', null, null, 1, 600, 600, 'cancelled', '2026-12-04 12:00Z', '{}'),
      ('${uuid(18)}', '${angelica}', '${partner}', 'comodato_sale', '${comodato}', 'C-1', 'Sin cantidad', null, null, null, null, 4, 'pending', '2026-12-04 12:00Z', '{}'),
      ('${uuid(19)}', '${angelica}', null, 'adjustment', null, null, null, null, null, null, null, 900, 'paid', '2026-12-01 05:59:59Z', '{}'),
      ('${uuid(20)}', '${gerardo}', null, 'pos_sale', '${uuid(10)}', null, 'Gato Mayor', null, '3 bolsas', 1, 5, 5, 'paid', '2026-11-12 12:00Z', '{"promotion_code":"GATO_MAYOR_3X2"}');
  `);

  const effective = sql('migration_exclude_rejected_piece_sale_commissions.sql');
  await db.exec(effective.slice(effective.indexOf('CREATE VIEW public.v_commission_events_effective AS'), effective.indexOf('-- Verify view created')));
  const definitions = sql('supabase/migrations/20260929_bianca_piece_commissions.sql');
  await db.exec(definitions.match(/CREATE OR REPLACE VIEW public\.v_seller_commission_monthly_summary[\s\S]*?;/)[0]);
  const roleDefinition = sql('supabase/migrations/20260929_commercial_prospects.sql');
  await db.exec(roleDefinition.match(/CREATE OR REPLACE FUNCTION public\.current_commercial_role\(\)[\s\S]*?\$\$;/)[0]);
  await db.exec(sql('supabase/pending/20261202140000_commission_sales_export.sql'));

  const call = async (seller, month = '2026-12-01') => (await db.query(
    'SELECT public.commission_sales_export($1::uuid, $2::date) AS data', [seller, month],
  )).rows[0].data;
  const signIn = async user => db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [user]);
  await db.exec('SET ROLE anon');
  await assert.rejects(call(angelica), { code: '42501' });
  await db.exec('SET ROLE authenticated');
  await signIn(outsider);
  await assert.rejects(call(outsider), { code: '42501' });
  await signIn(angelica);
  const data = await call(angelica);
  assert.equal(data.generated_total, 15);
  assert.equal(data.lines.length, 5);
  await assert.rejects(call(gerardo), { code: '42501' });
  await assert.rejects(call(angelica, '2026-12-02'), { code: '22023' });
  assert.equal((await call(angelica, '2026-11-01')).generated_total, 900);
  await signIn(gerardo);
  await assert.rejects(call(angelica), { code: '42501' });
  const gerardoData = await call(gerardo);
  assert.equal(gerardoData.generated_total, 5);
  assert.equal(gerardoData.lines.length, 1);
  assert.equal(gerardoData.lines[0].commission_amount, 5);
  const promo = (await call(gerardo, '2026-11-01')).lines[0];
  assert.equal(promo.quantity, 3);
  assert.equal(promo.unit_commission, null);
  await signIn(admin);
  assert.deepEqual(await call(angelica), data);
  assert.deepEqual(await call(gerardo), gerardoData);

  const { outputFiles } = await build({
    entryPoints: ['lib/exportCommissionSales.ts'], bundle: true, write: false, platform: 'node', format: 'esm',
    plugins: [{ name: 'resolve-exceljs', setup(build) {
      build.onResolve({ filter: /^exceljs$/ }, args => ({ path: import.meta.resolve(args.path), external: true }));
    } }],
  });
  const { buildCommissionSalesWorkbook } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);
  await assert.rejects(buildCommissionSalesWorkbook(data, 16), /no cuadra/);
  const workbook = await buildCommissionSalesWorkbook(data, 15);
  const bytes = await workbook.xlsx.writeBuffer();
  const reopened = new ExcelJS.Workbook();
  await reopened.xlsx.load(bytes);
  const detail = reopened.getWorksheet('Comisiones por venta');
  const adjustments = reopened.getWorksheet('Ajustes');
  assert.equal(detail.getCell('D7').value, 15);
  assert.equal(detail.getCell('B10').value.toISOString(), '2026-12-01T00:00:00.000Z');
  assert.equal(detail.getCell('C10').value.toISOString(), '2026-12-02T00:00:00.000Z');
  assert.equal(detail.getCell('F10').value, 'Venta por pieza');
  assert.equal(detail.getCell('H10').value, 4);
  assert.equal(detail.getCell('J10').value, 1.25);
  assert.equal(detail.getCell('L10').value, 'Pagada');
  assert.equal(detail.getCell('D11').value, 'M-100');
  assert.equal(detail.getCell('D12').value, 'M-100');
  assert.equal(detail.getCell('I11').value, 5);
  assert.equal(detail.getCell('J11').value, 0.5);
  assert.equal(detail.getCell('J12').value, 0.375);
  assert.equal(detail.getCell('K12').value, 'Promedio');
  assert.equal(detail.getCell('J13').value, null);
  assert.equal(adjustments.getCell('C10').value, 'Corrección');
  assert.equal(adjustments.getCell('D10').value, -2);
  const salesTotal = detail.getColumn('I').values.filter(value => typeof value === 'number').reduce((a, b) => a + b, 0);
  assert.equal(salesTotal + adjustments.getCell('D10').value, data.generated_total);
  if (process.env.COMMISSION_XLSX_TEST_PATH) await workbook.xlsx.writeFile(process.env.COMMISSION_XLSX_TEST_PATH);
  console.log('OK: alcance por vendedor y administrador, corte mensual, ventas por producto, reparto, ajustes y XLSX reconciliado.');
} finally {
  await db.close();
}
