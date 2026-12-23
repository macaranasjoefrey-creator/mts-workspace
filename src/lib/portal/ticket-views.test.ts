import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { ALL_STATUS_VIEWS, INVOICE_SENT_VIEW, ORDERS_VIEW, ticketViewClause } from "./ticket-views.ts";

const MIGRATION = readFileSync(new URL("../../../migrations/0091_ticket_order_views.sql", import.meta.url), "utf8");

async function database() {
  const db = new PGlite();
  await db.exec(`
    create table tickets (id serial primary key, subject text not null, status text not null default 'new',
      tags text not null default '', view_label text not null default '');
    create table ticket_comments (id serial primary key, ticket_id integer not null references tickets (id) on delete cascade,
      author_name text not null default '', body text not null, public_note boolean not null default true);
  `);
  return db;
}

async function ids(db: PGlite, view: string) {
  const clause = ticketViewClause(view);
  assert.ok(clause, view);
  const result = await db.query<{ subject: string }>(`select subject from tickets t where ${clause.sql.replace("?", "$1")} order by id`, clause.param ? [clause.param] : []);
  return result.rows.map((row) => row.subject);
}

test("Orders view: tickets that have or ever had a bill/order tag, backfilled and kept", async () => {
  const db = await database();
  // Rows that exist before the migration runs.
  await db.exec(`
    insert into tickets (subject, tags, view_label) values
      ('old order tag', 'order', ''),
      ('old pending order label', '', 'Pending Orders'),
      ('old billing', 'billing,urgent', ''),
      ('old project', 'pending_project', 'Pending Projects'),
      ('look-alike tag', 'border,ordering_note', '');
  `);
  await db.exec(MIGRATION);
  // New and changed rows after the migration.
  await db.exec(`
    insert into tickets (subject, tags) values ('new bill', 'bill'), ('new plain', 'printer');
    update tickets set tags = 'bill,printer' where subject = 'new plain';
    update tickets set tags = '' where subject = 'old order tag';
  `);
  // Ordered by id; the project ticket and the look-alike tags stay out.
  assert.deepEqual(await ids(db, ORDERS_VIEW), ["old order tag", "old pending order label", "old billing", "new bill", "new plain"]);
  // The old "Pending Orders" link still opens the Orders list.
  assert.deepEqual(await ids(db, "Pending Orders"), await ids(db, ORDERS_VIEW));
  await db.close();
});

test("removing the tag later does not drop the ticket from Orders", async () => {
  const db = await database();
  await db.exec(MIGRATION);
  await db.exec(`insert into tickets (subject, tags) values ('t', 'order')`);
  await db.exec(`update tickets set tags = 'printer', view_label = '' where subject = 't'`);
  await db.exec(`update tickets set ever_order = false where subject = 't'`);
  assert.deepEqual(await ids(db, ORDERS_VIEW), ["t"]);
  await db.close();
});

test("Invoice sent view: an internal note that says invoice sent, any case", async () => {
  const db = await database();
  await db.exec(MIGRATION);
  await db.exec(`
    insert into tickets (subject) values ('internal match'), ('public only'), ('other note'), ('no notes');
    insert into ticket_comments (ticket_id, body, public_note) values
      (1, 'Invoice SENT to customer on 12/2', false),
      (2, 'invoice sent', true),
      (3, 'invoice pending', false);
  `);
  assert.deepEqual(await ids(db, INVOICE_SENT_VIEW), ["internal match"]);
  await db.close();
});

test("other views still match the stored view label; no view means no filter", () => {
  assert.deepEqual(ticketViewClause("Need Invoice"), { sql: "t.view_label = ?", param: "Need Invoice" });
  assert.equal(ticketViewClause(""), null);
  assert.deepEqual([...ALL_STATUS_VIEWS], [ORDERS_VIEW, INVOICE_SENT_VIEW]);
});
