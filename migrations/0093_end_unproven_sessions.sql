-- Sign-up used to accept any email address without checking it, and the portal
-- then treated the session as that person. End every session that began that way.
-- Nobody loses an account: the next sign-in mails a code, and the password typed
-- there becomes the password.
delete from session s using "user" u where u.id = s."userId" and not u."emailVerified";

update portal_sessions p set revoked_at = now()
from shop_customers c, "user" u
where p.revoked_at is null and c.id = p.shop_customer_id
  and lower(c.email) = lower(u.email) and not u."emailVerified";

update shop_customers c set session_token = '', session_expires = now()
from "user" u
where c.session_token <> '' and lower(c.email) = lower(u.email) and not u."emailVerified";
