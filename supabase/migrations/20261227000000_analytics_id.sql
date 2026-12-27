-- Site analytics (PostHog), asked for by Tanner on Nov 25, 2026.
-- The checkout sends the visitor's anonymous analytics id (a random id from PostHog, never a name or
-- email). Cover keeps it on the sponsor row so that when Stripe confirms the payment, Cover's server
-- can send the funnel's last step, "paid", for the same visit. Empty when analytics is off or blocked.

alter table public.sponsors
  add column if not exists analytics_id text check (analytics_id ~ '^[A-Za-z0-9._:-]{1,200}$');

comment on column public.sponsors.analytics_id is 'The visitor''s anonymous PostHog id from checkout (no personal data). Used only to send the "paid" analytics event.';
