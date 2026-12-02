-- Execute manually in Supabase SQL Editor before using the updated checkout.
alter table public.business_records add column if not exists shipping_quote jsonb;
