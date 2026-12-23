-- "Orders" ticket view: tickets that have or ever had a bill/order tag.
-- `ever_order` is sticky: once set it stays set, even after the tag is removed
-- in Zendesk. A trigger keeps it current for every insert/update path (Zendesk
-- sync, portal-created order tickets, edits). Forward-only, idempotent.
alter table tickets add column if not exists ever_order boolean not null default false;

create or replace function tickets_mark_ever_order() returns trigger language plpgsql as $$
begin
  if coalesce(new.tags, '') ~* '(^|,)\s*(bill|order|billing|pending_order|need_invoice)\s*(,|$)' then
    new.ever_order := true;
  elsif tg_op = 'UPDATE' and old.ever_order then
    new.ever_order := true;
  end if;
  return new;
end;
$$;

drop trigger if exists tickets_ever_order on tickets;
create trigger tickets_ever_order before insert or update on tickets
  for each row execute function tickets_mark_ever_order();

-- Backfill from current tags and the order/invoice views tickets were already in.
update tickets set ever_order = true
 where view_label in ('Pending Orders', 'Need Invoice')
    or coalesce(tags, '') ~* '(^|,)\s*(bill|order|billing|pending_order|need_invoice)\s*(,|$)';

create index if not exists tickets_ever_order_idx on tickets (id) where ever_order;
-- "Invoice sent" view looks up internal notes per ticket.
create index if not exists ticket_comments_internal_idx on ticket_comments (ticket_id) where public_note = false;
