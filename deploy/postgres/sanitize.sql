-- Remove secrets and personal data from a REHEARSAL copy of the database.
--   sudo -u postgres psql -v ON_ERROR_STOP=1 -d mts -v confirm=rehearsal -f sanitize.sql
--
-- Anything not listed here is blanked, so a column added later is scrubbed by
-- default rather than leaked. Never run this on, or promote, a production database.
\set ON_ERROR_STOP 1
\if :{?confirm}
\else
  \set confirm no
\endif
select :'confirm' <> 'rehearsal' as refused \gset
\if :refused
  do $$ begin raise exception 'pass -v confirm=rehearsal to run this'; end $$;
\endif

begin;

-- Sessions, credentials, queued work, conversations and logs go entirely.
delete from session;
delete from verification;
delete from account;
delete from portal_sessions;
delete from oauth_codes;
delete from oauth_tokens;
delete from oauth_clients;
delete from agent_api_keys;
delete from agent_provider_keys;
delete from agent_action_events;
delete from agent_actions;
delete from agent_messages;
delete from agent_chats;
delete from agent_context;
delete from agent_handoffs;
delete from agent_memories;
delete from ai_tool_executions;
delete from pending_action_confirmations;
delete from portal_jobs;
delete from outbound_emails;
delete from audit_logs;
delete from shop_presence;

do $$
declare
  col record;
  salt text := gen_random_uuid()::text;
  hashed text;
  next_value text;
begin
  for col in
    select c.table_name, c.column_name, c.data_type
    from information_schema.columns c
    join information_schema.tables t using (table_schema, table_name)
    where c.table_schema = 'public' and t.table_type = 'BASE TABLE'
      and c.data_type in ('text', 'character varying', 'json', 'jsonb')
      -- Tables with no personal data.
      and c.table_name not in (
        '_migrations', 'products', 'product_images', 'service_catalog', 'ticket_forms', 'zendesk_fields',
        'zendesk_forms', 'role_policies', 'operational_permissions', 'portal_configurations',
        'portal_configuration_versions', 'order_items', 'agent_user_models', 'notification_preferences'
      )
      -- Columns that hold keys and choices, not content. integration_settings
      -- and payment_settings get no exceptions.
      and not (
        c.table_name not in ('integration_settings', 'payment_settings')
        and (c.column_name ~ '^(id|user_id|role|role_id|status|kind|type|lane|priority|category|subcategory|currency|channel|mode|rule_key|audience|prefix|scope|permission_level|timezone|start_time|end_time|starts_at|ends_at|due_on|delivery_on|dedupe_key|country)$'
          or c.column_name ~ '_(status|state|type|label|method)$'
          or (c.column_name ~ '_id$' and c.column_name !~ '^(external|alternative)_'))
      )
  loop
    -- The same input gives the same output, so joins by email still work; the
    -- salt is forgotten at the end.
    hashed := format('substr(md5(lower(%I::text) || %L), 1, 16)', col.column_name, salt);
    next_value := case
      when col.data_type in ('json', 'jsonb') then quote_literal('{}') || '::' || col.data_type
      when col.column_name ~ 'email' and col.table_name not in ('integration_settings', 'payment_settings', 'portal_settings')
        then format('%s || ''@example.invalid''', hashed)
      when col.column_name ~ '(^|_)name$|^(technicians?|assignee|actor|requested_by|published_by|draft_updated_by|project_manager|installation_technician|delivery_technician|facility)$'
        then format('''Person '' || %s', hashed)
      when col.column_name in ('subject', 'title') then format('''Sample '' || %s', hashed)
      else quote_literal('')
    end;
    execute format('update public.%I set %I = %s where %I is not null and %I::text <> ''''',
      col.table_name, col.column_name, next_value, col.column_name, col.column_name);
  end loop;
end $$;

-- A password hash of '' can never match. Owners for the rehearsal come from
-- BOOTSTRAP_OWNER_EMAIL, which needs an empty staff table.
delete from portal_staff;

commit;
vacuum full;
