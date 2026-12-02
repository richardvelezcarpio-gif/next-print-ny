-- Apply manually before using the updated checkout. Existing rows are preserved.
alter table public.business_records
  add column if not exists checkout_attempt_id uuid,
  add column if not exists checkout_attempt_hash text,
  add column if not exists paypal_create_started_at timestamptz;
create unique index if not exists business_records_checkout_attempt_id_unique
  on public.business_records(checkout_attempt_id) where checkout_attempt_id is not null;
