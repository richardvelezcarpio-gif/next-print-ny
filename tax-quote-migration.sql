alter table public.business_records
  add column if not exists tax_quote jsonb;
