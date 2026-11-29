-- Read-only post-deployment verifier for the audited November POS refunds.
-- It simulates an authenticated admin only to call the protected RPC. It does
-- not create, update, or delete business data.

BEGIN;

DO $select_admin$
DECLARE
  v_admin_id UUID;
BEGIN
  SELECT profile.id INTO v_admin_id
  FROM public.user_profiles profile
  WHERE profile.role = 'admin' AND profile.is_active
  ORDER BY profile.id
  LIMIT 1;

  IF v_admin_id IS NULL THEN
    RAISE EXCEPTION 'No active admin exists for the available-funds verification';
  END IF;

  PERFORM set_config('request.jwt.claim.sub', v_admin_id::TEXT, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
END;
$select_admin$;

SET LOCAL ROLE authenticated;

WITH contract AS (
  SELECT pg_get_functiondef(
    'public.finance_month_available_funds_v2(date)'::REGPROCEDURE
  ) AS definition
), snapshot AS (
  SELECT public.finance_month_available_funds_v2(DATE '2026-11-01') AS value
), branch_totals AS (
  SELECT
    lower(COALESCE(branch->>'branch_name', '')) AS branch_name,
    (branch->>'count')::INTEGER AS refund_count,
    (branch->>'amount_mxn')::NUMERIC AS refund_amount
  FROM snapshot
  CROSS JOIN LATERAL jsonb_array_elements(
    COALESCE(snapshot.value #> '{informational,pos_refunds_by_branch}', '[]'::JSONB)
  ) branch
), observed AS (
  SELECT
    (snapshot.value #>> '{informational,pos_refunds_applied_count}')::INTEGER AS refund_count,
    (snapshot.value #>> '{outflows,pos_refunds_mxn}')::NUMERIC AS refund_amount,
    (snapshot.value #>> '{inflows,pos_collections_mxn}')::NUMERIC AS pos_gross,
    (snapshot.value #>> '{inflows,pos_net_collections_mxn}')::NUMERIC AS pos_net,
    (snapshot.value ->> 'known_available_mxn')::NUMERIC AS balance_after,
    (snapshot.value ->> 'known_available_mxn')::NUMERIC
      + (snapshot.value #>> '{outflows,pos_refunds_mxn}')::NUMERIC AS same_dataset_balance_before,
    COALESCE((SELECT SUM(refund_amount) FROM branch_totals
      WHERE branch_name LIKE '%chipitl%'), 0) AS chipitlan_amount,
    COALESCE((SELECT SUM(refund_amount) FROM branch_totals
      WHERE branch_name LIKE '%aurrera%'), 0) AS aurrera_amount
  FROM snapshot
), expected AS (
  SELECT
    7::INTEGER AS expected_refund_count,
    765::NUMERIC AS expected_refund_amount,
    410::NUMERIC AS expected_chipitlan_amount,
    355::NUMERIC AS expected_aurrera_amount,
    37389::NUMERIC AS expected_pos_gross,
    36624::NUMERIC AS expected_pos_net,
    17081.14::NUMERIC AS expected_balance_before,
    16316.14::NUMERIC AS expected_balance_after
)
SELECT
  expected.*,
  observed.refund_count AS observed_refund_count,
  observed.refund_amount AS observed_refund_amount,
  observed.chipitlan_amount AS observed_chipitlan_amount,
  observed.aurrera_amount AS observed_aurrera_amount,
  observed.pos_gross AS observed_pos_gross,
  observed.pos_net AS observed_pos_net,
  observed.same_dataset_balance_before AS observed_same_dataset_balance_before,
  observed.balance_after AS observed_balance_after,
  contract.definition LIKE '%DISTINCT ON (refund.sale_id)%'
    AND contract.definition LIKE '%refund.sale_id = sale.id%'
    AND contract.definition LIKE '%pos_net_collections_mxn%'
    AND contract.definition LIKE '%pos_refunds_mxn%'
    AS structural_checks_passed,
  observed.refund_count = expected.expected_refund_count
    AND observed.refund_amount = expected.expected_refund_amount
    AND observed.chipitlan_amount = expected.expected_chipitlan_amount
    AND observed.aurrera_amount = expected.expected_aurrera_amount
    AS audited_seven_records_match,
  observed.pos_gross - observed.refund_amount = observed.pos_net
    AND observed.same_dataset_balance_before - observed.refund_amount = observed.balance_after
    AS same_dataset_delta_matches,
  observed.pos_gross = expected.expected_pos_gross
    AND observed.pos_net = expected.expected_pos_net
    AND observed.same_dataset_balance_before = expected.expected_balance_before
    AND observed.balance_after = expected.expected_balance_after
    AS captured_screenshot_totals_match
FROM contract
CROSS JOIN observed
CROSS JOIN expected;

RESET ROLE;
ROLLBACK;
