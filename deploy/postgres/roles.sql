-- Run once as the postgres superuser on an empty server:
--   sudo -u postgres psql -v ON_ERROR_STOP=1 -f roles.sql
--
-- mts_owner owns every object and cannot log in. The app and the migrator have
-- separate logins that act as it. The app needs ownership, not just DML: some
-- screens still run `alter table … add column if not exists`, which Postgres
-- refuses to anyone but the owner even when the column exists.
--
-- There are no passwords: both logins use peer authentication over the Unix
-- socket (see pg_hba.conf and pg_ident.conf here).
create role mts_owner nologin;
create role mts_app login connection limit 40;
create role mts_migrator login connection limit 3;
grant mts_owner to mts_app, mts_migrator;
alter role mts_app set role = 'mts_owner';
alter role mts_migrator set role = 'mts_owner';
alter role mts_app set statement_timeout = '60s';
alter role mts_app set idle_in_transaction_session_timeout = '60s';

create database mts owner mts_owner encoding 'UTF8' template template0;
revoke all on database mts from public;
\connect mts
alter schema public owner to mts_owner;
revoke all on schema public from public;
