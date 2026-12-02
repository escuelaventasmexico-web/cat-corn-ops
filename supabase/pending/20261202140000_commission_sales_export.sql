BEGIN;

CREATE FUNCTION public.commission_sales_export(p_seller_id UUID, p_month_start DATE)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
SET timezone TO 'UTC'
AS $$
DECLARE
  v_role TEXT := public.current_commercial_role();
  v_start TIMESTAMPTZ;
  v_end TIMESTAMPTZ;
BEGIN
  IF auth.uid() IS NULL OR p_seller_id IS NULL OR NOT COALESCE(
    v_role = 'admin' OR (v_role IN ('vendedora', 'socios_comerciales') AND p_seller_id = auth.uid()), false
  ) THEN
    RAISE EXCEPTION 'No tienes permiso para exportar estas comisiones.' USING ERRCODE = '42501';
  END IF;
  IF p_month_start IS NULL OR p_month_start <> date_trunc('month', p_month_start)::DATE THEN
    RAISE EXCEPTION 'Selecciona el primer día del mes.' USING ERRCODE = '22023';
  END IF;

  v_start := p_month_start::TIMESTAMP AT TIME ZONE 'America/Mexico_City';
  v_end := (p_month_start + INTERVAL '1 month') AT TIME ZONE 'America/Mexico_City';

  RETURN (
    WITH movements AS (
      SELECT event.*,
        CASE event.source_type
          WHEN 'comodato_sale' THEN 'comodato'
          WHEN 'wholesale_sale' THEN 'mayoreo'
          WHEN 'piece_sale' THEN 'pieza'
          WHEN 'pos_sale' THEN 'pos'
          WHEN 'prospect_origin_sale' THEN event.metadata->>'commercial_scheme'
          WHEN 'shared_order_estimate' THEN event.metadata->>'operation_type'
        END AS mode
      FROM public.v_commission_events_effective event
      WHERE event.seller_id = p_seller_id AND event.status <> 'cancelled'
        AND event.earned_at >= v_start AND event.earned_at < v_end
    ), lines AS (
      SELECT event.id,
        CASE WHEN event.source_type <> 'shared_order_estimate' THEN
          COALESCE(movement.movement_date::DATE, orders.order_date::DATE,
            piece.sale_date::DATE, (pos.created_at AT TIME ZONE 'America/Mexico_City')::DATE)
        END AS sale_date,
        (event.earned_at AT TIME ZONE 'America/Mexico_City')::DATE AS earned_date,
        COALESCE(NULLIF(event.source_folio, ''), orders.order_folio, piece.folio,
          event.source_id::TEXT) AS folio,
        partner.business_name AS partner_name,
        COALESCE(event.mode, CASE WHEN movement.id IS NOT NULL THEN 'comodato' END) AS mode,
        event.source_type,
        (event.source_id IS NOT NULL AND COALESCE(event.mode IN ('comodato', 'mayoreo', 'pieza', 'pos'), false))
          OR movement.id IS NOT NULL AS sale_linked,
        event.product_name,
        event.product_variant,
        event.product_size,
        CASE WHEN event.source_type = 'pos_sale' AND event.metadata->>'promotion_code' = 'GATO_MAYOR_3X2'
          THEN event.quantity * 3 ELSE event.quantity END AS quantity,
        CASE WHEN event.source_type = 'pos_sale' AND event.metadata->>'promotion_code' = 'GATO_MAYOR_3X2'
          THEN NULL ELSE event.unit_commission END AS unit_commission,
        event.commission_amount,
        event.status,
        COALESCE(NULLIF(btrim(event.metadata->>'description'), ''),
          CASE WHEN event.metadata->>'adjustment_type' = 'extra_day' THEN 'Día extra' END,
          NULLIF(btrim(event.product_name), '')) AS description
      FROM movements event
      LEFT JOIN public.commercial_partners partner ON partner.id = event.partner_id
      LEFT JOIN public.commercial_partner_movements movement ON movement.id = event.source_id
        AND (event.mode = 'comodato' OR event.source_type IN ('conversion_bonus', 'prospect_conversion_bonus'))
      LEFT JOIN public.wholesale_orders orders ON event.mode = 'mayoreo' AND orders.id = event.source_id
      LEFT JOIN public.seller_piece_sales piece ON event.mode = 'pieza' AND piece.id = event.source_id
      LEFT JOIN public.sales pos ON event.mode = 'pos' AND pos.id = event.source_id
    )
    SELECT jsonb_build_object(
      'seller_name', (SELECT profile.full_name FROM public.user_profiles profile WHERE profile.id = p_seller_id),
      'month_start', p_month_start,
      'generated_total', COALESCE((SELECT summary.generated_total
        FROM public.v_seller_commission_monthly_summary summary
        WHERE summary.seller_id = p_seller_id AND summary.month_start = p_month_start), 0),
      'lines', COALESCE((SELECT jsonb_agg(to_jsonb(line) ORDER BY line.earned_date, line.id) FROM lines line), '[]'::JSONB)
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.commission_sales_export(UUID, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.commission_sales_export(UUID, DATE) TO authenticated;

COMMIT;
