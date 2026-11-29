-- CAT CORN · Dinero disponible: devoluciones POS vinculadas por venta
-- REVISAR antes de aplicar manualmente en Supabase SQL Editor.
-- Alcance: reemplaza únicamente finance_month_available_funds_v2(date).
-- No modifica ventas, devoluciones, retiros, gastos, saldos iniciales ni Historial.

BEGIN;

DO $preflight$
BEGIN
  IF TO_REGPROCEDURE('public.finance_month_available_funds_v2(date)') IS NULL
     OR TO_REGPROCEDURE('public.finance_month_available_funds(date)') IS NULL
     OR TO_REGCLASS('public.refunds_log') IS NULL THEN
    RAISE EXCEPTION 'The active available-funds V2 RPC, its base RPC, and refunds_log are required';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'refunds_log'
      AND column_name IN ('sale_id', 'amount', 'created_at')
    GROUP BY table_schema, table_name
    HAVING COUNT(*) = 3
  ) THEN
    RAISE EXCEPTION 'refunds_log must expose sale_id, amount, and created_at';
  END IF;

  IF POSITION(
    'v_opening_amount + v_pos + v_b2b - v_expenses - v_card_payments'
    IN pg_get_functiondef('public.finance_month_available_funds(date)'::REGPROCEDURE)
  ) = 0 THEN
    RAISE EXCEPTION 'The base available-funds formula changed; verify that POS refunds are not already applied before replacing V2';
  END IF;
END;
$preflight$;

CREATE OR REPLACE FUNCTION public.finance_month_available_funds_v2(p_month_start DATE)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_base JSONB;
  v_result JSONB;
  v_limitations JSONB;
  v_opening_id UUID;
  v_cutoff_date DATE;
  v_month_end DATE;
  v_order_count INTEGER := 0;
  v_order_cash NUMERIC := 0;
  v_order_card NUMERIC := 0;
  v_order_transfer NUMERIC := 0;
  v_order_total NUMERIC := 0;
  v_unreconciled_count INTEGER := 0;
  v_unreconciled_amount NUMERIC := 0;
  v_voided_count INTEGER := 0;
  v_voided_amount NUMERIC := 0;
  v_refund_count INTEGER := 0;
  v_refund_amount NUMERIC := 0;
  v_refund_pending_count INTEGER := 0;
  v_refund_pending_amount NUMERIC := 0;
  v_refunds_by_branch JSONB := '[]'::JSONB;
  v_ambiguous_movements JSONB := '[]'::JSONB;
  v_ambiguous_count INTEGER := 0;
  v_ambiguous_amount NUMERIC := 0;
  v_pos_gross NUMERIC := 0;
  v_pos_net NUMERIC := 0;
  v_known NUMERIC;
  v_exact BOOLEAN;
BEGIN
  IF public.finance_has_available_funds_access() IS NOT TRUE THEN
    RAISE EXCEPTION 'Authorized Finanzas access is required.' USING ERRCODE = '42501';
  END IF;

  IF p_month_start IS NULL
     OR p_month_start <> date_trunc('month', p_month_start)::DATE THEN
    RAISE EXCEPTION 'p_month_start must be the first day of a month.';
  END IF;

  -- The base contract remains the source for POS, B2B, expenses, card
  -- payments, and opening-day decisions. This wrapper adds paid orders and
  -- applies each POS refund effect exactly once.
  v_base := public.finance_month_available_funds(p_month_start);

  SELECT opening.id, opening.cutoff_business_date
  INTO v_opening_id, v_cutoff_date
  FROM public.finance_month_opening_balances opening
  WHERE opening.month_start = p_month_start;

  IF NOT FOUND THEN
    v_result := jsonb_set(
      v_base,
      '{inflows}',
      COALESCE(v_base->'inflows', '{}'::JSONB) || jsonb_build_object(
        'pos_net_collections_mxn', 0,
        'order_collections_mxn', 0,
        'order_collections_by_method', jsonb_build_object(
          'count', 0, 'cash_mxn', 0, 'card_mxn', 0, 'transfer_mxn', 0
        )
      ),
      true
    );
    v_result := jsonb_set(
      v_result,
      '{outflows}',
      COALESCE(v_result->'outflows', '{}'::JSONB)
        || jsonb_build_object('pos_refunds_mxn', 0),
      true
    );
    RETURN jsonb_set(
      v_result,
      '{informational}',
      COALESCE(v_result->'informational', '{}'::JSONB) || jsonb_build_object(
        'pos_refunds_applied_count', 0,
        'pos_refunds_by_branch', '[]'::JSONB
      ),
      true
    );
  END IF;

  v_month_end := (p_month_start + INTERVAL '1 month')::DATE;

  -- Orders are unchanged from the reviewed V2 contract. A row exists only
  -- after checkout, and the source is disjoint from direct POS sales.
  SELECT
    COUNT(*) FILTER (
      WHERE upper(sale.payment_method::TEXT) IN ('CASH','CARD','TRANSFER','MIXED')),
    COALESCE(SUM(CASE upper(sale.payment_method::TEXT)
      WHEN 'CASH' THEN COALESCE(NULLIF(sale.cash_amount, 0), sale.total)
      WHEN 'MIXED' THEN COALESCE(sale.cash_amount, 0)
      ELSE 0 END), 0),
    COALESCE(SUM(CASE upper(sale.payment_method::TEXT)
      WHEN 'CARD' THEN COALESCE(NULLIF(sale.card_amount, 0), sale.total)
      WHEN 'MIXED' THEN COALESCE(sale.card_amount, 0)
      ELSE 0 END), 0),
    COALESCE(SUM(CASE upper(sale.payment_method::TEXT)
      WHEN 'TRANSFER' THEN COALESCE(NULLIF(sale.transfer_amount, 0), sale.total)
      WHEN 'MIXED' THEN COALESCE(sale.transfer_amount, 0)
      ELSE 0 END), 0),
    COUNT(*) FILTER (
      WHERE COALESCE(upper(sale.payment_method::TEXT), '') NOT IN ('CASH','CARD','TRANSFER','MIXED')),
    COALESCE(SUM(sale.total) FILTER (
      WHERE COALESCE(upper(sale.payment_method::TEXT), '') NOT IN ('CASH','CARD','TRANSFER','MIXED')), 0)
  INTO
    v_order_count, v_order_cash, v_order_card, v_order_transfer,
    v_unreconciled_count, v_unreconciled_amount
  FROM public.sales sale
  WHERE (sale.created_at AT TIME ZONE 'America/Mexico_City')::DATE < v_month_end
    AND public.finance_is_after_opening(
      v_opening_id,
      v_cutoff_date,
      (sale.created_at AT TIME ZONE 'America/Mexico_City')::DATE,
      'ORDER_SALE',
      sale.id
    ) IS TRUE
    AND lower(COALESCE(sale.sale_origin, '')) = 'order';

  v_order_total := round((v_order_cash + v_order_card + v_order_transfer)::NUMERIC, 2);

  -- A linked refunds_log row is the auditable evidence of a real refund.
  -- DISTINCT ON makes sale_id the idempotency boundary even if historical
  -- data contains duplicate log rows. A refunded sale with no linked log is
  -- treated as voided/not collected: its original collection is excluded and
  -- no fictional cash withdrawal is created.
  WITH linked_refunds AS (
    SELECT DISTINCT ON (refund.sale_id)
      refund.sale_id,
      refund.amount::NUMERIC AS refund_amount,
      refund.created_at AS refunded_at
    FROM public.refunds_log refund
    ORDER BY refund.sale_id, refund.created_at, refund.id
  ), effects AS (
    SELECT
      sale.id AS sale_id,
      sale.branch_id,
      COALESCE(branch.name, 'Histórica / sin sucursal') AS branch_name,
      (sale.created_at AT TIME ZONE 'America/Mexico_City')::DATE AS sale_business_date,
      (COALESCE(refund.refunded_at, sale.refunded_at)
        AT TIME ZONE 'America/Mexico_City')::DATE AS refund_business_date,
      CASE upper(sale.payment_method::TEXT)
        WHEN 'CASH' THEN COALESCE(NULLIF(sale.cash_amount, 0), sale.total)
        WHEN 'CARD' THEN COALESCE(NULLIF(sale.card_amount, 0), sale.total)
        WHEN 'TRANSFER' THEN COALESCE(NULLIF(sale.transfer_amount, 0), sale.total)
        WHEN 'MIXED' THEN COALESCE(sale.cash_amount, 0)
          + COALESCE(sale.card_amount, 0)
          + COALESCE(sale.transfer_amount, 0)
        ELSE 0
      END::NUMERIC AS collection_amount,
      refund.refund_amount,
      refund.sale_id IS NOT NULL AS has_linked_refund
    FROM public.sales sale
    LEFT JOIN linked_refunds refund ON refund.sale_id = sale.id
    LEFT JOIN public.branches branch ON branch.id = sale.branch_id
    WHERE COALESCE(sale.is_refunded, false)
      AND lower(COALESCE(sale.sale_origin, 'pos')) = 'pos'
      AND upper(sale.payment_method::TEXT) IN ('CASH','CARD','TRANSFER','MIXED')
  ), classified AS (
    SELECT effect.*,
      public.finance_is_after_opening(
        v_opening_id, v_cutoff_date, effect.sale_business_date,
        'POS_SALE', effect.sale_id
      ) AS sale_after_opening,
      CASE WHEN effect.has_linked_refund THEN public.finance_is_after_opening(
        v_opening_id, v_cutoff_date, effect.refund_business_date,
        'POS_REFUND', effect.sale_id
      ) ELSE NULL END AS refund_after_opening
    FROM effects effect
  ), branch_totals AS (
    SELECT
      effect.branch_id,
      effect.branch_name,
      COUNT(*)::INTEGER AS refund_count,
      round(SUM(effect.refund_amount)::NUMERIC, 2) AS refund_amount
    FROM classified effect
    WHERE effect.has_linked_refund
      AND effect.refund_business_date < v_month_end
      AND effect.refund_after_opening IS TRUE
    GROUP BY effect.branch_id, effect.branch_name
  )
  SELECT
    COUNT(*) FILTER (
      WHERE NOT effect.has_linked_refund
        AND effect.sale_business_date < v_month_end
        AND effect.sale_after_opening IS TRUE),
    COALESCE(SUM(effect.collection_amount) FILTER (
      WHERE NOT effect.has_linked_refund
        AND effect.sale_business_date < v_month_end
        AND effect.sale_after_opening IS TRUE), 0),
    COUNT(*) FILTER (
      WHERE effect.has_linked_refund
        AND effect.refund_business_date < v_month_end
        AND effect.refund_after_opening IS TRUE),
    COALESCE(SUM(effect.refund_amount) FILTER (
      WHERE effect.has_linked_refund
        AND effect.refund_business_date < v_month_end
        AND effect.refund_after_opening IS TRUE), 0),
    COUNT(*) FILTER (
      WHERE effect.has_linked_refund
        AND (effect.refund_business_date IS NULL
          OR effect.refund_business_date < v_month_end)
        AND (effect.refund_business_date IS NULL
          OR effect.refund_after_opening IS NULL)),
    COALESCE(SUM(effect.refund_amount) FILTER (
      WHERE effect.has_linked_refund
        AND (effect.refund_business_date IS NULL
          OR effect.refund_business_date < v_month_end)
        AND (effect.refund_business_date IS NULL
          OR effect.refund_after_opening IS NULL)), 0),
    COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'branch_id', branch_total.branch_id,
        'branch_name', branch_total.branch_name,
        'count', branch_total.refund_count,
        'amount_mxn', branch_total.refund_amount
      ) ORDER BY branch_total.branch_name)
      FROM branch_totals branch_total
    ), '[]'::JSONB)
  INTO
    v_voided_count, v_voided_amount,
    v_refund_count, v_refund_amount,
    v_refund_pending_count, v_refund_pending_amount,
    v_refunds_by_branch
  FROM classified effect;

  -- The base POS amount is gross. Only unlogged voids are removed from that
  -- gross figure. Logged refunds stay visible as gross collections and are
  -- subtracted once as their own effective-dated outflow.
  v_pos_gross := round(((v_base #>> '{inflows,pos_collections_mxn}')::NUMERIC
    - v_voided_amount)::NUMERIC, 2);
  v_pos_net := round((v_pos_gross - v_refund_amount)::NUMERIC, 2);
  v_known := round(((v_base->>'known_available_mxn')::NUMERIC
    - v_voided_amount - v_refund_amount + v_order_total)::NUMERIC, 2);

  -- The base RPC cannot distinguish a void from a paid refund and therefore
  -- emits POS_REFUND as an ambiguous movement for both. Keep real linked
  -- refund events, but remove that second event for an unlogged void: its
  -- opening-day POS_SALE decision already governs the original collection.
  SELECT
    COALESCE(jsonb_agg(movement.value ORDER BY movement.ordinality), '[]'::JSONB),
    COUNT(*),
    COALESCE(SUM((movement.value->>'amount_mxn')::NUMERIC), 0)
  INTO v_ambiguous_movements, v_ambiguous_count, v_ambiguous_amount
  FROM jsonb_array_elements(
    COALESCE(v_base->'ambiguous_movements', '[]'::JSONB)
  ) WITH ORDINALITY AS movement(value, ordinality)
  WHERE movement.value->>'source_type' <> 'POS_REFUND'
    OR EXISTS (
      SELECT 1
      FROM public.refunds_log refund
      WHERE refund.sale_id = (movement.value->>'source_id')::UUID
    );

  v_limitations := COALESCE(v_base->'limitations', '{}'::JSONB)
    || jsonb_build_object(
      'ambiguous_cutoff_movements', jsonb_build_object(
        'count', v_ambiguous_count,
        'amount_mxn', round(v_ambiguous_amount, 2)
      ),
      'refunded_pos_sales', jsonb_build_object(
        'count', v_refund_pending_count,
        'amount_mxn', round(v_refund_pending_amount, 2)
      ),
      'order_sales', jsonb_build_object(
        'count', v_unreconciled_count,
        'amount_mxn', round(v_unreconciled_amount, 2)
      )
    );

  v_exact :=
    COALESCE((v_limitations->'ambiguous_cutoff_movements'->>'count')::INTEGER, 0) = 0
    AND COALESCE((v_limitations->'pending_expenses'->>'count')::INTEGER, 0) = 0
    AND COALESCE((v_limitations->'refunded_pos_sales'->>'count')::INTEGER, 0) = 0
    AND COALESCE((v_limitations->'order_sales'->>'count')::INTEGER, 0) = 0
    AND COALESCE((v_limitations->'delivery_sales'->>'count')::INTEGER, 0) = 0
    AND COALESCE((v_limitations->'unsupported_pos_payments'->>'count')::INTEGER, 0) = 0;

  v_result := jsonb_set(
    v_base,
    '{inflows}',
    COALESCE(v_base->'inflows', '{}'::JSONB) || jsonb_build_object(
      'pos_collections_mxn', v_pos_gross,
      'pos_net_collections_mxn', v_pos_net,
      'order_collections_mxn', v_order_total,
      'order_collections_by_method', jsonb_build_object(
        'count', v_order_count,
        'cash_mxn', round(v_order_cash, 2),
        'card_mxn', round(v_order_card, 2),
        'transfer_mxn', round(v_order_transfer, 2)
      )
    ),
    true
  );
  v_result := jsonb_set(
    v_result,
    '{outflows}',
    COALESCE(v_result->'outflows', '{}'::JSONB) || jsonb_build_object(
      'pos_refunds_mxn', round(v_refund_amount, 2)
    ),
    true
  );
  v_result := jsonb_set(
    v_result,
    '{informational}',
    COALESCE(v_result->'informational', '{}'::JSONB) || jsonb_build_object(
      'pos_refunds_applied_count', v_refund_count,
      'pos_refunds_by_branch', v_refunds_by_branch,
      'pos_voided_without_collection_count', v_voided_count,
      'pos_voided_without_collection_mxn', round(v_voided_amount, 2)
    ),
    true
  );
  v_result := jsonb_set(
    v_result, '{ambiguous_movements}', v_ambiguous_movements, true
  );
  v_result := jsonb_set(v_result, '{limitations}', v_limitations, true);
  v_result := jsonb_set(v_result, '{known_available_mxn}', to_jsonb(v_known), true);
  v_result := jsonb_set(
    v_result,
    '{available_mxn}',
    CASE WHEN v_exact THEN to_jsonb(v_known) ELSE 'null'::JSONB END,
    true
  );
  v_result := jsonb_set(v_result, '{is_exact}', to_jsonb(v_exact), true);
  v_result := jsonb_set(
    v_result,
    '{status}',
    to_jsonb((CASE WHEN v_exact THEN 'EXACT' ELSE 'INCOMPLETE' END)::TEXT),
    true
  );

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.finance_month_available_funds_v2(DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.finance_month_available_funds_v2(DATE) TO authenticated;

COMMENT ON FUNCTION public.finance_month_available_funds_v2(DATE) IS
  'Available funds with paid orders and one POS-refund effect per sales.id/refunds_log.sale_id; unlogged voids exclude the original collection and logged refunds use their effective date.';

COMMIT;
