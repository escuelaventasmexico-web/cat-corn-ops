BEGIN;

ALTER TABLE public.monthly_targets
  ADD COLUMN chipitlan_target_mxn NUMERIC(10, 2),
  ADD COLUMN aurrera_target_mxn NUMERIC(10, 2),
  ADD CONSTRAINT monthly_targets_branch_amounts_check CHECK (
    (chipitlan_target_mxn IS NULL AND aurrera_target_mxn IS NULL)
    OR (chipitlan_target_mxn IS NOT NULL AND aurrera_target_mxn IS NOT NULL
      AND chipitlan_target_mxn >= 0 AND aurrera_target_mxn >= 0
      AND sales_target_mxn = chipitlan_target_mxn + aurrera_target_mxn)
  );

-- Restrict writes even if permissive legacy policies are still present.
CREATE POLICY monthly_targets_admin_insert ON public.monthly_targets
  AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK (public.finance_has_available_funds_access());
CREATE POLICY monthly_targets_admin_update ON public.monthly_targets
  AS RESTRICTIVE FOR UPDATE TO authenticated
  USING (public.finance_has_available_funds_access()) WITH CHECK (public.finance_has_available_funds_access());
CREATE POLICY monthly_targets_admin_delete ON public.monthly_targets
  AS RESTRICTIVE FOR DELETE TO authenticated USING (public.finance_has_available_funds_access());

-- Preserve notes on a previously configured December target. Earlier months
-- retain their legacy global amounts and notes.
INSERT INTO public.monthly_targets (month_start, sales_target_mxn, chipitlan_target_mxn, aurrera_target_mxn)
VALUES (DATE '2026-12-01', 51000, 20500, 30500)
ON CONFLICT (month_start) DO UPDATE SET
  sales_target_mxn = EXCLUDED.sales_target_mxn,
  chipitlan_target_mxn = EXCLUDED.chipitlan_target_mxn,
  aurrera_target_mxn = EXCLUDED.aurrera_target_mxn;

CREATE FUNCTION public.finance_month_branch_target_progress(p_month_start DATE)
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO ''
AS $$
DECLARE
  v_end DATE;
BEGIN
  IF public.finance_has_available_funds_access() IS NOT TRUE THEN
    RAISE EXCEPTION 'Authorized Finanzas access is required.' USING ERRCODE = '42501';
  END IF;
  IF p_month_start IS NULL OR p_month_start <> date_trunc('month', p_month_start)::DATE THEN
    RAISE EXCEPTION 'Selecciona el primer día del mes.' USING ERRCODE = '22023';
  END IF;

  v_end := LEAST((p_month_start + INTERVAL '1 month')::DATE,
    (CURRENT_TIMESTAMP AT TIME ZONE 'America/Mexico_City')::DATE + 1);

  RETURN (
    WITH amounts AS (
      SELECT CASE
        -- Checkout de Pedidos omite branch_id. El Chipitlán por defecto solo
        -- cuenta si la venta tiene una caja vinculada en esa sucursal.
        WHEN (lower(sale.sale_origin) = 'order' OR sale.promotion_code = 'ORDER_CHECKOUT')
          AND branch.code IS DISTINCT FROM 'aurrera_la_luna_02'
          AND (branch.code IS DISTINCT FROM 'chipitlan_01' OR session.id IS NULL) THEN 'orders'
        WHEN branch.code IN ('chipitlan_01', 'aurrera_la_luna_02') THEN branch.code
        WHEN lower(sale.sale_origin) = 'delivery' THEN 'delivery'
        ELSE 'other'
      END AS bucket, COALESCE(SUM(sale.total), 0) AS amount
      FROM public.sales sale
      LEFT JOIN public.branches branch ON branch.id = sale.branch_id
      LEFT JOIN public.cash_register_sessions session ON session.id = sale.cash_session_id
        AND session.branch_id = sale.branch_id
      -- Same business dates and net-sales/refund rule as finance_month_summary.
      WHERE (sale.created_at AT TIME ZONE 'America/Mexico_City')::DATE >= p_month_start
        AND (sale.created_at AT TIME ZONE 'America/Mexico_City')::DATE < v_end
        AND sale.is_refunded = FALSE
      GROUP BY 1
    )
    SELECT jsonb_build_object(
      'chipitlan_target_mxn', target.chipitlan_target_mxn,
      'aurrera_target_mxn', target.aurrera_target_mxn,
      'sales', COALESCE((SELECT jsonb_object_agg(bucket, amount) FROM amounts), '{}'::JSONB)
    )
    FROM (VALUES (p_month_start)) AS period(month_start)
    LEFT JOIN public.monthly_targets target USING (month_start)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.finance_month_branch_target_progress(DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.finance_month_branch_target_progress(DATE) TO authenticated;

COMMIT;
