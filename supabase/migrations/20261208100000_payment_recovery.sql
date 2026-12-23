-- Payment recovery (piece 2 of the sponsorship plan, built Nov 20, 2026; brought up to date Dec 8, 2026).
--
-- When a monthly gift's card fails, Stripe retries it on its own schedule. Cover adds:
--   1. "Your gift didn't go through" email right away, with a link to update the card.
--   2. One reminder 7 days later if it's still failing.
--   3. A kind goodbye note if the gift ends because the card kept failing (Stripe ended it, or
--      Cover's nightly check closes it after 16 days; Stripe's default retries run 2 weeks).
-- The clock lives on the sponsor row and resets the moment a payment goes through.

alter table public.sponsors
  add column card_failed_at timestamptz,
  add column card_attempts integer not null default 0 check (card_attempts between 0 and 100),
  add column card_notice smallint not null default 0 check (card_notice between 0 and 3),
  add column card_notice_at timestamptz,
  add column ended_reason text check (ended_reason in ('card_failed'));
comment on column public.sponsors.card_failed_at is 'When the card first failed in the current run of failures (null when paying fine).';
comment on column public.sponsors.card_attempts is 'How many times Stripe has tried the card for the open invoice.';
comment on column public.sponsors.card_notice is 'Card emails sent this run: 0 none, 1 first notice, 2 reminder, 3 goodbye.';
comment on column public.sponsors.ended_reason is 'Why the gift ended, when Cover knows: card_failed.';

-- Start the clock when a gift becomes past_due; clear everything when it's paying again.
create or replace function private.sponsor_card_clock() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.status = 'past_due' and old.status is distinct from 'past_due' and new.card_failed_at is null then
    new.card_failed_at := now();
  elsif new.status = 'active' and old.status is distinct from 'active' then
    new.card_failed_at := null;
    new.card_attempts := 0;
    new.card_notice := 0;
    new.card_notice_at := null;
    new.ended_reason := null;
  end if;
  return new;
end;
$$;
create trigger sponsors_card_clock before update of status on public.sponsors
  for each row execute function private.sponsor_card_clock();
-- Cards already failing today: their clock starts now, so they get the same emails as everyone else.
update public.sponsors set card_failed_at = now() where status = 'past_due';

-- Which card emails are due now: stage 1 (first notice), 2 (reminder) or 3 (goodbye).
-- The reminder waits 7 days from the first failure and at least 3 days after the first notice,
-- so a late first notice never gets a reminder right behind it. Practice pages are left out.
create or replace function public.card_notices_due(max_rows integer default 60)
returns table (sponsor_id uuid, stage smallint)
language sql stable security definer set search_path = '' as $$
  select s.id,
         case when s.status = 'canceled' then 3 when s.card_notice = 0 then 1 else 2 end::smallint
  from public.sponsors s
  join public.nonprofits n on n.id = s.nonprofit_id
  where not n.is_test
    and (
      (s.status = 'past_due' and s.card_failed_at is not null and s.card_notice = 0)
      or (s.status = 'past_due' and s.card_notice = 1
          and s.card_failed_at <= now() - interval '7 days'
          and s.card_notice_at <= now() - interval '3 days')
      or (s.status = 'canceled' and s.ended_reason = 'card_failed' and s.card_notice < 3)
    )
  order by s.card_failed_at nulls first
  limit greatest(1, least(max_rows, 200));
$$;
revoke all on function public.card_notices_due(integer) from public, anon, authenticated;
grant execute on function public.card_notices_due(integer) to service_role;

-- Gifts whose card has been failing long enough that Cover closes them (nightly check).
create or replace function public.card_failures_to_close(after_days integer default 16)
returns setof public.sponsors
language sql stable security definer set search_path = '' as $$
  select s.* from public.sponsors s
  join public.nonprofits n on n.id = s.nonprofit_id
  where not n.is_test and s.status = 'past_due' and s.card_failed_at <= now() - make_interval(days => after_days)
  order by s.card_failed_at
  limit 200;
$$;
revoke all on function public.card_failures_to_close(integer) from public, anon, authenticated;
grant execute on function public.card_failures_to_close(integer) to service_role;

-- The email log accepts the three card emails (the list of kinds is the one from
-- 20261201000000_stripe_alerts_gift_set.sql, plus the card emails).
alter table public.sponsor_emails drop constraint sponsor_emails_kind_check;
alter table public.sponsor_emails add constraint sponsor_emails_kind_check
  check (kind in ('adopted', 'update', 'manage_link', 'welcome', 'gift', 'reminder', 'stripe_alert', 'gift_set',
                  'card_failed', 'card_reminder', 'card_closed'));

-- The 15-minute sender also wakes up for card emails (the job as 20261128000000_certificates_gifts.sql
-- set it, with one more wake-up condition).
do $outer$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron')
     and exists (select 1 from pg_available_extensions where name = 'pg_net') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'cover-send-due-updates';
    perform cron.schedule(
      'cover-send-due-updates',
      '*/15 * * * *',
      $job$
        select net.http_post(
          url := 'https://qclasffvdviuugczaway.supabase.co/functions/v1/sponsor-email',
          headers := jsonb_build_object(
            'Content-Type', 'application/json',
            'x-cron-secret', coalesce((select decrypted_secret from vault.decrypted_secrets where name = 'cover_cron_secret'), '')
          ),
          body := '{"action": "send_due"}'::jsonb
        )
        where exists (select 1 from public.item_updates where status = 'queued' and send_after <= now())
           or exists (select 1 from public.queued_emails where send_after <= now())
           or exists (select 1 from public.welcome_emails_due(1))
           or exists (select 1 from public.gift_emails_due(1))
           or exists (select 1 from public.card_notices_due(1));
      $job$
    );
  end if;
end;
$outer$;
