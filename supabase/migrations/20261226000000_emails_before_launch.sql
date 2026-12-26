-- Small email fixes before launch (Dec 26, 2026):
--   1. update_readers also says whether a sponsor's card is failing, so the email doesn't say this month's gift helped.
--   2. People who gave once hear the "went home" news too, if one-time givers get updates.
--   3. The two email jobs wait 60 seconds for an answer instead of 5 (the daily one timed out on Dec 26).

create or replace function public.update_readers(target_item uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(r) order by r.created_at desc), '[]'::jsonb) from (
    select s.id, s.first_name, s.email, s.show_name, s.gift_name, s.gift_email, s.gift_sent_at, s.created_at, s.item_since,
           s.interval, s.amount_cents, s.monthly_cents, s.covers_fee, s.fee_percent, s.status,
           exists (select 1 from public.sponsor_emails e where e.sponsor_id = s.id and e.item_id = target_item
                   and e.kind = 'update' and e.status = 'sent') as had_update
    from public.sponsors s
    where s.item_id = target_item and not s.updates_off
      and (s.status in ('active', 'past_due')
           or (s.status = 'gave_once' and (select c.updates_to_one_time from public.cover_settings c)))
      and (s.gift_email is null or s.gift_sent_at is not null) -- a gift's updates start once its gift email has gone
      and not exists (select 1 from public.email_suppressions x where x.email = lower(btrim(coalesce(s.gift_email, s.email))))
  ) r;
$$;

-- Same as before (20261224000000_email_safety.sql), plus the one-time givers. They keep who they picked, because
-- their certificate names them; there's no gift that goes on, so there's no one new to follow.
create or replace function public.finish_item(target_item uuid, next_item uuid, finish_note text default null)
returns table (sponsor_id uuid, first_name text, email text, updates_off boolean)
language plpgsql security definer set search_path = '' as $$
declare
  owner_nonprofit uuid;
begin
  select f.nonprofit_id into owner_nonprofit
  from public.follow_items f
  where f.id = target_item and f.status = 'active';
  if owner_nonprofit is null then
    raise exception 'That one is already finished or no longer exists.' using errcode = 'P0002';
  end if;
  if not private.is_staff(owner_nonprofit) then
    raise exception 'Only this nonprofit''s team can do that.' using errcode = '42501';
  end if;
  if next_item is not null and not exists (
    select 1 from public.follow_items n
    where n.id = next_item and n.nonprofit_id = owner_nonprofit and n.status = 'active' and n.id <> target_item
  ) then
    raise exception 'Pick someone who is still on your page.' using errcode = '22023';
  end if;

  update public.follow_items
  set status = 'finished', finished_note = nullif(btrim(coalesce(finish_note, '')), '')
  where id = target_item;

  return query
  with moved as (
    update public.sponsors s
    set item_id = next_item, updated_at = now()
    where s.item_id = target_item and s.status in ('pending', 'active', 'past_due')
    returning s.id, s.first_name, s.email, s.updates_off, s.status
  ), told as (
    select m.id, m.first_name, m.email, m.updates_off from moved m where m.status in ('active', 'past_due')
    union all
    select s.id, s.first_name, s.email, s.updates_off from public.sponsors s
    where s.item_id = target_item and s.status = 'gave_once' and (select c.updates_to_one_time from public.cover_settings c)
  ), owed as (
    insert into public.notes_owed (item_id, sponsor_id)
    select target_item, t.id from told t
    on conflict do nothing
  )
  select t.id, t.first_name, t.email, t.updates_off from told t;
end;
$$;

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
          body := '{"action": "send_due"}'::jsonb,
          timeout_milliseconds := 60000
        )
        where public.email_work_due();
      $job$
    );
    perform cron.unschedule(jobid) from cron.job where jobname = 'cover-update-reminders';
    perform cron.schedule(
      'cover-update-reminders',
      '0 14 * * *', -- 9am Eastern in winter
      $job$
        select net.http_post(
          url := 'https://qclasffvdviuugczaway.supabase.co/functions/v1/sponsor-email',
          headers := jsonb_build_object(
            'Content-Type', 'application/json',
            'x-cron-secret', coalesce((select decrypted_secret from vault.decrypted_secrets where name = 'cover_cron_secret'), '')
          ),
          body := '{"action": "reminders"}'::jsonb,
          timeout_milliseconds := 60000
        );
      $job$
    );
  end if;
end;
$outer$;
