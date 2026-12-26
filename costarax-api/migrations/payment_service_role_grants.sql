-- Payment API and admin Payments tab use the service-role client.
-- RLS bypass does not replace table-level privileges. Safe to rerun.
GRANT USAGE ON SCHEMA public TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.payment_events TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.subscriptions TO service_role;
GRANT SELECT ON TABLE public.suppliers TO service_role;
