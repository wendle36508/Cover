-- Nothing fails silently (Dec 23, 2026; before Lucky Pup's Jan 1, 2027 launch).
--
--   1. Every sponsor and owner email now waits in one line (queued_emails) and is sent from there.
--      Each person's email is its own row, so a retry only goes to the people whose email failed.
--   2. Rows are claimed before sending, and a claimed batch keeps one key (batch_key). If the server
--      stops halfway, the same batch is sent again with the same key and Resend ignores the repeat,
--      so nobody gets an email twice.
--   3. The daily limit is a setting (cover_settings.resend_daily_limit). Moving to a paid Resend plan is
--      one change: set it to null (no daily limit).
--   4. What Resend says afterward (delivered, bounced, marked as spam) is kept in email_events, and
--      addresses that bounce or complain are never emailed again (email_suppressions).
--   5. cover_alerts: anything that needs a person. Emailed to Cover's admins in one note, and shown in HQ.
-- Everything here is private: only Cover's server reads or writes these tables.

-- ---------- 1. Settings ----------

create table public.cover_settings (
  id boolean primary key default true check (id), -- only one row can exist
  resend_daily_limit integer default 100 check (resend_daily_limit >= 40),
  last_send_run_at timestamptz, -- when the 15-minute email job last finished its work
  updated_at timestamptz not null default now()
);
comment on table public.cover_settings is 'Cover-wide settings (one row).';
comment on column public.cover_settings.resend_daily_limit is 'Emails a day our Resend plan allows. Free plan: 100. Null: no daily limit (paid plans).';
insert into public.cover_settings default values;
alter table public.cover_settings enable row level security;
revoke all on public.cover_settings from anon, authenticated;
grant select on public.cover_settings to service_role;

-- ---------- 2. The waiting line ----------

alter table public.queued_emails
  alter column nonprofit_id drop not null, -- alerts to Cover's admins belong to no nonprofit
  add column update_id uuid references public.item_updates (id) on delete cascade,
  add column batch_key uuid,
  add column claimed_at timestamptz,
  add column batch_started_at timestamptz,
  add column send_alone boolean not null default false,
  add column last_error text;
comment on column public.queued_emails.batch_key is 'Set when a run takes this email. The whole batch is always retried together under this key, so Resend can ignore a repeat.';
comment on column public.queued_emails.send_alone is 'This batch was refused as a whole (usually one bad address), so each email is sent by itself.';
create index queued_emails_batch_idx on public.queued_emails (batch_key) where batch_key is not null;
create index queued_emails_update_idx on public.queued_emails (update_id) where update_id is not null;
alter table public.queued_emails drop constraint queued_emails_kind_check;
alter table public.queued_emails add constraint queued_emails_kind_check
  check (kind in ('adopted', 'stripe_alert', 'update', 'welcome', 'gift', 'gift_set', 'reminder',
                  'card_failed', 'card_reminder', 'card_closed', 'cover_alert'));
alter table public.queued_emails add constraint queued_emails_nonprofit_check
  check (kind = 'cover_alert' or nonprofit_id is not null);

alter table public.sponsor_emails
  add column update_id uuid references public.item_updates (id) on delete set null;
alter table public.sponsor_emails drop constraint sponsor_emails_nonprofit_check;
alter table public.sponsor_emails add constraint sponsor_emails_nonprofit_check
  check (kind in ('manage_link', 'cover_alert') or nonprofit_id is not null);
create index sponsor_emails_update_idx on public.sponsor_emails (update_id) where update_id is not null;
create index sponsor_emails_provider_idx on public.sponsor_emails (provider_id) where provider_id is not null;
create index sponsor_emails_created_idx on public.sponsor_emails (created_at);
alter table public.sponsor_emails drop constraint sponsor_emails_kind_check;
alter table public.sponsor_emails add constraint sponsor_emails_kind_check
  check (kind in ('adopted', 'update', 'manage_link', 'welcome', 'gift', 'reminder', 'stripe_alert', 'gift_set',
                  'card_failed', 'card_reminder', 'card_closed', 'cover_alert'));

-- ---------- 3. What Resend tells us, and who we no longer email ----------

create table public.email_events (
  id text primary key, -- the webhook message's own id, so a repeat is ignored
  type text not null,
  provider_id text,
  to_email text,
  detail text,
  happened_at timestamptz not null default now(),
  received_at timestamptz not null default now()
);
comment on table public.email_events is 'Delivery news from Resend: delivered, delayed, bounced, marked as spam, failed.';
create index email_events_provider_idx on public.email_events (provider_id);
alter table public.email_events enable row level security;
revoke all on public.email_events from anon, authenticated;
grant select, insert on public.email_events to service_role;

create table public.email_suppressions (
  email text primary key check (email = lower(btrim(email))),
  reason text not null check (reason in ('bounced', 'complained', 'suppressed')),
  detail text,
  created_at timestamptz not null default now()
);
comment on table public.email_suppressions is 'Addresses Cover stops emailing: the mailbox does not exist, or the person marked an email as spam.';
alter table public.email_suppressions enable row level security;
revoke all on public.email_suppressions from anon, authenticated;
grant select, insert, delete on public.email_suppressions to service_role;

-- ---------- 4. Alerts ----------

create table public.cover_alerts (
  id bigint generated always as identity primary key,
  key text not null unique check (char_length(key) <= 200), -- the same problem is only raised once
  message text not null check (char_length(message) between 1 and 600),
  created_at timestamptz not null default now(),
  emailed_at timestamptz,
  resolved_at timestamptz
);
comment on table public.cover_alerts is 'Problems a person at Cover should look at. Emailed once to Cover''s admins and listed in HQ until marked done.';
create index cover_alerts_open_idx on public.cover_alerts (created_at) where resolved_at is null;
alter table public.cover_alerts enable row level security;
revoke all on public.cover_alerts from anon, authenticated;
grant select, insert, update on public.cover_alerts to service_role;

create function public.raise_alert(alert_key text, alert_message text) returns void
language sql security definer set search_path = '' as $$
  insert into public.cover_alerts (key, message) values (left(alert_key, 200), left(alert_message, 600))
  on conflict (key) do nothing;
$$;

-- Problems nothing else reports: a Stripe message Cover never finished handling (Stripe's own retries
-- get an hour first), and whatever the nightly Stripe check flagged.
create function public.raise_overdue_alerts() returns void
language sql security definer set search_path = '' as $$
  insert into public.cover_alerts (key, message)
  select 'stripe_event:' || e.id,
         'Stripe sent "' || e.type || '" and Cover couldn''t finish handling it. Stripe keeps retrying for about 3 days, and the nightly check fixes what it can. Event ' || e.id || '.'
  from public.stripe_events e
  where e.processed_at is null and e.received_at between now() - interval '7 days' and now() - interval '1 hour'
  union all
  select 'sync:' || i.id,
         left('The nightly Stripe check flagged a sponsorship at ' || coalesce(n.name, 'a nonprofit') || ': '
              || replace(i.kind, '_', ' ') || ' (Cover said ' || coalesce(i.cover_status, 'nothing') || ', Stripe said ' || coalesce(i.stripe_status, 'nothing') || ').', 600)
  from public.stripe_sync_issues i left join public.nonprofits n on n.id = i.nonprofit_id
  where i.resolved_at is null and i.found_at > now() - interval '7 days'
  on conflict (key) do nothing;
$$;

-- ---------- 5. Putting emails in the line ----------

-- Everything a run needs to put one email in the line, from the JSON the server sends.
create type private.new_email as (
  nonprofit_id uuid, sponsor_id uuid, item_id uuid, kind text, to_email text, from_line text,
  subject text, html text, text_body text, stop_url text, was_stage smallint, stage smallint
);

-- Welcome, gift and card emails. In one step: mark the sponsor as handled and put their email in the
-- line. Two runs at once can't both do it, and a crash can't mark someone as handled without an email.
create function public.queue_sponsor_emails(claim text, emails jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  r private.new_email;
  queued integer := 0;
begin
  if claim not in ('welcome', 'gift', 'card') then
    raise exception 'Unknown claim.' using errcode = '22023';
  end if;
  for r in select * from jsonb_populate_recordset(null::private.new_email, emails) loop
    if claim = 'welcome' then
      update public.sponsors set certificate_sent_at = now() where id = r.sponsor_id and certificate_sent_at is null;
    elsif claim = 'gift' then
      update public.sponsors set gift_sent_at = now() where id = r.sponsor_id and gift_sent_at is null;
    else
      update public.sponsors set card_notice = r.stage, card_notice_at = now()
      where id = r.sponsor_id and card_notice = r.was_stage and card_notice < r.stage and status = case when r.stage = 3 then 'canceled' else 'past_due' end;
    end if;
    if found then
      if claim = 'card' then -- an older card email still waiting is out of date now
        delete from public.queued_emails q where q.sponsor_id = r.sponsor_id and q.kind like 'card%' and q.batch_key is null;
      end if;
      insert into public.queued_emails (nonprofit_id, sponsor_id, item_id, kind, to_email, from_line, subject, html, text_body, stop_url, send_after)
      values (r.nonprofit_id, r.sponsor_id, r.item_id, r.kind, r.to_email, r.from_line, r.subject, r.html, r.text_body, r.stop_url, now());
      queued := queued + 1;
    end if;
  end loop;
  return queued;
end;
$$;

-- One owner update: mark it handed over and put every sponsor's email in the line, all or nothing.
-- Returns how many were queued, or null when another run already did it.
create function public.queue_update_emails(target_update uuid, emails jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  queued integer;
begin
  update public.item_updates set status = 'sent', sent_at = now() where id = target_update and status = 'queued';
  if not found then
    return null;
  end if;
  insert into public.queued_emails (nonprofit_id, sponsor_id, item_id, update_id, kind, to_email, from_line, subject, html, text_body, stop_url, send_after)
  select r.nonprofit_id, r.sponsor_id, r.item_id, target_update, 'update', r.to_email, r.from_line, r.subject, r.html, r.text_body, r.stop_url, now()
  from jsonb_populate_recordset(null::private.new_email, emails) r;
  get diagnostics queued = row_count;
  return queued;
end;
$$;

-- "Mark adopted": who is owed a note, saved in the same step as the adoption itself. If anything goes
-- wrong before the notes are written, the 15-minute job writes them.
create table public.notes_owed (
  item_id uuid not null references public.follow_items (id) on delete cascade,
  sponsor_id uuid not null references public.sponsors (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (item_id, sponsor_id)
);
comment on table public.notes_owed is 'Sponsors who still need the note about a dog that was adopted (or a program that finished).';
create index notes_owed_sponsor_idx on public.notes_owed (sponsor_id);
alter table public.notes_owed enable row level security;
revoke all on public.notes_owed from anon, authenticated;
grant select on public.notes_owed to service_role;

-- Same as before (20261114050000_sponsor_emails.sql), plus the notes owed.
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
  ), owed as (
    insert into public.notes_owed (item_id, sponsor_id)
    select target_item, m.id from moved m where m.status in ('active', 'past_due')
    on conflict do nothing
  )
  select m.id, m.first_name, m.email, m.updates_off
  from moved m
  where m.status in ('active', 'past_due');
end;
$$;

-- Notes written: take these sponsors off the owed list and put their emails in the line, in one step.
-- skipped: sponsors who don't get one (updates off). Anyone already written to about this one is left out.
create function public.queue_adoption_notes(target_item uuid, emails jsonb, skipped jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  queued integer;
begin
  delete from public.notes_owed o where o.item_id = target_item and (
    exists (select 1 from public.queued_emails q where q.sponsor_id = o.sponsor_id and q.item_id = target_item and q.kind = 'adopted' and q.created_at >= o.created_at)
    or exists (select 1 from public.sponsor_emails e where e.sponsor_id = o.sponsor_id and e.item_id = target_item and e.kind = 'adopted' and e.created_at >= o.created_at));
  with done as (
    delete from public.notes_owed o where o.item_id = target_item and o.sponsor_id in (select x::uuid from jsonb_array_elements_text(skipped) x)
    returning o.sponsor_id
  )
  insert into public.sponsor_emails (nonprofit_id, sponsor_id, item_id, kind, status)
  select f.nonprofit_id, d.sponsor_id, target_item, 'adopted', 'skipped' from done d join public.follow_items f on f.id = target_item;
  with written as (
    select * from jsonb_populate_recordset(null::private.new_email, emails)
  ), done as (
    delete from public.notes_owed o where o.item_id = target_item and o.sponsor_id in (select w.sponsor_id from written w)
    returning o.sponsor_id
  )
  insert into public.queued_emails (nonprofit_id, sponsor_id, item_id, kind, to_email, from_line, subject, html, text_body, stop_url, send_after)
  select w.nonprofit_id, w.sponsor_id, target_item, 'adopted', w.to_email, w.from_line, w.subject, w.html, w.text_body, w.stop_url, now()
  from written w join done d on d.sponsor_id = w.sponsor_id;
  get diagnostics queued = row_count;
  return queued;
end;
$$;

-- Emails to owners and to Cover's admins: mark what they're about as handled and save them, in one step.
-- Give one of: reminder_due (a scheduled reminder), nudged (sponsor ids waiting for a first photo), or
-- alerts (cover_alerts ids). Returns false when another run already did it.
create function public.queue_owner_emails(emails jsonb, reminder_due date default null, nudged jsonb default null, alerts jsonb default null)
returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  np uuid := (emails -> 0 ->> 'nonprofit_id')::uuid;
begin
  if reminder_due is not null then
    insert into public.update_reminders (nonprofit_id, due_on) values (np, reminder_due) on conflict do nothing;
  elsif nudged is not null then
    insert into public.first_update_nudges (sponsor_id, nonprofit_id)
    select x::uuid, np from jsonb_array_elements_text(nudged) x on conflict do nothing;
  elsif alerts is not null then
    update public.cover_alerts set emailed_at = now() where emailed_at is null and id in (select x::bigint from jsonb_array_elements_text(alerts) x);
  else
    raise exception 'Say what these emails are about.' using errcode = '22023';
  end if;
  if not found then
    return false;
  end if;
  insert into public.queued_emails (nonprofit_id, kind, to_email, from_line, subject, html, text_body, stop_url, send_after)
  select r.nonprofit_id, r.kind, r.to_email, r.from_line, r.subject, r.html, r.text_body, r.stop_url, now()
  from jsonb_populate_recordset(null::private.new_email, emails) r;
  return true;
end;
$$;

-- ---------- 6. Taking emails out of the line ----------

-- The next batch to send (up to 100), oldest and most important first, within today's limit.
-- 30 of the day's emails are kept for sign-in links: urgent alerts may use 20 of those, never the last 10.
create function public.claim_queued_emails(max_rows integer default 100) returns setof public.queued_emails
language plpgsql security definer set search_path = '' as $$
declare
  day_start timestamptz := date_trunc('day', now() at time zone 'utc') at time zone 'utc';
  daily_limit integer;
  sent_all integer;
  sent_links integer;
  room integer;
  urgent_room integer;
  this_batch uuid;
begin
  perform pg_advisory_xact_lock(720331001); -- one claim at a time, so two runs never both use the same room

  -- A run that stopped halfway: the exact same batch again, under the same key. The wait doubles each time
  -- (10 minutes, 20, 40... up to 4 hours), so one batch Resend can't answer doesn't hold up everyone else's.
  select q.batch_key into this_batch from public.queued_emails q
  where q.claimed_at < now() - least(interval '4 hours', greatest(interval '10 minutes', q.claimed_at - q.batch_started_at))
  order by q.claimed_at limit 1;
  if this_batch is not null then
    return query
      with again as (update public.queued_emails q set claimed_at = now() where q.batch_key = this_batch returning q.*)
      select * from again order by id;
    return;
  end if;

  -- People who shouldn't get this email anymore: a dead address, or updates turned off since it was written.
  with dropped as (
    delete from public.queued_emails q
    where q.batch_key is null and q.send_after <= now() and (
      -- Cover's own alerts are always tried, whatever happened to an earlier one.
      (q.kind <> 'cover_alert' and exists (select 1 from public.email_suppressions x where x.email = lower(btrim(q.to_email))))
      -- Canceled or refunded while the email waited: "thanks for sponsoring" would be wrong now.
      or (q.kind in ('welcome', 'gift', 'gift_set') and exists (select 1 from public.sponsors s where s.id = q.sponsor_id and s.status = 'canceled'))
      or (q.kind in ('update', 'adopted') and exists (select 1 from public.sponsors s where s.id = q.sponsor_id and s.updates_off))
      or (q.kind = 'update' and exists (select 1 from public.sponsors s where s.id = q.sponsor_id and s.status not in ('active', 'past_due', 'gave_once')))
      -- Paid since the card email was written: "your card didn't go through" would be wrong now.
      or (q.kind in ('card_failed', 'card_reminder') and exists (select 1 from public.sponsors s where s.id = q.sponsor_id and s.status <> 'past_due'))
    )
    returning q.*
  ), told as ( -- an email someone was counting on, to an address that doesn't work: a person should know
    insert into public.cover_alerts (key, message)
    select 'suppressed:' || d.id,
           left('Cover couldn''t send "' || d.subject || '" to ' || d.to_email || ' because an earlier email to that address bounced or was marked as spam.', 600)
    from dropped d
    where d.kind not in ('update', 'adopted') and exists (select 1 from public.email_suppressions x where x.email = lower(btrim(d.to_email)))
      and not (d.kind in ('welcome', 'gift', 'gift_set') and exists (select 1 from public.sponsors s where s.id = d.sponsor_id and s.status = 'canceled'))
    on conflict (key) do nothing
  )
  insert into public.sponsor_emails (nonprofit_id, sponsor_id, item_id, update_id, kind, status)
  select d.nonprofit_id, d.sponsor_id, d.item_id, d.update_id, d.kind, 'skipped' from dropped d;

  select c.resend_daily_limit into daily_limit from public.cover_settings c;
  if daily_limit is null then
    room := max_rows;
    urgent_room := max_rows;
  else
    -- Emails taken by another run but not logged yet count as sent.
    -- (Counted in one statement, so a batch being logged right now can't be missed by both counts.)
    select count(*) filter (where e.kind <> 'manage_link') + (select count(*) from public.queued_emails q where q.batch_key is not null),
           count(*) filter (where e.kind = 'manage_link')
    into sent_all, sent_links
    from public.sponsor_emails e where e.status = 'sent' and e.created_at >= day_start;
    room := greatest(0, daily_limit - 30 - sent_all);
    urgent_room := greatest(0, daily_limit - 10 - sent_all - sent_links);
  end if;

  this_batch := gen_random_uuid();
  return query
    with ranked as (
      select q.id, q.kind in ('stripe_alert', 'cover_alert') as urgent,
             row_number() over (order by
               case when q.kind in ('stripe_alert', 'cover_alert') then 0 when q.kind in ('welcome', 'gift_set', 'gift') then 1
                    when q.kind like 'card%' then 2 when q.kind = 'reminder' then 3 else 4 end, q.id) as place
      from public.queued_emails q
      where q.batch_key is null and q.send_after <= now()
    ), counted as (
      select r.id, r.urgent, r.place, count(*) filter (where r.urgent) over () as urgent_total from ranked r
    ), picked as (
      select c.id from counted c
      where case when c.urgent then c.place <= urgent_room
                 else c.place <= least(room, urgent_room) and c.place > c.urgent_total end
      order by c.place limit greatest(1, least(max_rows, 100))
    ), taken as (
      update public.queued_emails q set batch_key = this_batch, claimed_at = now(), batch_started_at = now(), send_alone = false
      where q.id in (select p.id from picked p) returning q.*
    )
    select * from taken order by id;
end;
$$;

-- What happened to each email in a batch, all in one step. outcomes: [{ id, outcome, provider_id, error }]
--   sent: logged and removed.  retry: tried again later (1, 2, 3, then 4 hours), 5 tries in all.
--   wait: not this email's fault (Resend is full or refusing us); tried again at retry_at, no try used.
--   lost: we can't tell whether it went out, so it is NOT sent again; a person is told.
create function public.finish_queued_emails(outcomes jsonb, retry_at timestamptz default null)
returns table (sent integer, waiting integer, gave_up integer)
language plpgsql security definer set search_path = '' as $$
declare
  o record;
  q public.queued_emails;
  max_tries constant integer := 5;
begin
  sent := 0; waiting := 0; gave_up := 0;
  for o in select * from jsonb_to_recordset(outcomes) as x(id bigint, outcome text, provider_id text, error text) loop
    select * into q from public.queued_emails w where w.id = o.id for update;
    if not found then continue; end if;
    if o.outcome = 'sent' then
      insert into public.sponsor_emails (nonprofit_id, sponsor_id, item_id, update_id, kind, status, provider_id)
      values (q.nonprofit_id, q.sponsor_id, q.item_id, q.update_id, q.kind, 'sent', o.provider_id);
      delete from public.queued_emails w where w.id = q.id;
      if q.update_id is not null then
        update public.item_updates u set emailed = u.emailed + 1 where u.id = q.update_id;
      end if;
      sent := sent + 1;
    elsif o.outcome = 'wait' or (o.outcome = 'retry' and q.attempts + 1 < max_tries) then
      update public.queued_emails w set
        attempts = q.attempts + case when o.outcome = 'retry' then 1 else 0 end,
        send_after = case when o.outcome = 'retry' then now() + make_interval(hours => q.attempts + 1) else coalesce(retry_at, now() + interval '1 hour') end,
        batch_key = null, claimed_at = null, batch_started_at = null, send_alone = false, last_error = left(o.error, 300)
      where w.id = q.id;
      waiting := waiting + 1;
    else
      insert into public.sponsor_emails (nonprofit_id, sponsor_id, item_id, update_id, kind, status)
      values (q.nonprofit_id, q.sponsor_id, q.item_id, q.update_id, q.kind, 'failed');
      delete from public.queued_emails w where w.id = q.id;
      if q.kind <> 'cover_alert' then -- an alert about a failed alert would go round forever; HQ still lists it
        perform public.raise_alert('email:' || q.id, case when o.outcome = 'lost'
          then 'Cover can''t tell if an email went out, so it won''t send it again: "' || q.subject || '" to ' || q.to_email || '.'
          else 'Cover gave up on an email after ' || max_tries || ' tries: "' || q.subject || '" to ' || q.to_email || '. ' || coalesce(o.error, '') end);
      end if;
      gave_up := gave_up + 1;
    end if;
    -- Every email of an update failed for good: say so on the update.
    if q.update_id is not null then
      update public.item_updates u set status = 'failed'
      where u.id = q.update_id and u.status = 'sent' and u.emailed = 0
        and not exists (select 1 from public.queued_emails w where w.update_id = u.id)
        and exists (select 1 from public.sponsor_emails e where e.update_id = u.id and e.status = 'failed');
    end if;
  end loop;
  return next;
end;
$$;

-- ---------- 7. Is there anything to do? Is anything stuck? ----------

create function public.email_work_due() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.item_updates where status = 'queued' and send_after <= now())
      or exists (select 1 from public.queued_emails where send_after <= now())
      or exists (select 1 from public.welcome_emails_due(1))
      or exists (select 1 from public.gift_emails_due(1))
      or exists (select 1 from public.card_notices_due(1))
      or exists (select 1 from public.cover_alerts where emailed_at is null)
      or exists (select 1 from public.notes_owed)
      or exists (select 1 from public.stripe_events where processed_at is null and received_at between now() - interval '7 days' and now() - interval '1 hour')
      or exists (select 1 from public.stripe_sync_issues i where i.resolved_at is null and i.found_at > now() - interval '7 days'
                 and not exists (select 1 from public.cover_alerts a where a.key = 'sync:' || i.id));
$$;

-- For the outside uptime monitor, which still works when Cover's own email doesn't. Says nothing private.
-- Emails waiting for tomorrow's limit are normal; anything else overdue by 2 hours is a problem.
create function public.email_health() returns jsonb
language sql stable security definer set search_path = '' as $$
  with facts as (
    select
      exists (select 1 from public.queued_emails q where q.batch_started_at < now() - interval '2 hours')
        or exists (select 1 from public.queued_emails q where q.batch_key is null and q.last_error is not null and q.created_at < now() - interval '2 hours' and q.attempts = 0)
        as sending_stuck,
      exists (select 1 from public.cover_alerts a where a.emailed_at is null and a.created_at < now() - interval '2 hours')
        or exists (select 1 from public.sponsor_emails e where e.kind = 'cover_alert' and e.status in ('failed', 'skipped') and e.created_at > now() - interval '1 day')
        as alerts_stuck,
      -- Something has been due for an hour and the job hasn't finished a run in that hour: it stopped.
      coalesce((select c.last_send_run_at from public.cover_settings c), '-infinity') < now() - interval '1 hour' and (
        exists (select 1 from public.queued_emails q where q.send_after < now() - interval '1 hour')
        or exists (select 1 from public.item_updates u where u.status = 'queued' and u.send_after < now() - interval '1 hour')
        or exists (select 1 from public.notes_owed o where o.created_at < now() - interval '1 hour')) as job_stopped,
      exists (select 1 from public.welcome_emails_due(1) w where w.updated_at < now() - interval '2 hours') as welcomes_stuck
  )
  select jsonb_build_object('ok', not (sending_stuck or alerts_stuck or welcomes_stuck or job_stopped),
    'sending_stuck', sending_stuck, 'alerts_stuck', alerts_stuck, 'welcomes_stuck', welcomes_stuck, 'job_stopped', job_stopped) from facts;
$$;

-- The 15-minute job calls this when it finishes, so the health check can tell when it stops running.
create function public.note_send_run() returns void
language sql security definer set search_path = '' as $$
  update public.cover_settings set last_send_run_at = now() where id;
$$;

revoke all on function public.raise_alert(text, text) from public, anon, authenticated;
revoke all on function public.raise_overdue_alerts() from public, anon, authenticated;
revoke all on function public.queue_sponsor_emails(text, jsonb) from public, anon, authenticated;
revoke all on function public.queue_update_emails(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.claim_queued_emails(integer) from public, anon, authenticated;
revoke all on function public.finish_queued_emails(jsonb, timestamptz) from public, anon, authenticated;
revoke all on function public.email_work_due() from public, anon, authenticated;
revoke all on function public.email_health() from public, anon, authenticated;
revoke all on function public.note_send_run() from public, anon, authenticated;
revoke all on function public.queue_adoption_notes(uuid, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.queue_owner_emails(jsonb, date, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.note_send_run() to service_role;
grant execute on function public.queue_adoption_notes(uuid, jsonb, jsonb) to service_role;
grant execute on function public.queue_owner_emails(jsonb, date, jsonb, jsonb) to service_role;
grant execute on function public.raise_alert(text, text) to service_role;
grant execute on function public.raise_overdue_alerts() to service_role;
grant execute on function public.queue_sponsor_emails(text, jsonb) to service_role;
grant execute on function public.queue_update_emails(uuid, jsonb) to service_role;
grant execute on function public.claim_queued_emails(integer) to service_role;
grant execute on function public.finish_queued_emails(jsonb, timestamptz) to service_role;
grant execute on function public.email_work_due() to service_role;
grant execute on function public.email_health() to service_role;

-- The 15-minute job, now with one question: is there anything to do?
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
        where public.email_work_due();
      $job$
    );
  end if;
end;
$outer$;

-- ---------- 8. HQ ----------

-- Same numbers as before (20261118010000_queued_emails.sql), plus bounces, retries, the limit and open alerts.
create or replace function public.admin_reliability() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  day_start timestamptz := date_trunc('day', now() at time zone 'utc') at time zone 'utc';
begin
  if not private.is_cover_admin() then
    raise exception 'Only Cover admins can see this.' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'emails_sent_today', (select count(*) from public.sponsor_emails where status = 'sent' and created_at >= day_start),
    'emails_failed_24h', (select count(*) from public.sponsor_emails where status = 'failed' and created_at > now() - interval '1 day'),
    'updates_held', (select count(*) from public.item_updates where status = 'queued' and send_after > now())
                    + (select count(*) from public.queued_emails where attempts = 0),
    'emails_retrying', (select count(*) from public.queued_emails where attempts > 0),
    'email_limit', (select resend_daily_limit from public.cover_settings),
    'emails_bounced_7d', (select count(*) from public.email_events where type in ('email.bounced', 'email.complained', 'email.suppressed') and received_at > now() - interval '7 days'),
    'emails_delivered_7d', (select count(distinct provider_id) from public.email_events where type = 'email.delivered' and received_at > now() - interval '7 days'),
    'last_webhook_at', (select max(received_at) from public.stripe_events),
    'checkout_blocked_24h', (select count(*) from private.checkout_attempts where blocked and created_at > now() - interval '1 day'),
    'last_sync', (select to_jsonb(r) from public.stripe_sync_runs r order by r.started_at desc limit 1),
    'open_alerts', (
      select coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'message', a.message, 'created_at', a.created_at) order by a.created_at desc), '[]'::jsonb)
      from (select * from public.cover_alerts where resolved_at is null and key not like 'sync:%' order by created_at desc limit 20) a
    ),
    'open_issues', (
      select coalesce(jsonb_agg(x order by x.found_at desc), '[]'::jsonb) from (
        select i.id, i.kind, i.cover_status, i.stripe_status, i.detail, i.found_at, n.name as nonprofit,
               coalesce(nullif(s.business_name, ''), s.first_name) as sponsor
        from public.stripe_sync_issues i
        left join public.nonprofits n on n.id = i.nonprofit_id
        left join public.sponsors s on s.id = i.sponsor_id
        where i.resolved_at is null
        order by i.found_at desc
        limit 20
      ) x
    )
  );
end;
$$;

create function public.admin_resolve_alert(alert_id bigint) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.is_cover_admin() then
    raise exception 'Only Cover admins can do that.' using errcode = '42501';
  end if;
  update public.cover_alerts set resolved_at = now() where id = alert_id and resolved_at is null;
end;
$$;
revoke execute on function public.admin_resolve_alert(bigint) from public, anon;
grant execute on function public.admin_resolve_alert(bigint) to authenticated;
