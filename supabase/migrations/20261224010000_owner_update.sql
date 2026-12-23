-- The one-minute owner update (Tanner approved the mockup Dec 23, 2026).
--   1. An update can carry two more short answers: how they're feeling, and what they need.
--   2. sponsors.item_since: when this sponsor started following THIS dog or program, so an email never
--      says "your 3rd month with Falkor" to someone who switched to Falkor last week.
--   3. update_readers: exactly who gets an update, decided in one place.
--   4. cover_settings.updates_to_one_time: should people who gave once get updates? On (Tanner, Dec 23, 2026).

alter table public.item_updates drop constraint item_updates_body_check;
alter table public.item_updates add constraint item_updates_body_check check (char_length(body) between 1 and 300);
alter table public.item_updates
  add column feeling text check (char_length(feeling) between 1 and 80),
  add column needs text check (char_length(needs) between 1 and 120);

alter table public.cover_settings add column updates_to_one_time boolean not null default true;
comment on column public.cover_settings.updates_to_one_time is 'True: people who gave once also get the updates about who they picked.';

-- ---------- when they started following this one ----------

alter table public.sponsors add column item_since timestamptz not null default now();
update public.sponsors set item_since = created_at;

create function private.note_new_buddy() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.item_since := now();
  return new;
end;
$$;
create trigger sponsors_new_buddy before update of item_id on public.sponsors
  for each row when (old.item_id is distinct from new.item_id and new.item_id is not null)
  execute function private.note_new_buddy();

-- ---------- who gets an update ----------

-- One JSON list, so a long one is never cut off. had_update: they've been emailed about this one before.
create function public.update_readers(target_item uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(r) order by r.created_at desc), '[]'::jsonb) from (
    select s.id, s.first_name, s.email, s.show_name, s.gift_name, s.gift_email, s.gift_sent_at, s.created_at, s.item_since,
           s.interval, s.amount_cents, s.monthly_cents, s.covers_fee, s.fee_percent,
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
revoke all on function public.update_readers(uuid) from public, anon, authenticated;
grant execute on function public.update_readers(uuid) to service_role;

-- Each active dog or program, how many people an update about it reaches, and whether it already had one
-- this month (Eastern time). For Cover's own reminder emails.
create function public.update_rows(target_nonprofit uuid)
returns table (item_id uuid, name text, photo_url text, photo_focus_x integer, photo_focus_y integer, is_group boolean, readers integer, done boolean)
language sql stable security definer set search_path = '' as $$
  select f.id, f.name, f.photo_url, f.photo_focus_x::integer, f.photo_focus_y::integer, f.is_group,
         jsonb_array_length(public.update_readers(f.id)),
         exists (select 1 from public.item_updates u where u.item_id = f.id and u.status <> 'failed'
                 and date_trunc('month', u.created_at at time zone 'America/New_York') = date_trunc('month', now() at time zone 'America/New_York'))
  from public.follow_items f
  where f.nonprofit_id = target_nonprofit and f.status = 'active'
  order by f.sort_order, f.created_at;
$$;
revoke all on function public.update_rows(uuid) from public, anon, authenticated;
grant execute on function public.update_rows(uuid) to service_role;

-- The same list for the owner's update page, for that nonprofit's team only.
create function public.updates_to_write(target_nonprofit uuid)
returns table (item_id uuid, name text, photo_url text, photo_focus_x integer, photo_focus_y integer, is_group boolean, readers integer, done boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.is_staff(target_nonprofit) then
    raise exception 'Only this nonprofit''s team can do that.' using errcode = '42501';
  end if;
  return query select * from public.update_rows(target_nonprofit);
end;
$$;
revoke all on function public.updates_to_write(uuid) from public, anon;
grant execute on function public.updates_to_write(uuid) to authenticated;

-- ---------- checking and posting ----------

-- Everything that must be right before an update is shown or saved. Returns the tidied answers and when it
-- would go out: now, or 9am on the next free day (one update per dog per day).
create function public.check_update(target_item uuid, update_text text, update_photo text default null,
                                    update_feeling text default null, update_needs text default null)
returns table (nonprofit_id uuid, body text, photo_url text, feeling text, needs text, send_after timestamptz, send_now boolean)
language plpgsql stable security definer set search_path = '' as $$
declare
  owner_nonprofit uuid;
  today date := (now() at time zone 'America/New_York')::date;
  last_day date;
begin
  select f.nonprofit_id into owner_nonprofit from public.follow_items f where f.id = target_item and f.status = 'active';
  if owner_nonprofit is null then
    raise exception 'That one isn''t on your page anymore.' using errcode = 'P0002';
  end if;
  if not private.is_staff(owner_nonprofit) then
    raise exception 'Only this nonprofit''s team can do that.' using errcode = '42501';
  end if;
  body := btrim(regexp_replace(coalesce(update_text, ''), '\s+', ' ', 'g'));
  feeling := nullif(btrim(regexp_replace(coalesce(update_feeling, ''), '\s+', ' ', 'g')), '');
  needs := nullif(btrim(regexp_replace(coalesce(update_needs, ''), '\s+', ' ', 'g')), '');
  photo_url := nullif(btrim(coalesce(update_photo, '')), '');
  if char_length(body) = 0 or char_length(body) > 300 then
    raise exception 'Write a sentence or two, up to 300 characters.' using errcode = '22023';
  end if;
  if char_length(feeling) > 80 or char_length(needs) > 120 then
    raise exception 'Keep the short answers short: a few words is plenty.' using errcode = '22023';
  end if;
  if photo_url is not null and (photo_url !~ '^https://[^[:space:]"''<>]+$' or char_length(photo_url) > 500) then
    raise exception 'That photo didn''t upload properly. Try adding it again.' using errcode = '22023';
  end if;

  -- The last day an update about this one went out (or is scheduled to).
  select max((u.send_after at time zone 'America/New_York')::date) into last_day
  from public.item_updates u where u.item_id = target_item and u.status in ('queued', 'sending', 'sent');
  nonprofit_id := owner_nonprofit;
  send_now := last_day is null or last_day < today;
  send_after := case when send_now then now() else (last_day + 1 + time '09:00') at time zone 'America/New_York' end;
  return next;
end;
$$;
revoke all on function public.check_update(uuid, text, text, text, text) from public, anon;
grant execute on function public.check_update(uuid, text, text, text, text) to authenticated;

-- Same name and first three answers as before, so the server code that is live today keeps working.
-- update_key: the page makes one for each update. If "Send" is tapped twice, or the phone loses signal
-- and tries again, the second one finds the first instead of posting a copy.
drop function public.post_update(uuid, text, text);
create function public.post_update(target_item uuid, update_text text, update_photo text default null,
                                   update_feeling text default null, update_needs text default null, update_key uuid default null)
returns table (update_id uuid, send_after timestamptz, send_now boolean)
language plpgsql security definer set search_path = '' as $$
declare
  ready record;
  before public.item_updates;
begin
  perform pg_advisory_xact_lock(hashtextextended(target_item::text, 0)); -- two taps take turns
  if update_key is not null then
    select * into before from public.item_updates u where u.id = update_key;
    if found then
      if before.item_id <> target_item or not private.is_staff(before.nonprofit_id) then
        raise exception 'Only this nonprofit''s team can do that.' using errcode = '42501';
      end if;
      return query select before.id, before.send_after, before.send_after <= now();
      return;
    end if;
  end if;
  select * into ready from public.check_update(target_item, update_text, update_photo, update_feeling, update_needs);
  update_id := coalesce(update_key, gen_random_uuid());
  insert into public.item_updates (id, nonprofit_id, item_id, body, photo_url, feeling, needs, created_by, send_after)
  values (update_id, ready.nonprofit_id, target_item, ready.body, ready.photo_url, ready.feeling, ready.needs, (select auth.uid()), ready.send_after);
  send_after := ready.send_after;
  send_now := ready.send_now;
  return next;
end;
$$;
revoke all on function public.post_update(uuid, text, text, text, text, uuid) from public, anon;
grant execute on function public.post_update(uuid, text, text, text, text, uuid) to authenticated;
