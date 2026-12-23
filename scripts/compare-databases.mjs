#!/usr/bin/env node
/**
 * Compare two copies of the portal database before one replaces the other.
 *
 *   SOURCE_DATABASE_URL=… TARGET_DATABASE_URL=… node scripts/compare-databases.mjs
 *
 * Reads only. Compares migrations, tables, columns, constraints, indexes, a
 * checksum of every row, and that each sequence is past its highest id. Prints
 * names and counts, never row contents. Exits 1 on any difference.
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

const SCHEMA = {
  columns: `select table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable as item
            from information_schema.columns where table_schema = 'public'`,
  constraints: `select conrelid::regclass || ' ' || pg_get_constraintdef(oid) as item
                from pg_constraint where connamespace = 'public'::regnamespace and contype <> 'n'`,
  indexes: `select indexdef as item from pg_indexes where schemaname = 'public'`,
  migrations: `select name as item from public._migrations`,
};

/** Everything compared, from one consistent snapshot. */
export async function describeDatabase(client) {
  // Session settings change how values are written as text.
  await client.query("begin transaction isolation level repeatable read read only");
  await client.query("set local timezone = 'UTC'; set local datestyle = 'ISO'; set local extra_float_digits = 1; set local statement_timeout = 0; set local search_path = public");
  try {
    const result = { tables: {}, sequences: [] };
    for (const [name, query] of Object.entries(SCHEMA)) {
      result[name] = (await client.query(query)).rows.map((row) => row.item).sort();
    }
    const tables = await client.query("select format('%I', tablename) as name from pg_tables where schemaname = 'public' order by 1");
    for (const { name } of tables.rows) {
      const columns = await client.query(
        "select string_agg(format('%I', column_name), ', ' order by column_name) as list from information_schema.columns where table_schema = 'public' and format('%I', table_name) = $1", [name]);
      // A sum of per-row hashes does not depend on row order.
      const { rows } = await client.query(
        `select count(*)::text as rows, coalesce(sum(('x' || substr(md5(row(${columns.rows[0].list})::text), 1, 15))::bit(60)::bigint), 0)::text as checksum from public.${name}`);
      result.tables[name] = rows[0];
    }
    const sequences = await client.query(`
      select format('%I', t.relname) as table, format('%I', a.attname) as column,
             format('%I.%I', n.nspname, s.relname) as sequence
      from pg_class s join pg_depend d on d.objid = s.oid and d.deptype in ('a', 'i')
      join pg_class t on t.oid = d.refobjid join pg_attribute a on a.attrelid = t.oid and a.attnum = d.refobjsubid
      join pg_namespace n on n.oid = s.relnamespace
      where s.relkind = 'S' and n.nspname = 'public' order by 1`);
    for (const { table, column, sequence } of sequences.rows) {
      const { rows } = await client.query(
        `select coalesce((select max(${column}) from public.${table}), 0) < (select last_value + is_called::int from ${sequence}) as ok`);
      if (!rows[0].ok) result.sequences.push(`${table}.${column}`);
    }
    return result;
  } finally {
    await client.query("rollback");
  }
}

/** @returns {string[]} one line per difference */
export function differences(source, target) {
  const found = [];
  for (const kind of Object.keys(SCHEMA)) {
    const [a, b] = [new Set(source[kind]), new Set(target[kind])];
    for (const item of a) if (!b.has(item)) found.push(`${kind}: only in source: ${item}`);
    for (const item of b) if (!a.has(item)) found.push(`${kind}: only in target: ${item}`);
  }
  for (const [name, rows] of Object.entries(source.tables)) {
    const other = target.tables[name];
    if (!other) found.push(`table ${name} is missing from the target (${rows.rows} rows)`);
    else if (other.rows !== rows.rows) found.push(`table ${name}: ${rows.rows} rows in source, ${other.rows} in target`);
    else if (other.checksum !== rows.checksum) found.push(`table ${name}: same row count, different contents`);
  }
  for (const name of Object.keys(target.tables)) if (!source.tables[name]) found.push(`table ${name} is only in the target`);
  for (const item of target.sequences) found.push(`sequence for ${item} is behind its highest id in the target`);
  return found;
}

async function open(name) {
  const connectionString = process.env[name];
  if (!connectionString) {
    console.error(`${name} is not set.`);
    process.exit(2);
  }
  const client = new pg.Client({ connectionString });
  await client.connect();
  return client;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const clients = [await open("SOURCE_DATABASE_URL"), await open("TARGET_DATABASE_URL")];
  const [source, target] = await Promise.all(clients.map(describeDatabase));
  await Promise.all(clients.map((client) => client.end()));
  for (const [name, { rows }] of Object.entries(source.tables)) console.log(`${name}: ${rows}`);
  const found = differences(source, target);
  for (const line of found) console.error(`DIFFERENT  ${line}`);
  console.log(found.length ? `${found.length} difference(s).` : "The databases match.");
  process.exit(found.length ? 1 : 0);
}
