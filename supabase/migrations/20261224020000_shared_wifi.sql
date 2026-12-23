-- Rehearsal finding, Dec 23, 2026: at an adoption event everyone shares one Wi-Fi address, and only 10
-- people an hour could open the checkout. Now 40 an hour and 120 a day for one address. The limit for one
-- email (5 an hour), the robot check and Stripe's own fraud checks stay as they were.

create or replace function public.checkout_rate_check(ip_hash text, email_hash text)
returns text
language plpgsql security definer set search_path = '' as $$
declare
  verdict text := 'ok';
begin
  if (select count(*) from private.checkout_attempts a where a.ip_hash = checkout_rate_check.ip_hash and a.created_at > now() - interval '1 hour') >= 40
     or (select count(*) from private.checkout_attempts a where a.ip_hash = checkout_rate_check.ip_hash and a.created_at > now() - interval '1 day') >= 120 then
    verdict := 'ip';
  elsif (select count(*) from private.checkout_attempts a where a.email_hash = checkout_rate_check.email_hash and a.created_at > now() - interval '1 hour') >= 5 then
    verdict := 'email';
  end if;
  insert into private.checkout_attempts (ip_hash, email_hash, blocked) values (ip_hash, email_hash, verdict <> 'ok');
  delete from private.checkout_attempts where id in (
    select id from private.checkout_attempts where created_at < now() - interval '2 days' limit 500
  );
  return verdict;
end;
$$;
revoke execute on function public.checkout_rate_check(text, text) from public, anon, authenticated;
grant execute on function public.checkout_rate_check(text, text) to service_role;
