-- The durable submission metadata is required to retain routing, custom fields,
-- and attachments when Zendesk is temporarily unavailable. Clear file bytes
-- after successful synchronization; do not expose this column to portal clients.
alter table tickets add column if not exists smart_intake_json text not null default '';
