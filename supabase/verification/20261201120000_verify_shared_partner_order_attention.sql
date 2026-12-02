-- Ejecutar despues de revisar/aplicar 20261201120000_shared_partner_order_attention.sql.
-- Solo lectura; no crea pedidos ni comisiones.

BEGIN;

WITH identities AS (
  SELECT
    count(*) FILTER (
      WHERE profile.id = 'b5fe98b7-d5ff-457e-8176-ed66a13af84b'::UUID
        AND profile.is_active AND profile.role = 'vendedora'
        AND upper(btrim(coalesce(profile.commercial_alias, ''))) = 'ANGELICA'
        AND lower(auth_user.email) = 'angelicagut@catcorn.com.mx'
    ) AS angelica_count,
    count(*) FILTER (
      WHERE profile.id = '682568c5-4339-4af5-85ef-71c8b2febd59'::UUID
        AND profile.is_active AND profile.role = 'socios_comerciales'
        AND lower(auth_user.email) = 'gerardoventas@catcorn.com'
    ) AS gerardo_count
  FROM public.user_profiles AS profile
  JOIN auth.users AS auth_user ON auth_user.id = profile.id
), contracts AS (
  SELECT
    to_regclass('public.commercial_partner_shared_access') IS NOT NULL AS shared_access_table,
    to_regclass('public.commercial_partner_contacts') IS NOT NULL AS contact_log_table,
    to_regclass('public.v_partner_order_authorship_admin') IS NOT NULL AS admin_order_view,
    to_regprocedure('public.register_commercial_partner_contact(uuid,text,text,timestamptz,timestamptz)') IS NOT NULL AS contact_rpc,
    to_regprocedure('public.apply_shared_order_commission_split(text,uuid)') IS NOT NULL AS split_rpc,
    to_regprocedure('public.create_shared_order_commission_estimate(text,uuid,uuid,uuid,uuid,uuid,uuid,timestamptz,timestamptz,text,text,text,text,numeric)') IS NOT NULL AS estimate_rpc,
    to_regprocedure('public._shared_orders_base_admin_cancel_wholesale_order(uuid,text,text)') IS NOT NULL AS cancellation_base,
    to_regprocedure('public.sync_comodato_commissions_for_movement(uuid)') IS NOT NULL AS comodato_sync,
    to_regprocedure('public.sync_wholesale_commissions_for_order(uuid)') IS NOT NULL AS wholesale_sync
), columns AS (
  SELECT
    count(*) FILTER (WHERE table_name = 'commercial_partner_movements' AND column_name = 'scheduled_at') = 1 AS movement_scheduled_at,
    count(*) FILTER (WHERE table_name = 'commercial_partner_movements' AND column_name = 'origin_order_movement_id') = 1 AS movement_origin_order,
    count(*) FILTER (WHERE table_name = 'wholesale_orders' AND column_name = 'created_by') = 1 AS wholesale_created_by,
    count(*) FILTER (WHERE table_name = 'wholesale_orders' AND column_name = 'scheduled_at') = 1 AS wholesale_scheduled_at
  FROM information_schema.columns
  WHERE table_schema = 'public'
), historical AS (
  SELECT count(*) AS legacy_rows_with_split_metadata
  FROM public.commission_events
  WHERE metadata ? 'shared_order_split'
    AND NOT EXISTS (
      SELECT 1
      FROM public.wholesale_orders AS orders
      WHERE commission_events.source_type = 'wholesale_sale'
        AND orders.id = commission_events.source_id
        AND orders.scheduled_at IS NOT NULL
      UNION ALL
      SELECT 1
      FROM public.commercial_partner_movements AS settlement
      JOIN public.commercial_partner_movements AS origin
        ON origin.id = settlement.origin_order_movement_id
      WHERE commission_events.source_type = 'comodato_sale'
        AND settlement.id = commission_events.source_id
        AND origin.scheduled_at IS NOT NULL
    )
)
SELECT 'identities_unique' AS check_name,
       (identities.angelica_count = 1 AND identities.gerardo_count = 1)::TEXT AS result
FROM identities
UNION ALL
SELECT 'database_contracts', (
  contracts.shared_access_table AND contracts.contact_log_table
  AND contracts.admin_order_view AND contracts.contact_rpc AND contracts.split_rpc
  AND contracts.estimate_rpc AND contracts.cancellation_base
  AND contracts.comodato_sync AND contracts.wholesale_sync
)::TEXT
FROM contracts
UNION ALL
SELECT 'authorship_columns', (
  columns.movement_scheduled_at AND columns.movement_origin_order
  AND columns.wholesale_created_by AND columns.wholesale_scheduled_at
)::TEXT
FROM columns
UNION ALL
SELECT 'historical_commissions_untouched', (historical.legacy_rows_with_split_metadata = 0)::TEXT
FROM historical;

SELECT
  coalesce(owner_profile.commercial_alias, owner_profile.full_name) AS portfolio_owner,
  coalesce(shared_profile.commercial_alias, shared_profile.full_name) AS shared_user,
  count(*) AS shared_partner_count,
  count(*) FILTER (WHERE lower(btrim(partner.partner_model::TEXT)) = 'comodato') AS comodato_count,
  count(*) FILTER (WHERE lower(btrim(partner.partner_model::TEXT)) = 'mayoreo') AS mayoreo_count
FROM public.commercial_partner_shared_access AS shared
JOIN public.commercial_partners AS partner ON partner.id = shared.partner_id
LEFT JOIN public.user_profiles AS owner_profile ON owner_profile.id = partner.assigned_to
LEFT JOIN public.user_profiles AS shared_profile ON shared_profile.id = shared.user_id
WHERE shared.active
  AND shared_profile.id = 'b5fe98b7-d5ff-457e-8176-ed66a13af84b'::UUID
  AND owner_profile.id = '682568c5-4339-4af5-85ef-71c8b2febd59'::UUID
GROUP BY 1, 2;

ROLLBACK;
