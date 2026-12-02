-- Flujo compartido para la cartera de Gerardo atendida por Angelica.
--
-- Esta migracion NO se aplica automaticamente. Mantiene assigned_to como el
-- responsable de la cartera, registra la atencion compartida por socio y
-- postprocesa los sincronizadores existentes de comisiones. Solo las operaciones
-- nuevas, selladas despues de instalar esta migracion, pueden dividirse 50/50.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.commercial_partners') IS NULL
     OR to_regclass('public.commercial_partner_movements') IS NULL
     OR to_regclass('public.wholesale_orders') IS NULL
     OR to_regclass('public.commission_events') IS NULL
     OR to_regprocedure('public.sync_comodato_commissions_for_movement(uuid)') IS NULL
     OR to_regprocedure('public.sync_wholesale_commissions_for_order(uuid)') IS NULL
     OR to_regprocedure('public.admin_cancel_wholesale_order(uuid,text,text)') IS NULL
     OR to_regprocedure('public._commercial_delivery_actor(uuid,boolean)') IS NULL THEN
    RAISE EXCEPTION 'El esquema B2B y el motor vigente de comisiones son obligatorios';
  END IF;
END;
$$;

SELECT pg_advisory_xact_lock(hashtextextended('20261201120000_shared_partner_order_attention', 0));

CREATE TABLE public.commercial_partner_shared_access (
  partner_id UUID NOT NULL REFERENCES public.commercial_partners(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.user_profiles(id) ON DELETE RESTRICT,
  access_kind TEXT NOT NULL DEFAULT 'order_support'
    CHECK (access_kind = 'order_support'),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  valid_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  valid_until TIMESTAMPTZ,
  granted_by UUID REFERENCES public.user_profiles(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (partner_id, user_id),
  CHECK (valid_until IS NULL OR valid_until > valid_from)
);

CREATE TABLE public.commercial_partner_contacts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id UUID NOT NULL REFERENCES public.commercial_partners(id) ON DELETE RESTRICT,
  contacted_by UUID NOT NULL REFERENCES public.user_profiles(id) ON DELETE RESTRICT,
  contact_method TEXT NOT NULL
    CHECK (contact_method IN ('phone', 'whatsapp', 'visit', 'email', 'other')),
  contacted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  notes TEXT NOT NULL CHECK (length(btrim(notes)) > 0),
  next_follow_up_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX commercial_partner_contacts_partner_date_idx
  ON public.commercial_partner_contacts(partner_id, contacted_at DESC);
CREATE INDEX commercial_partner_shared_access_user_idx
  ON public.commercial_partner_shared_access(user_id, active, partner_id);

ALTER TABLE public.commercial_partner_movements
  ADD COLUMN IF NOT EXISTS scheduled_by UUID REFERENCES public.user_profiles(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS scheduled_for DATE,
  ADD COLUMN IF NOT EXISTS contact_id UUID REFERENCES public.commercial_partner_contacts(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS origin_order_movement_id UUID REFERENCES public.commercial_partner_movements(id) ON DELETE RESTRICT;

ALTER TABLE public.wholesale_orders
  ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES public.user_profiles(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS scheduled_by UUID REFERENCES public.user_profiles(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS scheduled_for DATE,
  ADD COLUMN IF NOT EXISTS contact_id UUID REFERENCES public.commercial_partner_contacts(id) ON DELETE RESTRICT;

ALTER TABLE public.commission_events
  DROP CONSTRAINT IF EXISTS commission_events_source_type_check;
ALTER TABLE public.commission_events
  ADD CONSTRAINT commission_events_source_type_check CHECK (
    source_type IN (
      'comodato_sale', 'wholesale_sale', 'conversion_bonus', 'piece_sale',
      'adjustment', 'pos_sale', 'prospect_conversion_bonus',
      'prospect_origin_sale', 'shared_order_estimate'
    )
  );

COMMENT ON TABLE public.commercial_partner_shared_access IS
  'Acceso limitado a un socio sin cambiar al responsable de su cartera.';
COMMENT ON TABLE public.commercial_partner_contacts IS
  'Evidencia inmutable del contacto previo a un pedido compartido.';
COMMENT ON COLUMN public.commercial_partner_movements.origin_order_movement_id IS
  'Entrega programada que origino la liquidacion; conserva la atribucion del pedido.';

CREATE OR REPLACE FUNCTION public.can_access_commercial_partner(p_partner_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.user_profiles AS profile
    WHERE profile.id = auth.uid()
      AND profile.is_active
      AND (
        profile.role = 'admin'
        OR (
          profile.role IN ('socios_comerciales', 'vendedora')
          AND EXISTS (
            SELECT 1
            FROM public.commercial_partners AS partner
            WHERE partner.id = p_partner_id
              AND (
                (profile.role = 'socios_comerciales' AND partner.assigned_to = profile.id)
                OR EXISTS (
                  SELECT 1
                  FROM public.commercial_partner_shared_access AS shared
                  WHERE shared.partner_id = partner.id
                    AND shared.user_id = profile.id
                    AND shared.active
                    AND shared.valid_from <= now()
                    AND (shared.valid_until IS NULL OR shared.valid_until > now())
                )
              )
          )
        )
      )
  );
$$;

REVOKE ALL ON FUNCTION public.can_access_commercial_partner(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_access_commercial_partner(UUID) TO authenticated;

-- Seed revisable: exige una sola identidad activa para cada persona. No cambia
-- commercial_partners.assigned_to.
DO $$
DECLARE
  v_angelica CONSTANT UUID := 'b5fe98b7-d5ff-457e-8176-ed66a13af84b'::UUID;
  v_gerardo CONSTANT UUID := '682568c5-4339-4af5-85ef-71c8b2febd59'::UUID;
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM auth.users AS auth_user
    JOIN public.user_profiles AS profile ON profile.id = auth_user.id
    WHERE profile.id = v_angelica
      AND lower(auth_user.email) = 'angelicagut@catcorn.com.mx'
      AND profile.role = 'vendedora'
      AND profile.is_active
      AND upper(btrim(coalesce(profile.commercial_alias, ''))) = 'ANGELICA'
  ) THEN
    RAISE EXCEPTION 'La identidad real de Angelica no coincide con el perfil revisado';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM auth.users AS auth_user
    JOIN public.user_profiles AS profile ON profile.id = auth_user.id
    WHERE profile.id = v_gerardo
      AND lower(auth_user.email) = 'gerardoventas@catcorn.com'
      AND profile.role = 'socios_comerciales'
      AND profile.is_active
  ) THEN
    RAISE EXCEPTION 'La identidad real de Gerardo no coincide con el perfil revisado';
  END IF;

  INSERT INTO public.commercial_partner_shared_access (
    partner_id, user_id, access_kind, active, granted_by
  )
  SELECT partner.id, v_angelica, 'order_support', TRUE, NULL
  FROM public.commercial_partners AS partner
  WHERE partner.assigned_to = v_gerardo
    AND lower(btrim(partner.partner_model::TEXT)) IN ('comodato', 'mayoreo')
  ON CONFLICT (partner_id, user_id) DO UPDATE
  SET active = TRUE, valid_until = NULL, updated_at = now();
END;
$$;

CREATE OR REPLACE FUNCTION public.register_commercial_partner_contact(
  p_partner_id UUID,
  p_contact_method TEXT,
  p_notes TEXT,
  p_contacted_at TIMESTAMPTZ DEFAULT now(),
  p_next_follow_up_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS public.commercial_partner_contacts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor UUID := auth.uid();
  v_contact public.commercial_partner_contacts%ROWTYPE;
  v_method TEXT := lower(btrim(coalesce(p_contact_method, '')));
BEGIN
  IF v_actor IS NULL OR NOT public.can_access_commercial_partner(p_partner_id) THEN
    RAISE EXCEPTION 'No tienes acceso a este socio';
  END IF;
  IF v_method NOT IN ('phone', 'whatsapp', 'visit', 'email', 'other') THEN
    RAISE EXCEPTION 'Metodo de contacto invalido';
  END IF;
  IF nullif(btrim(p_notes), '') IS NULL THEN
    RAISE EXCEPTION 'Las notas del contacto son obligatorias';
  END IF;
  IF p_contacted_at > clock_timestamp() + interval '5 minutes' THEN
    RAISE EXCEPTION 'La fecha de contacto no puede estar en el futuro';
  END IF;

  INSERT INTO public.commercial_partner_contacts (
    partner_id, contacted_by, contact_method, contacted_at, notes, next_follow_up_at
  ) VALUES (
    p_partner_id, v_actor, v_method, coalesce(p_contacted_at, now()),
    btrim(p_notes), p_next_follow_up_at
  )
  RETURNING * INTO v_contact;

  RETURN v_contact;
END;
$$;

REVOKE ALL ON FUNCTION public.register_commercial_partner_contact(UUID, TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.register_commercial_partner_contact(UUID, TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.stamp_comodato_order_authorship()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor UUID := auth.uid();
  v_owner UUID;
  v_contact UUID;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.scheduled_by IS DISTINCT FROM OLD.scheduled_by
       OR NEW.scheduled_at IS DISTINCT FROM OLD.scheduled_at
       OR NEW.contact_id IS DISTINCT FROM OLD.contact_id
       OR NEW.origin_order_movement_id IS DISTINCT FROM OLD.origin_order_movement_id THEN
      RAISE EXCEPTION 'La autoria y atribucion original del pedido son inmutables';
    END IF;
    IF lower(btrim(NEW.movement_type::TEXT)) = 'delivery' THEN
      NEW.scheduled_for := NEW.movement_date;
    END IF;
    RETURN NEW;
  END IF;

  IF v_actor IS NULL OR NOT public.can_access_commercial_partner(NEW.partner_id) THEN
    RAISE EXCEPTION 'No tienes acceso a este socio';
  END IF;

  NEW.created_by := v_actor;

  IF lower(btrim(NEW.movement_type::TEXT)) = 'delivery' THEN
    SELECT assigned_to INTO v_owner
    FROM public.commercial_partners
    WHERE id = NEW.partner_id;

    NEW.scheduled_by := v_actor;
    NEW.scheduled_at := clock_timestamp();
    NEW.scheduled_for := NEW.movement_date;

    IF v_actor IS DISTINCT FROM v_owner THEN
      SELECT contact.id INTO v_contact
      FROM public.commercial_partner_contacts AS contact
      WHERE contact.partner_id = NEW.partner_id
        AND contact.contacted_by = v_actor
        AND contact.contacted_at <= clock_timestamp()
      ORDER BY contact.contacted_at DESC, contact.id DESC
      LIMIT 1;
      IF v_contact IS NULL THEN
        RAISE EXCEPTION 'Registra el contacto con el socio antes de confirmar el pedido';
      END IF;
      NEW.contact_id := v_contact;
    END IF;
  ELSIF lower(btrim(NEW.movement_type::TEXT)) = 'settlement'
        AND NEW.origin_order_movement_id IS NOT NULL THEN
    PERFORM 1
    FROM public.commercial_partner_movements AS origin
    WHERE origin.id = NEW.origin_order_movement_id
      AND origin.partner_id = NEW.partner_id
      AND lower(btrim(origin.movement_type::TEXT)) = 'delivery'
      AND origin.scheduled_at IS NOT NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'El pedido de origen no pertenece al socio';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.stamp_wholesale_order_authorship()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor UUID := auth.uid();
  v_owner UUID;
  v_contact UUID;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.scheduled_by IS DISTINCT FROM OLD.scheduled_by
       OR NEW.scheduled_at IS DISTINCT FROM OLD.scheduled_at
       OR NEW.contact_id IS DISTINCT FROM OLD.contact_id THEN
      RAISE EXCEPTION 'La autoria original del pedido es inmutable';
    END IF;
    NEW.scheduled_for := NEW.order_date;
    RETURN NEW;
  END IF;

  IF v_actor IS NULL OR NOT public.can_access_commercial_partner(NEW.partner_id) THEN
    RAISE EXCEPTION 'No tienes acceso a este socio';
  END IF;

  SELECT assigned_to INTO v_owner
  FROM public.commercial_partners
  WHERE id = NEW.partner_id;

  NEW.created_by := v_actor;
  NEW.scheduled_by := v_actor;
  NEW.scheduled_at := clock_timestamp();
  NEW.scheduled_for := NEW.order_date;

  IF v_actor IS DISTINCT FROM v_owner THEN
    SELECT contact.id INTO v_contact
    FROM public.commercial_partner_contacts AS contact
    WHERE contact.partner_id = NEW.partner_id
      AND contact.contacted_by = v_actor
      AND contact.contacted_at <= clock_timestamp()
    ORDER BY contact.contacted_at DESC, contact.id DESC
    LIMIT 1;
    IF v_contact IS NULL THEN
      RAISE EXCEPTION 'Registra el contacto con el socio antes de confirmar el pedido';
    END IF;
    NEW.contact_id := v_contact;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS stamp_comodato_order_authorship_trigger
  ON public.commercial_partner_movements;
CREATE TRIGGER stamp_comodato_order_authorship_trigger
BEFORE INSERT OR UPDATE OF movement_date, created_by, scheduled_by, scheduled_at,
  contact_id, origin_order_movement_id
ON public.commercial_partner_movements
FOR EACH ROW EXECUTE FUNCTION public.stamp_comodato_order_authorship();

DROP TRIGGER IF EXISTS stamp_wholesale_order_authorship_trigger
  ON public.wholesale_orders;
CREATE TRIGGER stamp_wholesale_order_authorship_trigger
BEFORE INSERT OR UPDATE OF order_date, created_by, scheduled_by, scheduled_at, contact_id
ON public.wholesale_orders
FOR EACH ROW EXECUTE FUNCTION public.stamp_wholesale_order_authorship();

-- TESTABLE: BEGIN ESTIMATE FUNCTION
CREATE OR REPLACE FUNCTION public.create_shared_order_commission_estimate(
  p_scheme TEXT,
  p_order_id UUID,
  p_item_id UUID,
  p_partner_id UUID,
  p_owner_id UUID,
  p_author_id UUID,
  p_contact_id UUID,
  p_scheduled_at TIMESTAMPTZ,
  p_event_at TIMESTAMPTZ,
  p_source_folio TEXT,
  p_product_name TEXT,
  p_product_variant TEXT,
  p_product_size TEXT,
  p_quantity NUMERIC
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_product_key TEXT;
  v_rule_id UUID;
  v_rule_amount NUMERIC;
  v_total NUMERIC;
  v_author_amount NUMERIC;
  v_owner_amount NUMERIC;
  v_author_unit NUMERIC;
  v_owner_unit NUMERIC;
  v_companion_id UUID;
BEGIN
  IF p_scheme NOT IN ('comodato', 'mayoreo')
     OR p_owner_id IS NULL OR p_author_id IS NULL OR p_owner_id = p_author_id
     OR p_contact_id IS NULL OR p_scheduled_at IS NULL
     OR coalesce(p_quantity, 0) <= 0 THEN
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.commercial_partner_shared_access AS shared
    JOIN public.commercial_partner_contacts AS contact
      ON contact.id = p_contact_id
     AND contact.partner_id = shared.partner_id
     AND contact.contacted_by = shared.user_id
     AND contact.contacted_at <= p_scheduled_at
    WHERE shared.partner_id = p_partner_id
      AND shared.user_id = p_author_id
      AND shared.active
      AND shared.valid_from <= p_scheduled_at
      AND (shared.valid_until IS NULL OR shared.valid_until > p_scheduled_at)
  ) THEN
    RETURN;
  END IF;

  v_product_key := public.commission_product_key(p_product_name, p_product_variant);
  IF v_product_key IS NULL THEN RETURN; END IF;

  SELECT rule.id, rule.commission_amount
    INTO v_rule_id, v_rule_amount
  FROM public.commission_rules AS rule
  WHERE rule.scheme = p_scheme
    AND rule.product_key = v_product_key
    AND rule.active
    AND rule.valid_from <= (p_event_at AT TIME ZONE 'America/Mexico_City')::DATE
    AND (rule.valid_to IS NULL
      OR rule.valid_to >= (p_event_at AT TIME ZONE 'America/Mexico_City')::DATE)
  ORDER BY rule.valid_from DESC
  LIMIT 1;
  IF v_rule_id IS NULL THEN RETURN; END IF;

  v_total := p_quantity * v_rule_amount;
  v_author_amount := round(v_total * 0.5, 2);
  v_owner_amount := v_total - v_author_amount;
  v_author_unit := round(v_rule_amount * 0.5, 4);
  v_owner_unit := v_rule_amount - v_author_unit;

  INSERT INTO public.commission_events (
    seller_id, partner_id, source_type, source_id, source_item_id,
    source_folio, rule_id, product_key, product_name, product_variant,
    product_size, quantity, unit_commission, commission_amount,
    release_condition, status, earned_at, metadata
  ) VALUES (
    p_owner_id, p_partner_id, 'shared_order_estimate', p_order_id, p_item_id,
    p_source_folio, v_rule_id, v_product_key, p_product_name, p_product_variant,
    p_product_size, p_quantity, v_owner_unit, v_owner_amount,
    'full_payment', 'pending', p_scheduled_at, jsonb_build_object(
      'estimated', TRUE, 'operation_type', p_scheme,
      'shared_order_split', TRUE, 'shared_split_role', 'portfolio_owner',
      'shared_order_author_id', p_author_id,
      'shared_portfolio_owner_id', p_owner_id,
      'shared_origin_order_id', p_order_id,
      'shared_original_unit_commission', v_rule_amount,
      'shared_original_commission_amount', v_total,
      'shared_split_percent', 50
    )
  )
  ON CONFLICT (source_type, source_item_id)
    WHERE source_item_id IS NOT NULL AND source_type <> 'adjustment'
  DO UPDATE SET
    seller_id = EXCLUDED.seller_id,
    rule_id = EXCLUDED.rule_id,
    quantity = EXCLUDED.quantity,
    unit_commission = EXCLUDED.unit_commission,
    commission_amount = EXCLUDED.commission_amount,
    status = 'pending',
    cancelled_at = NULL,
    cancellation_reason = NULL,
    metadata = EXCLUDED.metadata,
    updated_at = now();

  SELECT event.id INTO v_companion_id
  FROM public.commission_events AS event
  WHERE event.source_type = 'shared_order_estimate'
    AND event.source_id = p_order_id
    AND event.seller_id = p_author_id
    AND event.source_item_id IS NULL
    AND event.metadata->>'shared_source_item_id' = p_item_id::TEXT
  FOR UPDATE;

  IF v_companion_id IS NULL THEN
    INSERT INTO public.commission_events (
      seller_id, partner_id, source_type, source_id, source_item_id,
      source_folio, rule_id, product_key, product_name, product_variant,
      product_size, quantity, unit_commission, commission_amount,
      release_condition, status, earned_at, metadata
    ) VALUES (
      p_author_id, p_partner_id, 'shared_order_estimate', p_order_id, NULL,
      p_source_folio, v_rule_id, v_product_key, p_product_name, p_product_variant,
      p_product_size, p_quantity, v_author_unit, v_author_amount,
      'full_payment', 'pending', p_scheduled_at, jsonb_build_object(
        'estimated', TRUE, 'operation_type', p_scheme,
        'shared_order_split', TRUE, 'shared_split_role', 'order_author',
        'shared_source_item_id', p_item_id,
        'shared_order_author_id', p_author_id,
        'shared_portfolio_owner_id', p_owner_id,
        'shared_origin_order_id', p_order_id,
        'shared_original_unit_commission', v_rule_amount,
        'shared_original_commission_amount', v_total,
        'shared_split_percent', 50
      )
    );
  ELSE
    UPDATE public.commission_events
    SET rule_id = v_rule_id,
        quantity = p_quantity,
        unit_commission = v_author_unit,
        commission_amount = v_author_amount,
        status = 'pending',
        cancelled_at = NULL,
        cancellation_reason = NULL,
        updated_at = now()
    WHERE id = v_companion_id;
  END IF;
END;
$$;
-- TESTABLE: END ESTIMATE FUNCTION

REVOKE ALL ON FUNCTION public.create_shared_order_commission_estimate(
  TEXT, UUID, UUID, UUID, UUID, UUID, UUID, TIMESTAMPTZ, TIMESTAMPTZ,
  TEXT, TEXT, TEXT, TEXT, NUMERIC
) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.trg_shared_comodato_order_estimate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order RECORD;
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE public.commission_events
    SET status = 'cancelled', cancelled_at = now(),
        cancellation_reason = 'El producto dejo de formar parte del pedido'
    WHERE source_type = 'shared_order_estimate'
      AND source_id = OLD.movement_id
      AND (
        source_item_id = OLD.id
        OR metadata->>'shared_source_item_id' = OLD.id::TEXT
      )
      AND status = 'pending';
    RETURN OLD;
  END IF;

  SELECT movement.id, movement.partner_id, movement.created_by,
         movement.contact_id, movement.scheduled_at, movement.scheduled_for,
         partner.assigned_to
    INTO v_order
  FROM public.commercial_partner_movements AS movement
  JOIN public.commercial_partners AS partner ON partner.id = movement.partner_id
  WHERE movement.id = NEW.movement_id
    AND lower(btrim(movement.movement_type::TEXT)) = 'delivery'
    AND movement.scheduled_at IS NOT NULL;
  IF NOT FOUND THEN RETURN NEW; END IF;

  PERFORM public.create_shared_order_commission_estimate(
    'comodato', v_order.id, NEW.id, v_order.partner_id,
    v_order.assigned_to, v_order.created_by, v_order.contact_id,
    v_order.scheduled_at,
    v_order.scheduled_for::TIMESTAMP AT TIME ZONE 'America/Mexico_City',
    'COMODATO-' || left(v_order.id::TEXT, 8),
    NEW.product_name, NEW.product_variant, NEW.product_size,
    NEW.quantity_delivered
  );
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.trg_shared_wholesale_order_estimate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order RECORD;
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE public.commission_events
    SET status = 'cancelled', cancelled_at = now(),
        cancellation_reason = 'El producto dejo de formar parte del pedido'
    WHERE source_type = 'shared_order_estimate'
      AND source_id = OLD.wholesale_order_id
      AND (
        source_item_id = OLD.id
        OR metadata->>'shared_source_item_id' = OLD.id::TEXT
      )
      AND status = 'pending';
    RETURN OLD;
  END IF;

  SELECT orders.id, orders.partner_id, orders.created_by, orders.contact_id,
         orders.scheduled_at, orders.scheduled_for, orders.order_folio,
         partner.assigned_to
    INTO v_order
  FROM public.wholesale_orders AS orders
  JOIN public.commercial_partners AS partner ON partner.id = orders.partner_id
  WHERE orders.id = NEW.wholesale_order_id
    AND orders.scheduled_at IS NOT NULL;
  IF NOT FOUND THEN RETURN NEW; END IF;

  PERFORM public.create_shared_order_commission_estimate(
    'mayoreo', v_order.id, NEW.id, v_order.partner_id,
    v_order.assigned_to, v_order.created_by, v_order.contact_id,
    v_order.scheduled_at,
    v_order.scheduled_for::TIMESTAMP AT TIME ZONE 'America/Mexico_City',
    coalesce(v_order.order_folio, 'MAYOREO-' || left(v_order.id::TEXT, 8)),
    NEW.product_name, NEW.product_variant, NEW.product_size, NEW.quantity
  );
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS shared_comodato_order_estimate_trigger
  ON public.commercial_partner_movement_items;
CREATE TRIGGER shared_comodato_order_estimate_trigger
AFTER INSERT OR DELETE ON public.commercial_partner_movement_items
FOR EACH ROW EXECUTE FUNCTION public.trg_shared_comodato_order_estimate();

DROP TRIGGER IF EXISTS shared_wholesale_order_estimate_trigger
  ON public.wholesale_order_items;
CREATE TRIGGER shared_wholesale_order_estimate_trigger
AFTER INSERT OR DELETE ON public.wholesale_order_items
FOR EACH ROW EXECUTE FUNCTION public.trg_shared_wholesale_order_estimate();

CREATE OR REPLACE FUNCTION public.cancel_shared_order_commission_estimates()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order_id UUID;
  v_cancelled BOOLEAN;
BEGIN
  IF TG_TABLE_NAME = 'wholesale_orders' THEN
    v_order_id := NEW.id;
    v_cancelled := lower(btrim(NEW.order_status::TEXT)) = 'cancelled';
  ELSE
    v_order_id := NEW.id;
    v_cancelled := lower(btrim(NEW.status::TEXT)) = 'cancelled';
  END IF;
  IF v_cancelled THEN
    UPDATE public.commission_events
    SET status = 'cancelled', cancelled_at = now(),
        cancellation_reason = 'Pedido cancelado antes de generar la comision definitiva'
    WHERE source_type = 'shared_order_estimate'
      AND source_id = v_order_id
      AND status = 'pending';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS cancel_shared_comodato_estimates_trigger
  ON public.commercial_partner_movements;
CREATE TRIGGER cancel_shared_comodato_estimates_trigger
AFTER UPDATE OF status ON public.commercial_partner_movements
FOR EACH ROW EXECUTE FUNCTION public.cancel_shared_order_commission_estimates();

DROP TRIGGER IF EXISTS cancel_shared_wholesale_estimates_trigger
  ON public.wholesale_orders;
CREATE TRIGGER cancel_shared_wholesale_estimates_trigger
AFTER UPDATE OF order_status ON public.wholesale_orders
FOR EACH ROW EXECUTE FUNCTION public.cancel_shared_order_commission_estimates();

-- The deployed administrator cancellation rejects any commission event. The
-- estimate is deliberately non-economic, so remove only those provisional rows
-- inside the same transaction before delegating to the audited cancellation.
ALTER FUNCTION public.admin_cancel_wholesale_order(UUID, TEXT, TEXT)
  RENAME TO _shared_orders_base_admin_cancel_wholesale_order;
REVOKE ALL ON FUNCTION public._shared_orders_base_admin_cancel_wholesale_order(UUID, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.admin_cancel_wholesale_order(
  p_order_id UUID,
  p_reason TEXT,
  p_admin_password TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_result JSONB;
BEGIN
  DELETE FROM public.commission_events
  WHERE source_type = 'shared_order_estimate'
    AND source_id = p_order_id
    AND status = 'pending';

  SELECT public._shared_orders_base_admin_cancel_wholesale_order(
    p_order_id, p_reason, p_admin_password
  ) INTO v_result;
  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_cancel_wholesale_order(UUID, TEXT, TEXT)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_cancel_wholesale_order(UUID, TEXT, TEXT)
  TO authenticated;

-- The existing restricted RPCs call this helper. Shared access is accepted only
-- for the specific partner; it never grants the rest of Gerardo's portfolio.
CREATE OR REPLACE FUNCTION public._commercial_delivery_actor(
  p_partner_id UUID,
  p_admin_only BOOLEAN DEFAULT FALSE
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor UUID := auth.uid();
  v_role TEXT;
  v_active BOOLEAN;
BEGIN
  IF v_actor IS NULL THEN RAISE EXCEPTION 'Authentication is required'; END IF;
  SELECT role, is_active INTO v_role, v_active
  FROM public.user_profiles WHERE id = v_actor;
  IF NOT coalesce(v_active, FALSE) OR v_role NOT IN ('admin', 'socios_comerciales', 'vendedora') THEN
    RAISE EXCEPTION 'Active commercial-partner role is required';
  END IF;
  IF p_admin_only AND v_role <> 'admin' THEN
    RAISE EXCEPTION 'Administrator role is required';
  END IF;
  IF v_role <> 'admin'
     AND NOT public.can_access_commercial_partner(p_partner_id) THEN
    RAISE EXCEPTION 'Partner is not assigned or shared with current user';
  END IF;
  RETURN v_actor;
END;
$$;

-- TESTABLE: BEGIN SPLIT FUNCTION
CREATE OR REPLACE FUNCTION public.apply_shared_order_commission_split(
  p_source_type TEXT,
  p_source_id UUID
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_owner UUID;
  v_order_author UUID;
  v_contact_id UUID;
  v_scheduled_at TIMESTAMPTZ;
  v_origin_order UUID;
  v_companion_id UUID;
  v_original_amount NUMERIC;
  v_original_unit NUMERIC;
  v_assistant_amount NUMERIC;
  v_owner_amount NUMERIC;
  v_assistant_unit NUMERIC;
  v_owner_unit NUMERIC;
  v_locked BOOLEAN;
  v_event public.commission_events%ROWTYPE;
BEGIN
  IF p_source_type = 'wholesale_sale' THEN
    SELECT partner.assigned_to, orders.created_by, orders.contact_id,
           orders.scheduled_at, orders.id
      INTO v_owner, v_order_author, v_contact_id, v_scheduled_at, v_origin_order
    FROM public.wholesale_orders AS orders
    JOIN public.commercial_partners AS partner ON partner.id = orders.partner_id
    WHERE orders.id = p_source_id;
  ELSIF p_source_type = 'comodato_sale' THEN
    SELECT partner.assigned_to, origin.created_by, origin.contact_id,
           origin.scheduled_at, origin.id
      INTO v_owner, v_order_author, v_contact_id, v_scheduled_at, v_origin_order
    FROM public.commercial_partner_movements AS settlement
    JOIN public.commercial_partner_movements AS origin
      ON origin.id = settlement.origin_order_movement_id
    JOIN public.commercial_partners AS partner ON partner.id = settlement.partner_id
    WHERE settlement.id = p_source_id
      AND origin.partner_id = settlement.partner_id
      AND lower(btrim(origin.movement_type::TEXT)) = 'delivery';
  ELSE
    RETURN;
  END IF;

  -- Historical rows have no scheduled_at/contact snapshot and are untouched.
  IF v_owner IS NULL OR v_order_author IS NULL OR v_order_author = v_owner
     OR v_contact_id IS NULL OR v_scheduled_at IS NULL THEN
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.commercial_partner_shared_access AS shared
    JOIN public.commercial_partner_contacts AS contact
      ON contact.id = v_contact_id
     AND contact.partner_id = shared.partner_id
     AND contact.contacted_by = shared.user_id
     AND contact.contacted_at <= v_scheduled_at
    WHERE shared.partner_id = (
      SELECT event.partner_id
      FROM public.commission_events AS event
      WHERE event.source_type = p_source_type AND event.source_id = p_source_id
      LIMIT 1
    )
      AND shared.user_id = v_order_author
      AND shared.active
      AND shared.valid_from <= v_scheduled_at
      AND (shared.valid_until IS NULL OR shared.valid_until > v_scheduled_at)
  ) THEN
    RETURN;
  END IF;

  FOR v_event IN
    SELECT event.*
    FROM public.commission_events AS event
    WHERE event.source_type = p_source_type
      AND event.source_id = p_source_id
      AND event.source_item_id IS NOT NULL
      AND event.seller_id = v_owner
    ORDER BY event.id
    FOR UPDATE
  LOOP
    v_original_amount := coalesce(
      nullif(v_event.metadata->>'shared_original_commission_amount', '')::NUMERIC,
      v_event.commission_amount
    );
    v_original_unit := coalesce(
      nullif(v_event.metadata->>'shared_original_unit_commission', '')::NUMERIC,
      v_event.unit_commission
    );
    v_assistant_amount := round(v_original_amount * 0.5, 2);
    v_owner_amount := v_original_amount - v_assistant_amount;
    v_assistant_unit := round(v_original_unit * 0.5, 4);
    v_owner_unit := v_original_unit - v_assistant_unit;

    SELECT public._commission_event_has_economic_lock(v_event.id) INTO v_locked;
    IF v_locked AND NOT (coalesce(v_event.metadata, '{}'::JSONB) ? 'shared_order_split') THEN
      RAISE EXCEPTION 'No se puede repartir una comision con consecuencias economicas previas';
    END IF;

    IF NOT v_locked THEN
      UPDATE public.commission_events
      SET unit_commission = v_owner_unit,
          commission_amount = v_owner_amount,
          metadata = coalesce(metadata, '{}'::JSONB) || jsonb_build_object(
            'shared_order_split', TRUE,
            'shared_split_role', 'portfolio_owner',
            'shared_order_author_id', v_order_author,
            'shared_portfolio_owner_id', v_owner,
            'shared_origin_order_id', v_origin_order,
            'shared_original_unit_commission', v_original_unit,
            'shared_original_commission_amount', v_original_amount,
            'shared_split_percent', 50
          ),
          updated_at = now()
      WHERE id = v_event.id;
    END IF;

    SELECT event.id INTO v_companion_id
    FROM public.commission_events AS event
    WHERE event.source_type = p_source_type
      AND event.source_id = p_source_id
      AND event.seller_id = v_order_author
      AND event.source_item_id IS NULL
      AND event.metadata->>'shared_source_item_id' = v_event.source_item_id::TEXT
    FOR UPDATE;

    IF v_companion_id IS NULL THEN
      INSERT INTO public.commission_events (
        seller_id, partner_id, source_type, source_id, source_item_id,
        source_folio, rule_id, product_key, product_name, product_variant,
        product_size, quantity, unit_commission, commission_amount,
        release_condition, status, earned_at, available_at, cancelled_at,
        cancellation_reason, metadata
      ) VALUES (
        v_order_author, v_event.partner_id, v_event.source_type, v_event.source_id, NULL,
        v_event.source_folio, v_event.rule_id, v_event.product_key,
        v_event.product_name, v_event.product_variant, v_event.product_size,
        v_event.quantity, v_assistant_unit, v_assistant_amount,
        v_event.release_condition, v_event.status, v_event.earned_at,
        v_event.available_at, v_event.cancelled_at, v_event.cancellation_reason,
        coalesce(v_event.metadata, '{}'::JSONB) || jsonb_build_object(
          'shared_order_split', TRUE,
          'shared_split_role', 'order_author',
          'shared_source_item_id', v_event.source_item_id,
          'shared_order_author_id', v_order_author,
          'shared_portfolio_owner_id', v_owner,
          'shared_origin_order_id', v_origin_order,
          'shared_original_unit_commission', v_original_unit,
          'shared_original_commission_amount', v_original_amount,
          'shared_split_percent', 50
        )
      );
    ELSIF NOT public._commission_event_has_economic_lock(v_companion_id) THEN
      UPDATE public.commission_events
      SET rule_id = v_event.rule_id,
          product_key = v_event.product_key,
          product_name = v_event.product_name,
          product_variant = v_event.product_variant,
          product_size = v_event.product_size,
          quantity = v_event.quantity,
          unit_commission = v_assistant_unit,
          commission_amount = v_assistant_amount,
          release_condition = v_event.release_condition,
          status = v_event.status,
          earned_at = v_event.earned_at,
          available_at = v_event.available_at,
          cancelled_at = v_event.cancelled_at,
          cancellation_reason = v_event.cancellation_reason,
          metadata = coalesce(metadata, '{}'::JSONB) || jsonb_build_object(
            'shared_original_unit_commission', v_original_unit,
            'shared_original_commission_amount', v_original_amount
          ),
          updated_at = now()
      WHERE id = v_companion_id;
    END IF;
  END LOOP;

  UPDATE public.commission_events
  SET status = 'cancelled', cancelled_at = now(),
      cancellation_reason = 'Sustituida por la comision definitiva del pedido',
      updated_at = now()
  WHERE source_type = 'shared_order_estimate'
    AND source_id = v_origin_order
    AND status = 'pending';
END;
$$;
-- TESTABLE: END SPLIT FUNCTION

REVOKE ALL ON FUNCTION public.apply_shared_order_commission_split(TEXT, UUID)
  FROM PUBLIC, anon, authenticated;

-- Reuse the deployed synchronizers without copying or renaming them. Every
-- canonical insert/update is post-processed once; recursive updates made by the
-- split itself are ignored by pg_trigger_depth().
CREATE OR REPLACE FUNCTION public.trg_apply_shared_order_commission_split()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF pg_trigger_depth() > 1
     OR NEW.source_type NOT IN ('comodato_sale', 'wholesale_sale')
     OR NEW.source_item_id IS NULL THEN
    RETURN NEW;
  END IF;
  PERFORM public.apply_shared_order_commission_split(NEW.source_type, NEW.source_id);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS apply_shared_order_commission_split_trigger
  ON public.commission_events;
CREATE TRIGGER apply_shared_order_commission_split_trigger
AFTER INSERT OR UPDATE OF commission_amount, unit_commission, status,
  available_at, cancelled_at
ON public.commission_events
FOR EACH ROW EXECUTE FUNCTION public.trg_apply_shared_order_commission_split();

-- Limit partner rows and their operations to administrators, portfolio owners
-- and explicit shared access. Shared users may operate but cannot reassign or
-- edit the partner master record.
ALTER TABLE public.commercial_partner_shared_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.commercial_partner_contacts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.commercial_partner_shared_access FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.commercial_partner_contacts FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.commercial_partner_shared_access TO authenticated;
GRANT SELECT ON public.commercial_partner_contacts TO authenticated;

CREATE POLICY commercial_partner_shared_access_read
ON public.commercial_partner_shared_access FOR SELECT TO authenticated
USING (
  public.current_commercial_role() = 'admin'
  OR user_id = auth.uid()
  OR public.can_access_commercial_partner(partner_id)
);

CREATE POLICY commercial_partner_contacts_read
ON public.commercial_partner_contacts FOR SELECT TO authenticated
USING (public.can_access_commercial_partner(partner_id));

DROP POLICY IF EXISTS commercial_partners_commercial_read ON public.commercial_partners;
DROP POLICY IF EXISTS commercial_partners_commercial_update ON public.commercial_partners;
CREATE POLICY commercial_partners_scoped_read
ON public.commercial_partners FOR SELECT TO authenticated
USING (public.can_access_commercial_partner(id));
CREATE POLICY commercial_partners_owner_update
ON public.commercial_partners FOR UPDATE TO authenticated
USING (
  public.current_commercial_role() = 'admin'
  OR assigned_to = auth.uid()
)
WITH CHECK (
  public.current_commercial_role() = 'admin'
  OR assigned_to = auth.uid()
);

DO $$
DECLARE
  v_table TEXT;
  v_policy RECORD;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'commercial_partner_movements', 'commercial_partner_movement_items',
    'commercial_partner_payments', 'wholesale_orders',
    'wholesale_order_items', 'wholesale_payments'
  ] LOOP
    FOR v_policy IN
      SELECT policyname FROM pg_policies
      WHERE schemaname = 'public' AND tablename = v_table
        AND policyname LIKE v_table || '_commercial_%'
    LOOP
      EXECUTE format('DROP POLICY %I ON public.%I', v_policy.policyname, v_table);
    END LOOP;
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (public.can_access_commercial_partner(partner_id))',
      v_table || '_scoped_read', v_table
    );
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR INSERT TO authenticated WITH CHECK (public.can_access_commercial_partner(partner_id))',
      v_table || '_scoped_insert', v_table
    );
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR UPDATE TO authenticated USING (public.can_access_commercial_partner(partner_id)) WITH CHECK (public.can_access_commercial_partner(partner_id))',
      v_table || '_scoped_update', v_table
    );
  END LOOP;
END;
$$;

DROP POLICY IF EXISTS commercial_delivery_units_read_authenticated
  ON public.commercial_delivery_units;
DROP POLICY IF EXISTS commercial_delivery_audit_read_authenticated
  ON public.commercial_delivery_audit_events;
CREATE POLICY commercial_delivery_units_scoped_read
ON public.commercial_delivery_units FOR SELECT TO authenticated
USING (public.can_access_commercial_partner(partner_id));
CREATE POLICY commercial_delivery_audit_scoped_read
ON public.commercial_delivery_audit_events FOR SELECT TO authenticated
USING (public.can_access_commercial_partner(partner_id));

CREATE OR REPLACE VIEW public.v_partner_order_authorship_admin
WITH (security_invoker = TRUE)
AS
SELECT
  movement.id AS order_id,
  movement.partner_id,
  partner.business_name,
  partner.folio AS partner_folio,
  'comodato'::TEXT AS operation_type,
  'COMODATO-' || left(movement.id::TEXT, 8) AS order_folio,
  movement.scheduled_for,
  movement.scheduled_at,
  movement.created_by,
  coalesce(author.commercial_alias, author.full_name) AS created_by_name,
  movement.status::TEXT AS status
FROM public.commercial_partner_movements AS movement
JOIN public.commercial_partners AS partner ON partner.id = movement.partner_id
LEFT JOIN public.user_profiles AS author ON author.id = movement.created_by
WHERE lower(btrim(movement.movement_type::TEXT)) = 'delivery'
  AND movement.scheduled_at IS NOT NULL
UNION ALL
SELECT
  orders.id,
  orders.partner_id,
  partner.business_name,
  partner.folio,
  'mayoreo'::TEXT,
  coalesce(orders.order_folio, 'MAYOREO-' || left(orders.id::TEXT, 8)),
  orders.scheduled_for,
  orders.scheduled_at,
  orders.created_by,
  coalesce(author.commercial_alias, author.full_name),
  orders.order_status::TEXT
FROM public.wholesale_orders AS orders
JOIN public.commercial_partners AS partner ON partner.id = orders.partner_id
LEFT JOIN public.user_profiles AS author ON author.id = orders.created_by
WHERE orders.scheduled_at IS NOT NULL;

REVOKE ALL ON public.v_partner_order_authorship_admin FROM PUBLIC, anon;
GRANT SELECT ON public.v_partner_order_authorship_admin TO authenticated;

COMMENT ON VIEW public.v_partner_order_authorship_admin IS
  'Pedidos nuevos con socio, folio, modalidad, fecha programada y autor autenticado.';

COMMIT;
