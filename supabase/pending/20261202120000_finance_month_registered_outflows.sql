BEGIN;

CREATE FUNCTION public.finance_month_registered_outflows(p_month_start DATE)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_month_end DATE;
  v_paid_expenses NUMERIC;
  v_card_payments NUMERIC;
BEGIN
  IF public.finance_has_available_funds_access() IS NOT TRUE THEN
    RAISE EXCEPTION 'Authorized Finanzas access is required.' USING ERRCODE = '42501';
  END IF;

  IF p_month_start IS NULL OR p_month_start <> date_trunc('month', p_month_start)::DATE THEN
    RAISE EXCEPTION 'p_month_start must be the first day of a month.' USING ERRCODE = '22023';
  END IF;

  v_month_end := (p_month_start + INTERVAL '1 month')::DATE;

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
  WHERE expense.expense_date >= p_month_start AND expense.expense_date < v_month_end
    AND COALESCE(adjustment.liquidity_treatment, expense.liquidity_treatment) = 'IMMEDIATE';

  SELECT COALESCE(SUM(payment.amount_mxn), 0)
  INTO v_card_payments
  FROM public.finance_credit_card_payments payment
  WHERE payment.payment_date >= p_month_start AND payment.payment_date < v_month_end
    AND payment.status = 'POSTED';

  RETURN jsonb_build_object(
    'paid_expenses_mxn', v_paid_expenses,
    'card_payments_mxn', v_card_payments,
    'total_mxn', v_paid_expenses + v_card_payments
  );
END;
$$;

REVOKE ALL ON FUNCTION public.finance_month_registered_outflows(DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.finance_month_registered_outflows(DATE) TO authenticated;

COMMENT ON FUNCTION public.finance_month_registered_outflows(DATE) IS
  'Salidas registradas por fecha del mes calendario, independientes del saldo inicial y su corte.';

COMMIT;
