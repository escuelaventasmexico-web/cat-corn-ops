import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const migrationPath = new URL(
  '../supabase/pending/20261201120000_shared_partner_order_attention.sql',
  import.meta.url,
);
const verificationPath = new URL(
  '../supabase/verification/20261201120000_verify_shared_partner_order_attention.sql',
  import.meta.url,
);
const migration = await readFile(migrationPath, 'utf8');
const verification = await readFile(verificationPath, 'utf8');

const between = (source, start, end) => {
  const startIndex = source.indexOf(start);
  const endIndex = source.indexOf(end);
  assert.notEqual(startIndex, -1, `No se encontró ${start}`);
  assert.notEqual(endIndex, -1, `No se encontró ${end}`);
  return source.slice(startIndex + start.length, endIndex).trim();
};

assert.match(migration, /commercial_partner_shared_access/);
assert.match(migration, /register_commercial_partner_contact/);
assert.match(migration, /Registra el contacto con el socio antes de confirmar el pedido/);
assert.match(migration, /NEW\.created_by := v_actor/);
assert.match(migration, /La autoria original del pedido es inmutable/);
assert.match(migration, /origin_order_movement_id/);
assert.match(migration, /shared_original_commission_amount/);
assert.match(migration, /trg_apply_shared_order_commission_split/);
assert.match(migration, /pg_trigger_depth\(\) > 1/);
assert.doesNotMatch(migration, /RENAME TO _shared_orders_base_sync/);
assert.match(migration, /public\.can_access_commercial_partner\(partner_id\)/);
assert.match(migration, /contact\.contacted_at <= v_scheduled_at/);
assert.match(migration, /shared_order_estimate/);
assert.match(migration, /Sustituida por la comision definitiva del pedido/);
assert.match(migration, /_shared_orders_base_admin_cancel_wholesale_order/);
assert.match(migration, /DELETE FROM public\.commission_events[\s\S]*source_type = 'shared_order_estimate'/);
assert.doesNotMatch(migration, /UPDATE\s+public\.commission_events\s+SET[\s\S]{0,180}shared_order_split[\s\S]{0,180}WHERE\s+earned_at/);

const splitFunction = between(
  migration,
  '-- TESTABLE: BEGIN SPLIT FUNCTION',
  '-- TESTABLE: END SPLIT FUNCTION',
);
const estimateFunction = between(
  migration,
  '-- TESTABLE: BEGIN ESTIMATE FUNCTION',
  '-- TESTABLE: END ESTIMATE FUNCTION',
);

// Compile and execute the complete migration against a PostgreSQL-compatible
// schema. This catches signature, trigger, policy and view errors that the
// focused commission fixtures below cannot see.
const schemaDb = new PGlite();
await schemaDb.exec(`
  CREATE ROLE anon;
  CREATE ROLE authenticated;
  CREATE SCHEMA auth;
  CREATE TABLE auth.users (
    id UUID PRIMARY KEY,
    email TEXT NOT NULL
  );
  CREATE OR REPLACE FUNCTION auth.uid()
  RETURNS UUID LANGUAGE sql STABLE AS $$
    SELECT nullif(current_setting('request.jwt.claim.sub', TRUE), '')::UUID
  $$;

  CREATE TABLE public.user_profiles (
    id UUID PRIMARY KEY,
    role TEXT NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    commercial_alias TEXT,
    full_name TEXT
  );
  CREATE TABLE public.commercial_partners (
    id UUID PRIMARY KEY,
    assigned_to UUID REFERENCES public.user_profiles(id),
    partner_model TEXT NOT NULL,
    business_name TEXT NOT NULL,
    folio TEXT
  );
  CREATE TABLE public.commercial_partner_movements (
    id UUID PRIMARY KEY,
    partner_id UUID NOT NULL REFERENCES public.commercial_partners(id),
    movement_type TEXT NOT NULL,
    movement_date DATE NOT NULL,
    status TEXT NOT NULL,
    created_by UUID REFERENCES public.user_profiles(id)
  );
  CREATE TABLE public.commercial_partner_movement_items (
    id UUID PRIMARY KEY,
    movement_id UUID NOT NULL REFERENCES public.commercial_partner_movements(id),
    partner_id UUID NOT NULL REFERENCES public.commercial_partners(id),
    product_name TEXT NOT NULL,
    product_variant TEXT,
    product_size TEXT,
    quantity_delivered NUMERIC NOT NULL DEFAULT 0,
    quantity_sold NUMERIC NOT NULL DEFAULT 0
  );
  CREATE TABLE public.commercial_partner_payments (
    id UUID PRIMARY KEY,
    partner_id UUID NOT NULL REFERENCES public.commercial_partners(id)
  );
  CREATE TABLE public.wholesale_orders (
    id UUID PRIMARY KEY,
    partner_id UUID NOT NULL REFERENCES public.commercial_partners(id),
    order_date DATE NOT NULL,
    order_folio TEXT,
    order_status TEXT NOT NULL
  );
  CREATE TABLE public.wholesale_order_items (
    id UUID PRIMARY KEY,
    wholesale_order_id UUID NOT NULL REFERENCES public.wholesale_orders(id),
    partner_id UUID NOT NULL REFERENCES public.commercial_partners(id),
    product_name TEXT NOT NULL,
    product_variant TEXT,
    product_size TEXT,
    quantity NUMERIC NOT NULL
  );
  CREATE TABLE public.wholesale_payments (
    id UUID PRIMARY KEY,
    partner_id UUID NOT NULL REFERENCES public.commercial_partners(id)
  );
  CREATE TABLE public.commission_rules (
    id UUID PRIMARY KEY,
    scheme TEXT NOT NULL,
    product_key TEXT NOT NULL,
    commission_amount NUMERIC NOT NULL,
    active BOOLEAN NOT NULL,
    valid_from DATE NOT NULL,
    valid_to DATE
  );
  CREATE TABLE public.commission_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    seller_id UUID NOT NULL,
    partner_id UUID,
    source_type TEXT NOT NULL,
    source_id UUID NOT NULL,
    source_item_id UUID,
    source_folio TEXT,
    rule_id UUID,
    product_key TEXT,
    product_name TEXT,
    product_variant TEXT,
    product_size TEXT,
    quantity NUMERIC NOT NULL DEFAULT 0,
    unit_commission NUMERIC NOT NULL DEFAULT 0,
    commission_amount NUMERIC NOT NULL DEFAULT 0,
    release_condition TEXT NOT NULL DEFAULT 'full_payment',
    status TEXT NOT NULL DEFAULT 'pending',
    earned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    available_at TIMESTAMPTZ,
    cancelled_at TIMESTAMPTZ,
    cancellation_reason TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT commission_events_source_type_check CHECK (
      source_type IN (
        'comodato_sale', 'wholesale_sale', 'conversion_bonus', 'piece_sale',
        'adjustment', 'pos_sale', 'prospect_conversion_bonus', 'prospect_origin_sale'
      )
    )
  );
  CREATE UNIQUE INDEX commission_events_source_item_unique
    ON public.commission_events(source_type, source_item_id)
    WHERE source_item_id IS NOT NULL AND source_type <> 'adjustment';
  CREATE TABLE public.commercial_delivery_units (
    id UUID PRIMARY KEY,
    partner_id UUID NOT NULL REFERENCES public.commercial_partners(id)
  );
  CREATE TABLE public.commercial_delivery_audit_events (
    id UUID PRIMARY KEY,
    partner_id UUID NOT NULL REFERENCES public.commercial_partners(id)
  );

  CREATE OR REPLACE FUNCTION public.current_commercial_role()
  RETURNS TEXT LANGUAGE sql STABLE AS $$ SELECT 'admin'::TEXT $$;
  CREATE OR REPLACE FUNCTION public.commission_product_key(TEXT, TEXT)
  RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$ SELECT 'michi'::TEXT $$;
  CREATE OR REPLACE FUNCTION public._commission_event_has_economic_lock(UUID)
  RETURNS BOOLEAN LANGUAGE sql STABLE AS $$ SELECT FALSE $$;
  CREATE OR REPLACE FUNCTION public.sync_comodato_commissions_for_movement(UUID)
  RETURNS VOID LANGUAGE sql AS $$ SELECT $$;
  CREATE OR REPLACE FUNCTION public.sync_wholesale_commissions_for_order(UUID)
  RETURNS VOID LANGUAGE sql AS $$ SELECT $$;
  CREATE OR REPLACE FUNCTION public.admin_cancel_wholesale_order(UUID, TEXT, TEXT)
  RETURNS JSONB LANGUAGE sql AS $$ SELECT '{}'::JSONB $$;
  CREATE OR REPLACE FUNCTION public._commercial_delivery_actor(UUID, BOOLEAN DEFAULT FALSE)
  RETURNS UUID LANGUAGE sql AS $$ SELECT NULL::UUID $$;

  INSERT INTO public.user_profiles (id, role, commercial_alias, full_name) VALUES
    ('682568c5-4339-4af5-85ef-71c8b2febd59', 'socios_comerciales', 'GERARDO', 'Gerardo Ventas'),
    ('b5fe98b7-d5ff-457e-8176-ed66a13af84b', 'vendedora', 'ANGELICA', 'Angelica Gutierrez');
  INSERT INTO auth.users (id, email) VALUES
    ('682568c5-4339-4af5-85ef-71c8b2febd59', 'gerardoventas@catcorn.com'),
    ('b5fe98b7-d5ff-457e-8176-ed66a13af84b', 'angelicagut@catcorn.com.mx');
  INSERT INTO public.commercial_partners (
    id, assigned_to, partner_model, business_name, folio
  ) VALUES (
    '20000000-0000-0000-0000-000000000001',
    '682568c5-4339-4af5-85ef-71c8b2febd59',
    'mayoreo', 'Socio de prueba', 'SOC-001'
  );
`);
await schemaDb.exec(migration);
await schemaDb.exec(verification);
const schemaChecks = (await schemaDb.query(`
  SELECT
    to_regclass('public.commercial_partner_shared_access') IS NOT NULL AS access_table,
    to_regclass('public.v_partner_order_authorship_admin') IS NOT NULL AS admin_view,
    to_regprocedure('public.apply_shared_order_commission_split(text,uuid)') IS NOT NULL AS split_function,
    (SELECT count(*) FROM public.commercial_partner_shared_access) AS seeded_access
`)).rows[0];
assert.equal(schemaChecks.access_table, true);
assert.equal(schemaChecks.admin_view, true);
assert.equal(schemaChecks.split_function, true);
assert.equal(Number(schemaChecks.seeded_access), 1);

await schemaDb.exec(`
  SELECT set_config(
    'request.jwt.claim.sub',
    'b5fe98b7-d5ff-457e-8176-ed66a13af84b',
    FALSE
  );
  SELECT public.register_commercial_partner_contact(
    '20000000-0000-0000-0000-000000000001',
    'whatsapp',
    'Pedido confirmado con el socio'
  );
  INSERT INTO public.commission_rules (
    id, scheme, product_key, commission_amount, active, valid_from
  ) VALUES (
    '80000000-0000-0000-0000-000000000001',
    'mayoreo', 'michi', 10, TRUE, DATE '2000-01-01'
  );
  INSERT INTO public.wholesale_orders (
    id, partner_id, order_date, order_folio, order_status
  ) VALUES (
    '40000000-0000-0000-0000-000000000001',
    '20000000-0000-0000-0000-000000000001',
    DATE '2026-12-15', 'MAYOREO-PRUEBA', 'confirmed'
  );
  INSERT INTO public.wholesale_order_items (
    id, wholesale_order_id, partner_id, product_name, quantity
  ) VALUES (
    '60000000-0000-0000-0000-000000000001',
    '40000000-0000-0000-0000-000000000001',
    '20000000-0000-0000-0000-000000000001',
    'Michi', 10
  );
  INSERT INTO public.commercial_partners (
    id, assigned_to, partner_model, business_name, folio
  ) VALUES (
    '20000000-0000-0000-0000-000000000002',
    '682568c5-4339-4af5-85ef-71c8b2febd59',
    'mayoreo', 'Socio no compartido', 'SOC-002'
  );
`);
const stampedOrder = (await schemaDb.query(`
  SELECT created_by::TEXT, scheduled_by::TEXT, scheduled_at IS NOT NULL AS scheduled,
         contact_id IS NOT NULL AS contact_linked
  FROM public.wholesale_orders
  WHERE id = '40000000-0000-0000-0000-000000000001'
`)).rows[0];
assert.equal(stampedOrder.created_by, 'b5fe98b7-d5ff-457e-8176-ed66a13af84b');
assert.equal(stampedOrder.scheduled_by, 'b5fe98b7-d5ff-457e-8176-ed66a13af84b');
assert.equal(stampedOrder.scheduled, true);
assert.equal(stampedOrder.contact_linked, true);
const triggerEstimates = (await schemaDb.query(`
  SELECT seller_id::TEXT, commission_amount, status
  FROM public.commission_events
  WHERE source_type = 'shared_order_estimate'
    AND source_id = '40000000-0000-0000-0000-000000000001'
  ORDER BY seller_id
`)).rows;
assert.equal(triggerEstimates.length, 2);
assert.deepEqual(triggerEstimates.map(row => Number(row.commission_amount)), [50, 50]);
assert.ok(triggerEstimates.every(row => row.status === 'pending'));
const unsharedAccess = (await schemaDb.query(`
  SELECT public.can_access_commercial_partner(
    '20000000-0000-0000-0000-000000000002'
  ) AS allowed
`)).rows[0];
assert.equal(unsharedAccess.allowed, false, 'el acceso no se extiende a socios sin concesión explícita');
await assert.rejects(
  schemaDb.exec(`
    UPDATE public.wholesale_orders
    SET created_by = '682568c5-4339-4af5-85ef-71c8b2febd59'
    WHERE id = '40000000-0000-0000-0000-000000000001'
  `),
  /autoria original del pedido es inmutable/,
);
await schemaDb.exec(`
  UPDATE public.wholesale_orders
  SET order_status = 'cancelled'
  WHERE id = '40000000-0000-0000-0000-000000000001';
  UPDATE public.wholesale_orders
  SET order_status = 'cancelled'
  WHERE id = '40000000-0000-0000-0000-000000000001';
`);
const cancelledTriggerEstimates = (await schemaDb.query(`
  SELECT status
  FROM public.commission_events
  WHERE source_type = 'shared_order_estimate'
    AND source_id = '40000000-0000-0000-0000-000000000001'
`)).rows;
assert.equal(cancelledTriggerEstimates.length, 2);
assert.ok(cancelledTriggerEstimates.every(row => row.status === 'cancelled'));

const db = new PGlite();
await db.exec(`
  CREATE SCHEMA IF NOT EXISTS public;
  CREATE OR REPLACE FUNCTION public.test_uuid()
  RETURNS UUID LANGUAGE sql VOLATILE AS $$
    SELECT md5(random()::TEXT || clock_timestamp()::TEXT)::UUID
  $$;

  CREATE TABLE public.commercial_partners (
    id UUID PRIMARY KEY,
    assigned_to UUID NOT NULL
  );
  CREATE TABLE public.commercial_partner_shared_access (
    partner_id UUID NOT NULL,
    user_id UUID NOT NULL,
    active BOOLEAN NOT NULL,
    valid_from TIMESTAMPTZ NOT NULL,
    valid_until TIMESTAMPTZ
  );
  CREATE TABLE public.commercial_partner_contacts (
    id UUID PRIMARY KEY,
    partner_id UUID NOT NULL,
    contacted_by UUID NOT NULL,
    contacted_at TIMESTAMPTZ NOT NULL
  );
  CREATE TABLE public.wholesale_orders (
    id UUID PRIMARY KEY,
    partner_id UUID NOT NULL,
    created_by UUID,
    contact_id UUID,
    scheduled_at TIMESTAMPTZ
  );
  CREATE TABLE public.commercial_partner_movements (
    id UUID PRIMARY KEY,
    partner_id UUID NOT NULL,
    movement_type TEXT NOT NULL,
    created_by UUID,
    contact_id UUID,
    scheduled_at TIMESTAMPTZ,
    origin_order_movement_id UUID
  );
  CREATE TABLE public.commission_events (
    id UUID PRIMARY KEY DEFAULT public.test_uuid(),
    seller_id UUID NOT NULL,
    partner_id UUID,
    source_type TEXT NOT NULL,
    source_id UUID NOT NULL,
    source_item_id UUID,
    source_folio TEXT,
    rule_id UUID,
    product_key TEXT,
    product_name TEXT,
    product_variant TEXT,
    product_size TEXT,
    quantity NUMERIC NOT NULL DEFAULT 0,
    unit_commission NUMERIC NOT NULL DEFAULT 0,
    commission_amount NUMERIC NOT NULL DEFAULT 0,
    release_condition TEXT NOT NULL DEFAULT 'full_payment',
    status TEXT NOT NULL DEFAULT 'pending',
    earned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    available_at TIMESTAMPTZ,
    cancelled_at TIMESTAMPTZ,
    cancellation_reason TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE UNIQUE INDEX commission_events_source_item_unique
    ON public.commission_events(source_type, source_item_id)
    WHERE source_item_id IS NOT NULL AND source_type <> 'adjustment';
  CREATE TABLE public.commission_rules (
    id UUID PRIMARY KEY,
    scheme TEXT NOT NULL,
    product_key TEXT NOT NULL,
    commission_amount NUMERIC NOT NULL,
    active BOOLEAN NOT NULL,
    valid_from DATE NOT NULL,
    valid_to DATE
  );
  CREATE OR REPLACE FUNCTION public.commission_product_key(TEXT, TEXT)
  RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$ SELECT 'michi'::TEXT $$;
  CREATE OR REPLACE FUNCTION public._commission_event_has_economic_lock(UUID)
  RETURNS BOOLEAN LANGUAGE sql STABLE AS $$ SELECT FALSE $$;
`);

await db.exec(splitFunction);
await db.exec(estimateFunction);

const GERARDO = '10000000-0000-0000-0000-000000000001';
const ANGELICA = '10000000-0000-0000-0000-000000000002';
const PARTNER = '20000000-0000-0000-0000-000000000001';
const CONTACT = '30000000-0000-0000-0000-000000000001';
const GERARDO_ORDER = '40000000-0000-0000-0000-000000000001';
const ANGELICA_WHOLESALE = '40000000-0000-0000-0000-000000000002';
const ANGELICA_DELIVERY = '50000000-0000-0000-0000-000000000001';
const ANGELICA_SETTLEMENT = '50000000-0000-0000-0000-000000000002';
const ITEM_GERARDO = '60000000-0000-0000-0000-000000000001';
const ITEM_WHOLESALE = '60000000-0000-0000-0000-000000000002';
const ITEM_COMODATO = '60000000-0000-0000-0000-000000000003';
const ITEM_ESTIMATE = '60000000-0000-0000-0000-000000000004';

await db.exec(`
  INSERT INTO public.commercial_partners VALUES ('${PARTNER}', '${GERARDO}');
  INSERT INTO public.commercial_partner_shared_access VALUES
    ('${PARTNER}', '${ANGELICA}', TRUE, TIMESTAMPTZ '2026-12-01 08:00:00-06', NULL);
  INSERT INTO public.commercial_partner_contacts VALUES
    ('${CONTACT}', '${PARTNER}', '${ANGELICA}', TIMESTAMPTZ '2026-12-01 09:00:00-06');
  INSERT INTO public.commission_rules VALUES
    ('80000000-0000-0000-0000-000000000001', 'mayoreo', 'michi', 10, TRUE, DATE '2026-01-01', NULL);

  INSERT INTO public.wholesale_orders VALUES
    ('${GERARDO_ORDER}', '${PARTNER}', '${GERARDO}', NULL, TIMESTAMPTZ '2026-12-01 10:00:00-06'),
    ('${ANGELICA_WHOLESALE}', '${PARTNER}', '${ANGELICA}', '${CONTACT}', TIMESTAMPTZ '2026-12-01 10:30:00-06');

  INSERT INTO public.commercial_partner_movements VALUES
    ('${ANGELICA_DELIVERY}', '${PARTNER}', 'delivery', '${ANGELICA}', '${CONTACT}', TIMESTAMPTZ '2026-12-01 11:00:00-06', NULL),
    ('${ANGELICA_SETTLEMENT}', '${PARTNER}', 'settlement', '${GERARDO}', NULL, NULL, '${ANGELICA_DELIVERY}');

  INSERT INTO public.commission_events (
    id, seller_id, partner_id, source_type, source_id, source_item_id,
    source_folio, product_name, quantity, unit_commission, commission_amount, status
  ) VALUES
    ('70000000-0000-0000-0000-000000000001', '${GERARDO}', '${PARTNER}', 'wholesale_sale', '${GERARDO_ORDER}', '${ITEM_GERARDO}', 'MAY-GERARDO', 'Michi', 10, 10, 100, 'pending'),
    ('70000000-0000-0000-0000-000000000002', '${GERARDO}', '${PARTNER}', 'wholesale_sale', '${ANGELICA_WHOLESALE}', '${ITEM_WHOLESALE}', 'MAY-ANGELICA', 'Michi', 10, 10, 100, 'pending'),
    ('70000000-0000-0000-0000-000000000003', '${GERARDO}', '${PARTNER}', 'comodato_sale', '${ANGELICA_SETTLEMENT}', '${ITEM_COMODATO}', 'COM-ANGELICA', 'Michi', 8, 10, 80, 'pending');
`);

await db.exec(`
  SELECT public.create_shared_order_commission_estimate(
    'mayoreo', '${ANGELICA_WHOLESALE}', '${ITEM_ESTIMATE}', '${PARTNER}',
    '${GERARDO}', '${ANGELICA}', '${CONTACT}',
    TIMESTAMPTZ '2026-12-01 10:30:00-06', TIMESTAMPTZ '2026-12-02 09:00:00-06',
    'ESTIMATE-ANGELICA', 'Michi', NULL, '100 g', 10
  );
  SELECT public.create_shared_order_commission_estimate(
    'mayoreo', '${ANGELICA_WHOLESALE}', '${ITEM_ESTIMATE}', '${PARTNER}',
    '${GERARDO}', '${ANGELICA}', '${CONTACT}',
    TIMESTAMPTZ '2026-12-01 10:30:00-06', TIMESTAMPTZ '2026-12-02 09:00:00-06',
    'ESTIMATE-ANGELICA', 'Michi', NULL, '100 g', 10
  );
`);
const estimates = (await db.query(`
  SELECT seller_id::TEXT, commission_amount, status
  FROM public.commission_events
  WHERE source_type = 'shared_order_estimate' AND source_id = '${ANGELICA_WHOLESALE}'
  ORDER BY seller_id
`)).rows;
assert.equal(estimates.length, 2, 'confirmar dos veces no duplica la estimación');
assert.deepEqual(estimates.map(row => Number(row.commission_amount)), [50, 50]);
assert.ok(estimates.every(row => row.status === 'pending'));

await db.exec(`
  SELECT public.apply_shared_order_commission_split('wholesale_sale', '${GERARDO_ORDER}');
  SELECT public.apply_shared_order_commission_split('wholesale_sale', '${ANGELICA_WHOLESALE}');
  SELECT public.apply_shared_order_commission_split('comodato_sale', '${ANGELICA_SETTLEMENT}');
  SELECT public.apply_shared_order_commission_split('wholesale_sale', '${ANGELICA_WHOLESALE}');
  SELECT public.apply_shared_order_commission_split('comodato_sale', '${ANGELICA_SETTLEMENT}');
`);

const rows = (await db.query(`
  SELECT source_folio, seller_id::TEXT, commission_amount, status,
         metadata->>'shared_split_role' AS split_role
  FROM public.commission_events
  ORDER BY source_folio, seller_id
`)).rows;

const gerardoFull = rows.filter(row => row.source_folio === 'MAY-GERARDO');
assert.equal(gerardoFull.length, 1);
assert.equal(Number(gerardoFull[0].commission_amount), 100);

const wholesaleSplit = rows.filter(row => row.source_folio === 'MAY-ANGELICA');
assert.equal(wholesaleSplit.length, 2, 'repetir la sincronización no duplica eventos');
assert.deepEqual(wholesaleSplit.map(row => Number(row.commission_amount)).sort(), [50, 50]);
assert.ok(wholesaleSplit.every(row => row.status === 'pending'), 'antes del cobro ambas partes siguen pendientes');

const comodatoSplit = rows.filter(row => row.source_folio === 'COM-ANGELICA');
assert.equal(comodatoSplit.length, 2);
assert.deepEqual(comodatoSplit.map(row => Number(row.commission_amount)).sort(), [40, 40]);

await db.exec(`
  UPDATE public.commission_events
  SET status = 'available', available_at = now()
  WHERE source_type = 'wholesale_sale'
    AND source_id = '${ANGELICA_WHOLESALE}'
    AND source_item_id IS NOT NULL;
  SELECT public.apply_shared_order_commission_split('wholesale_sale', '${ANGELICA_WHOLESALE}');
  SELECT public.apply_shared_order_commission_split('wholesale_sale', '${ANGELICA_WHOLESALE}');
`);
const released = (await db.query(`
  SELECT seller_id::TEXT, status, commission_amount
  FROM public.commission_events
  WHERE source_type = 'wholesale_sale' AND source_id = '${ANGELICA_WHOLESALE}'
  ORDER BY seller_id
`)).rows;
assert.equal(released.length, 2);
assert.ok(released.every(row => row.status === 'available'));
assert.equal(released.reduce((sum, row) => sum + Number(row.commission_amount), 0), 100);

await db.exec(`
  UPDATE public.commission_events
  SET status = 'available', available_at = now()
  WHERE source_type = 'wholesale_sale'
    AND source_id = '${GERARDO_ORDER}'
    AND source_item_id IS NOT NULL;
  SELECT public.apply_shared_order_commission_split('wholesale_sale', '${GERARDO_ORDER}');
`);
const multiOrderAttribution = (await db.query(`
  SELECT seller_id::TEXT, sum(commission_amount) AS amount
  FROM public.commission_events
  WHERE status = 'available' AND source_type = 'wholesale_sale'
  GROUP BY seller_id
  ORDER BY seller_id
`)).rows;
assert.deepEqual(multiOrderAttribution.map(row => Number(row.amount)), [150, 50]);

await db.exec(`
  UPDATE public.commission_events
  SET status = 'cancelled', cancelled_at = now(), cancellation_reason = 'Pedido cancelado'
  WHERE source_type = 'comodato_sale'
    AND source_id = '${ANGELICA_SETTLEMENT}'
    AND source_item_id IS NOT NULL;
  SELECT public.apply_shared_order_commission_split('comodato_sale', '${ANGELICA_SETTLEMENT}');
  SELECT public.apply_shared_order_commission_split('comodato_sale', '${ANGELICA_SETTLEMENT}');
`);
const cancelled = (await db.query(`
  SELECT status FROM public.commission_events
  WHERE source_type = 'comodato_sale' AND source_id = '${ANGELICA_SETTLEMENT}'
`)).rows;
assert.equal(cancelled.length, 2);
assert.ok(cancelled.every(row => row.status === 'cancelled'));

console.log(JSON.stringify({
  gerardoCommission: 100,
  angelicaWholesale: { angelica: 50, gerardo: 50, status: 'available' },
  angelicaComodato: { angelica: 40, gerardo: 40, status: 'cancelled' },
  multiOrderAttribution: { gerardo: 150, angelica: 50 },
  pendingEstimateOnConfirmation: { angelica: 50, gerardo: 50, events: estimates.length },
  duplicateSyncEvents: wholesaleSplit.length,
}, null, 2));
