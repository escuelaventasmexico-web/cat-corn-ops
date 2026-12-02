BEGIN;

CREATE FUNCTION public.finance_period_registered_outflows(
  p_from DATE,
  p_to DATE,
  p_include_card_detail BOOLEAN DEFAULT true
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_paid_expenses NUMERIC;
  v_card_payments NUMERIC;
  v_card_detail JSONB;
BEGIN
  IF public.finance_has_available_funds_access() IS NOT TRUE THEN
    RAISE EXCEPTION 'Authorized Finanzas access is required.' USING ERRCODE = '42501';
  END IF;

  IF p_from > p_to THEN
    RAISE EXCEPTION 'p_from must be on or before p_to.' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(SUM(expense.amount_mxn), 0)
  INTO v_paid_expenses
  FROM public.expenses expense
  LEFT JOIN LATERAL (
    SELECT entry.liquidity_treatment
    FROM public.finance_expense_liquidity_adjustments entry
    WHERE entry.expense_id = expense.id
    ORDER BY entry.created_at DESC, entry.id DESC
    LIMIT 1
  ) adjustment ON true
  WHERE (p_from IS NULL OR expense.expense_date >= p_from)
    AND (p_to IS NULL OR expense.expense_date <= p_to)
    AND COALESCE(adjustment.liquidity_treatment, expense.liquidity_treatment) = 'IMMEDIATE';

  SELECT COALESCE(SUM(payment.amount_mxn), 0),
    COALESCE(jsonb_agg(jsonb_build_object(
      'id', payment.id,
      'payment_date', payment.payment_date,
      'card_name', card.name,
      'amount_mxn', payment.amount_mxn,
      'source_instrument', payment.source_instrument
    ) ORDER BY payment.payment_date DESC, payment.id) FILTER (WHERE p_include_card_detail), '[]'::JSONB)
  INTO v_card_payments, v_card_detail
  FROM public.finance_credit_card_payments payment
  LEFT JOIN public.finance_credit_cards card ON card.id = payment.credit_card_id
  WHERE (p_from IS NULL OR payment.payment_date >= p_from)
    AND (p_to IS NULL OR payment.payment_date <= p_to)
    AND payment.status = 'POSTED';

  RETURN jsonb_build_object(
    'paid_expenses_mxn', v_paid_expenses,
    'card_payments_mxn', v_card_payments,
    'total_mxn', v_paid_expenses + v_card_payments,
    'card_payments', v_card_detail
  );
END;
$$;

REVOKE ALL ON FUNCTION public.finance_period_registered_outflows(DATE, DATE, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.finance_period_registered_outflows(DATE, DATE, BOOLEAN) TO authenticated;

CREATE OR REPLACE FUNCTION public.finance_month_registered_outflows(p_month_start DATE)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  IF public.finance_has_available_funds_access() IS NOT TRUE THEN
    RAISE EXCEPTION 'Authorized Finanzas access is required.' USING ERRCODE = '42501';
  END IF;

  IF p_month_start IS NULL OR p_month_start <> date_trunc('month', p_month_start)::DATE THEN
    RAISE EXCEPTION 'p_month_start must be the first day of a month.' USING ERRCODE = '22023';
  END IF;

  RETURN public.finance_period_registered_outflows(
    p_month_start, (p_month_start + INTERVAL '1 month')::DATE - 1, false
  ) - 'card_payments';
END;
$$;

COMMIT;
