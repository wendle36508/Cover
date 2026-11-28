-- Fixes from the server review (Nov 28, 2026).
--
-- 1. Stripe events count as handled only once they're fully processed (processed_at). Before, an event
--    was logged first, so if the server stopped halfway, Stripe's retry was skipped as a "repeat".
-- 2. Waiting emails (adoption notes, Stripe alerts) keep a try count. A failed send stays queued and is
--    retried later instead of being deleted; after 5 failed tries it is dropped (a bad address can't loop).
-- 3. "Email me a link" (My sponsorships): at most 5 links a day per email address, on top of 3 an hour,
--    so one known address can't be used to burn Cover's daily email budget.
-- 4. Only a nonprofit's owner (or a Cover admin) can invite or remove an owner. Helpers can still invite
--    helpers. Before, any team member could make someone (even themselves) an owner.

-- 1. Handled Stripe events
alter table public.stripe_events add column processed_at timestamptz;
comment on column public.stripe_events.processed_at is 'When Cover finished handling the event. Empty = a retry should handle it.';
update public.stripe_events set processed_at = received_at where processed_at is null; -- everything before today was handled

-- 2. Try count on waiting emails
alter table public.queued_emails add column attempts integer not null default 0 check (attempts >= 0);
comment on column public.queued_emails.attempts is 'Failed sends so far. Dropped after 5.';

-- 3. A daily cap per email address on My sponsorships links
create or replace function public.manage_link_rate_check(ip_hash text, email_hash text)
returns text
language plpgsql security definer set search_path = '' as $$
declare
  verdict text := 'ok';
begin
  if (select count(*) from private.manage_link_requests r where r.ip_hash = manage_link_rate_check.ip_hash and r.created_at > now() - interval '1 hour') >= 10
     or (select count(*) from private.manage_link_requests r where r.ip_hash = manage_link_rate_check.ip_hash and r.created_at > now() - interval '1 day') >= 30 then
    verdict := 'ip';
  elsif (select count(*) from private.manage_link_requests r where r.email_hash = manage_link_rate_check.email_hash and r.created_at > now() - interval '1 hour') >= 3
     or (select count(*) from private.manage_link_requests r where r.email_hash = manage_link_rate_check.email_hash and r.created_at > now() - interval '1 day') >= 5 then
    verdict := 'email';
  end if;
  if verdict = 'ok' then
    insert into private.manage_link_requests (ip_hash, email_hash) values (ip_hash, email_hash);
  end if;
  delete from private.manage_link_requests where id in (
    select id from private.manage_link_requests where created_at < now() - interval '2 days' limit 500
  );
  return verdict;
end;
$$;
revoke execute on function public.manage_link_rate_check(text, text) from public, anon, authenticated;
grant execute on function public.manage_link_rate_check(text, text) to service_role;

-- 4. Owners only, for owner invites
create function private.is_owner(target uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.staff s
    where s.nonprofit_id = target and s.user_id = (select auth.uid()) and s.role = 'owner'
  );
$$;
revoke execute on function private.is_owner(uuid) from public;
grant execute on function private.is_owner(uuid) to authenticated;

create or replace function public.invite_to_nonprofit(target uuid, invite_email text, invite_role text default 'owner')
returns void
language plpgsql security definer set search_path = '' as $$
declare
  clean_email text := lower(btrim(coalesce(invite_email, '')));
  can_manage_owners boolean := private.is_owner(target) or private.is_cover_admin();
begin
  if not private.is_staff(target) then
    raise exception 'You can only invite people to your own nonprofit.' using errcode = '42501';
  end if;
  if clean_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]{2,}$' or char_length(clean_email) > 254 then
    raise exception 'That email doesn''t look right.' using errcode = 'P0001';
  end if;
  if invite_role not in ('owner', 'admin') then
    raise exception 'Unknown role.' using errcode = 'P0001';
  end if;
  -- Making someone an owner, or changing an owner's invite, is the owner's call.
  if not can_manage_owners and (
    invite_role = 'owner'
    or exists (select 1 from public.staff_invites i where i.nonprofit_id = target and i.email = clean_email and i.role = 'owner')
  ) then
    raise exception 'Only the owner can invite another owner. You can invite a helper.' using errcode = '42501';
  end if;
  insert into public.staff_invites (nonprofit_id, email, role, invited_by)
  values (target, clean_email, invite_role, (select auth.uid()))
  on conflict (nonprofit_id, email) do update set role = excluded.role, invited_by = excluded.invited_by, created_at = now();
end;
$$;
revoke execute on function public.invite_to_nonprofit(uuid, text, text) from public, anon;
grant execute on function public.invite_to_nonprofit(uuid, text, text) to authenticated;

create or replace function public.cancel_invite(target uuid, invite_email text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.is_staff(target) then
    raise exception 'You can only change your own nonprofit''s invites.' using errcode = '42501';
  end if;
  if not (private.is_owner(target) or private.is_cover_admin())
     and exists (select 1 from public.staff_invites i where i.nonprofit_id = target and i.email = lower(btrim(invite_email)) and i.role = 'owner') then
    raise exception 'Only the owner can cancel an owner''s invite.' using errcode = '42501';
  end if;
  delete from public.staff_invites where nonprofit_id = target and email = lower(btrim(invite_email));
end;
$$;
revoke execute on function public.cancel_invite(uuid, text) from public, anon;
grant execute on function public.cancel_invite(uuid, text) to authenticated;
