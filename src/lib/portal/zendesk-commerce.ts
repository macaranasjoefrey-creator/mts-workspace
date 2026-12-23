import type { Sql } from "@/lib/db";

type Row = Record<string, unknown>;
type Call = (path: string, init?: RequestInit) => Promise<Record<string, unknown>>;

function s(row: Row | undefined, key: string) {
  const value = row?.[key];
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function n(row: Row | undefined, key: string) {
  const value = Number(row?.[key]);
  return Number.isFinite(value) ? value : 0;
}

function obj(value: unknown): Row {
  return value && typeof value === "object" ? (value as Row) : {};
}

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : value == null ? "" : String(value);
}

/**
 * Deletes an order's Zendesk copies (the `mts_order` record and its `mts_payment`
 * record). The portal re-imports `mts_order` records, so a portal order deleted
 * without its Zendesk record comes back. A record that is already gone counts as
 * deleted; any other failure on the order record throws so the caller can keep
 * the portal order. The payment record is best effort.
 */
export async function deleteOrderRecords(call: Call, ids: { orderRecordId: string; paymentRecordId: string }) {
  const gone = (error: unknown) => /\b404\b|not ?found/i.test(error instanceof Error ? error.message : "");
  if (ids.orderRecordId) {
    try {
      await call(`/custom_objects/mts_order/records/${encodeURIComponent(ids.orderRecordId)}`, { method: "DELETE" });
    } catch (error) {
      if (!gone(error)) throw error;
    }
  }
  if (ids.paymentRecordId) {
    await call(`/custom_objects/mts_payment/records/${encodeURIComponent(ids.paymentRecordId)}`, { method: "DELETE" }).catch(() => undefined);
  }
}

let ready: Promise<void> | null = null;

async function ignoreConflict(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (!/422|409|already|taken|duplicate/i.test(message)) throw error;
  }
}

export function ensureCommerce(call: Call) {
  ready ??= (async () => {
    const userFields = [
      ["mts_address", "Billing address"],
      ["mts_city", "Billing city"],
      ["mts_region", "Billing state"],
      ["mts_postal", "Billing postal code"],
      ["mts_country", "Billing country"],
    ];
    for (const [key, title] of userFields) {
      await ignoreConflict(() =>
        call("/user_fields.json", {
          method: "POST",
          body: JSON.stringify({ user_field: { type: "text", key, title, active: true } }),
        }),
      );
    }
    await ignoreConflict(() =>
      call("/custom_objects", {
        method: "POST",
        body: JSON.stringify({ custom_object: { key: "mts_product", title: "Product", title_pluralized: "Products" } }),
      }),
    );
    await ignoreConflict(() =>
      call("/custom_objects", {
        method: "POST",
        body: JSON.stringify({ custom_object: { key: "mts_order", title: "Order", title_pluralized: "Orders" } }),
      }),
    );
    await ignoreConflict(() =>
      call("/custom_objects", {
        method: "POST",
        body: JSON.stringify({ custom_object: { key: "mts_payment", title: "Payment", title_pluralized: "Payments" } }),
      }),
    );
    const fields: [string, string, string, string][] = [
      ["mts_product", "sku", "SKU", "text"],
      ["mts_product", "category", "Category", "text"],
      ["mts_product", "description", "Description", "textarea"],
      ["mts_product", "specs", "Specs", "textarea"],
      ["mts_product", "price_cents", "Price cents", "integer"],
      ["mts_product", "available", "Available", "text"],
      ["mts_product", "stock", "Stock", "integer"],
      ["mts_product", "image_url", "Image", "textarea"],
      ["mts_order", "status", "Status", "text"],
      ["mts_order", "email", "Email", "text"],
      ["mts_order", "total_cents", "Total cents", "integer"],
      ["mts_order", "payment_status", "Payment status", "text"],
      ["mts_order", "payment_method", "Payment method", "text"],
      ["mts_order", "shipment_status", "Shipment status", "text"],
      ["mts_order", "ship_address", "Ship address", "textarea"],
      ["mts_order", "items", "Items", "textarea"],
      ["mts_payment", "order_number", "Order number", "text"],
      ["mts_payment", "status", "Status", "text"],
      ["mts_payment", "method", "Method", "text"],
      ["mts_payment", "amount_cents", "Amount cents", "integer"],
      ["mts_payment", "reference", "Reference", "text"],
    ];
    for (const [objectKey, key, title, type] of fields) {
      await ignoreConflict(() =>
        call(`/custom_objects/${objectKey}/fields`, {
          method: "POST",
          body: JSON.stringify({ custom_object_field: { key, title, type } }),
        }),
      );
    }
  })().catch((error) => {
    ready = null;
    throw error;
  });
  return ready;
}

async function listRecords(call: Call, key: string) {
  const rows: Row[] = [];
  const read = async (start: string) => {
    let path = start;
    const seen = new Set<string>();
    for (let page = 0; page < 100 && path; page += 1) {
      if (seen.has(path)) break;
      seen.add(path);
      const payload = await call(path);
      if (Array.isArray(payload.custom_object_records)) rows.push(...payload.custom_object_records.map(obj));
      const meta = obj(payload.meta);
      const links = obj(payload.links);
      if (typeof meta.has_more === "boolean") {
        path = meta.has_more && typeof links.next === "string" ? links.next : "";
        continue;
      }
      path = typeof payload.next_page === "string" ? payload.next_page : "";
    }
  };
  try {
    await read(`/custom_objects/${key}/records?page[size]=100`);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (!/page/i.test(message)) throw error;
    rows.length = 0;
    await read(`/custom_objects/${key}/records?page=1&per_page=100`);
  }
  return rows;
}

async function saveRecord(call: Call, key: string, externalId: string, name: string, fields: Row, currentId: string) {
  const body = { custom_object_record: { name, external_id: externalId, custom_object_fields: fields } };
  if (currentId) {
    const saved = await call(`/custom_objects/${key}/records/${encodeURIComponent(currentId)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
    return text(obj(saved.custom_object_record).id) || currentId;
  }
  const saved = await call(`/custom_objects/${key}/records`, { method: "POST", body: JSON.stringify(body) });
  return text(obj(saved.custom_object_record).id);
}

async function deskOrg(sql: Sql) {
  const found = await sql<Row>`select id from organizations where name = 'Manage Tech Service' order by id limit 1`;
  if (found[0]) return n(found[0], "id");
  const created = await sql<Row>`
    insert into organizations (name, notes, portal_access, ordering_enabled)
    values ('Manage Tech Service', 'Company desk.', true, true)
    returning id
  `;
  return n(created[0], "id");
}

function orderNumber(id: number) {
  return `MT-${1000 + id}`;
}

function orderIdFromNumber(value: string) {
  const match = /^MT-(\d+)$/.exec(value.trim());
  if (!match) return 0;
  return Math.max(0, Number(match[1]) - 1000);
}

async function orderTotal(sql: Sql, orderId: number) {
  const rows = await sql<Row>`
    select coalesce(sum(quantity * unit_price_cents), 0)::int as items, coalesce(max(shipping_cents), 0)::int as shipping
    from orders o
    left join order_items i on i.order_id = o.id
    where o.id = ${orderId}
  `;
  return n(rows[0], "items") + n(rows[0], "shipping");
}

async function orderItemsText(sql: Sql, orderId: number) {
  const rows = await sql<Row>`select product_name, sku, quantity from order_items where order_id = ${orderId} order by id`;
  return rows.map((row) => `${n(row, "quantity")} x ${s(row, "product_name") || s(row, "sku")}`).join(", ");
}

function publicImage(image: string) {
  if (/^https?:\/\//i.test(image)) return image.slice(0, 4000);
  if (image.startsWith("/")) return `https://portal.managetechservice.com${image}`.slice(0, 4000);
  return "";
}

export async function pushProduct(sql: Sql, productId: number, call: Call) {
  await ensureCommerce(call);
  const rows = await sql<Row>`select * from products where id = ${productId} limit 1`;
  const product = rows[0];
  if (!product) return;
  const recordId = await saveRecord(
    call,
    "mts_product",
    s(product, "sku"),
    s(product, "name"),
    {
      sku: s(product, "sku"),
      category: s(product, "category"),
      description: s(product, "description").slice(0, 4000),
      specs: s(product, "specs").slice(0, 4000),
      price_cents: n(product, "price_cents"),
      stock: n(product, "stock"),
      available: product.available === false ? "hidden" : "available",
      image_url: publicImage(s(product, "image_url")),
    },
    s(product, "zendesk_record_id"),
  );
  if (recordId) {
    await sql`update products set zendesk_record_id = '' where zendesk_record_id = ${recordId} and id <> ${productId}`;
    await sql`update products set zendesk_record_id = ${recordId} where id = ${productId}`;
  }
}

export async function pushOrder(sql: Sql, orderId: number, call: Call) {
  await ensureCommerce(call);
  const rows = await sql<Row>`select * from orders where id = ${orderId} limit 1`;
  const order = rows[0];
  if (!order) return;
  const number = orderNumber(orderId);
  const total = await orderTotal(sql, orderId);
  const items = await orderItemsText(sql, orderId);
  const address = [s(order, "ship_address"), s(order, "ship_city"), s(order, "ship_region"), s(order, "ship_postal"), s(order, "ship_country")]
    .filter(Boolean)
    .join(", ");
  const orderRecord = await saveRecord(
    call,
    "mts_order",
    number,
    number,
    {
      status: s(order, "status") || "pending",
      email: s(order, "ship_email"),
      total_cents: total,
      payment_status: s(order, "payment_status"),
      payment_method: s(order, "payment_method"),
      shipment_status: s(order, "shipment_status") || "unfulfilled",
      ship_address: address,
      items,
    },
    s(order, "zendesk_order_id"),
  );
  const reference = s(order, "alternative_invoice_id") || s(order, "card_last4");
  const paymentRecord = await saveRecord(
    call,
    "mts_payment",
    `pay-${number}`,
    `Payment ${number}`,
    {
      order_number: number,
      status: s(order, "payment_status") || "unpaid",
      method: s(order, "payment_method"),
      amount_cents: total,
      reference,
    },
    s(order, "zendesk_payment_id"),
  );
  await sql`
    update orders set zendesk_order_id = ${orderRecord}, zendesk_payment_id = ${paymentRecord}
    where id = ${orderId}
  `;
}

async function pullProducts(sql: Sql, call: Call) {
  const records = await listRecords(call, "mts_product");
  let count = 0;
  for (const record of records) {
    const fields = obj(record.custom_object_fields);
    const sku = text(fields.sku) || text(record.external_id);
    const name = text(record.name);
    if (!sku || !name || sku === "mts-probe") continue;
    const recordId = text(record.id);
    const byRecord = recordId
      ? await sql<Row>`select id, price_cents, sku from products where zendesk_record_id = ${recordId} order by id limit 1`
      : [];
    const bySku = await sql<Row>`select id, price_cents, sku, zendesk_record_id from products where lower(sku) = lower(${sku}) order by id limit 1`;
    const owner = bySku[0];
    const linked = byRecord[0] && s(byRecord[0], "sku").toLowerCase() === sku.toLowerCase() ? byRecord[0] : undefined;
    const existing = owner || linked;
    const available = text(fields.available) !== "hidden";
    const rawPrice = fields.price_cents;
    const parsedPrice = Number(rawPrice);
    const hasPrice = rawPrice != null && rawPrice !== "" && Number.isFinite(parsedPrice);
    const priceCents = hasPrice ? parsedPrice : n(existing, "price_cents");
    const rawStock = fields.stock;
    const parsedStock = Number(rawStock);
    const stock = rawStock != null && rawStock !== "" && Number.isFinite(parsedStock) ? parsedStock : n(existing, "stock");
    const imageUrl = /^https?:\/\//i.test(text(fields.image_url)) ? text(fields.image_url) : "";
    const specs = text(fields.specs);
    if (existing) {
      await sql`
        update products set
          name = ${name},
          category = ${text(fields.category)},
          description = ${text(fields.description)},
          specs = case when ${specs} <> '' then ${specs} else specs end,
          price_cents = ${priceCents},
          stock = ${stock},
          available = ${available},
          image_url = case when ${imageUrl} <> '' then ${imageUrl} else image_url end,
          zendesk_record_id = ${recordId}
        where id = ${n(existing, "id")}
      `;
    } else {
      await sql`
        insert into products (sku, name, category, description, specs, price_cents, stock, available, image_url, zendesk_record_id)
        values (${sku}, ${name}, ${text(fields.category)}, ${text(fields.description)}, ${specs}, ${priceCents}, ${stock}, ${available}, ${imageUrl}, ${recordId})
      `;
    }
    count += 1;
  }
  return count;
}

export async function fetchDeskProducts(call: Call) {
  const [custom, standard] = await Promise.all([
    listRecords(call, "mts_product").catch(() => [] as Row[]),
    listRecords(call, "product").catch(() => [] as Row[]),
  ]);
  const products = new Map<string, { sku: string; name: string; category: string; description: string; specs: string; priceCents: number; imageUrl: string; stock: number }>();
  for (const record of standard) {
    const item = standardProduct(record);
    if (item) products.set(item.sku.toLowerCase(), item);
  }
  for (const record of custom) {
    const item = customProduct(record);
    if (item) products.set(item.sku.toLowerCase(), item);
  }
  return [...products.values()];
}

function customProduct(record: Row) {
  const fields = obj(record.custom_object_fields);
  const sku = text(fields.sku) || text(record.external_id);
  const name = text(record.name);
  if (!sku || !name || sku === "mts-probe" || text(fields.available) === "hidden") return null;
  const price = Number(fields.price_cents);
  const stock = Number(fields.stock);
  const image = text(fields.image_url);
  return {
    sku,
    name,
    category: text(fields.category),
    description: text(fields.description),
    specs: text(fields.specs),
    priceCents: Number.isFinite(price) ? price : 0,
    imageUrl: /^https?:\/\//i.test(image) ? image : "",
    stock: Number.isFinite(stock) ? stock : 0,
  };
}

function standardProduct(record: Row) {
  const fields = obj(record.custom_object_fields);
  const sku = text(fields.sku) || text(record.external_id) || text(fields.url_handle);
  const name = text(record.name);
  const status = text(fields.status).toLowerCase();
  if (!sku || !name || /draft|archived|hidden|inactive/.test(status)) return null;
  const raw = Number(fields.price);
  const priceCents = Number.isFinite(raw) ? Math.round(raw * (Number.isInteger(raw) && raw >= 1000 ? 1 : 100)) : 0;
  const stock = Number(fields.inventory_quantity);
  return {
    sku,
    name,
    category: text(fields.product_type) || text(fields.collections),
    description: text(fields.description),
    specs: text(fields.tags),
    priceCents,
    imageUrl: "",
    stock: Number.isFinite(stock) ? stock : 0,
  };
}

export async function importDeskCatalog(sql: Sql, call: Call) {
  return pullProducts(sql, call);
}

function fieldValue(fields: Row, names: string[]) {
  for (const name of names) {
    const direct = text(fields[name]);
    if (direct) return direct;
  }
  const wanted = names.map((name) => name.toLowerCase());
  for (const [key, value] of Object.entries(fields)) {
    const normalized = key.toLowerCase();
    if (wanted.some((name) => normalized === name || normalized.includes(name))) {
      const found = text(value);
      if (found) return found;
    }
  }
  return "";
}

async function rememberOrderLines(sql: Sql, orderId: number, fields: Row, label: string) {
  const existing = await sql<Row>`select id from order_items where order_id = ${orderId} limit 1`;
  if (existing[0]) return;
  const raw = fieldValue(fields, ["items", "item", "products"]);
  const total = Number(fieldValue(fields, ["total_cents", "total"])) || 0;
  const parsed = raw
    .split(",")
    .map((part) => part.trim())
    .map((part) => {
      const match = /^(\d+)\s*x\s+(.+)$/i.exec(part);
      return match ? { quantity: Number(match[1]), name: match[2].trim() } : null;
    })
    .filter((line): line is { quantity: number; name: string } => line !== null && line.name.length > 0 && line.quantity > 0);
  if (parsed.length) {
    const units = parsed.reduce((sum, line) => sum + line.quantity, 0);
    const each = total > 0 && units > 0 ? Math.round(total / units) : 0;
    for (const line of parsed) {
      await sql`
        insert into order_items (order_id, product_id, product_name, sku, quantity, unit_price_cents)
        values (${orderId}, null, ${line.name}, ${""}, ${line.quantity}, ${each})
      `;
    }
    return;
  }
  if (!raw && total <= 0) return;
  await sql`
    insert into order_items (order_id, product_id, product_name, sku, quantity, unit_price_cents)
    values (${orderId}, null, ${raw || label || "Order"}, ${""}, 1, ${Math.max(0, total)})
  `;
}

async function pullOrders(sql: Sql, call: Call) {
  const records = await listRecords(call, "mts_order");
  let count = 0;
  const organizationId = records.length ? await deskOrg(sql) : 0;
  for (const record of records) {
    const fields = obj(record.custom_object_fields);
    const recordId = text(record.id);
    const email = fieldValue(fields, ["email", "ship_email", "requester_email"]).toLowerCase();
    const label = text(record.external_id) || text(record.name) || recordId;
    if (label.startsWith("qa-") || email.endsWith("@example.com")) continue;
    const hintedId = orderIdFromNumber(label);
    const byRecord = recordId
      ? await sql<Row>`select id from orders where zendesk_order_id = ${recordId} order by id limit 1`
      : [];
    const byNumber = !byRecord[0] && hintedId
      ? await sql<Row>`select id, zendesk_order_id, ship_email from orders where id = ${hintedId} limit 1`
      : [];
    const hinted = byNumber[0];
    const hintedEmail = hinted ? s(hinted, "ship_email").trim().toLowerCase() : "";
    const numberOwner = hinted && (!s(hinted, "zendesk_order_id") || s(hinted, "zendesk_order_id") === recordId) && (!hintedEmail || !email || hintedEmail === email)
      ? hinted
      : undefined;
    const customer = email
      ? await sql<Row>`select id from shop_customers where lower(email) = ${email} order by id limit 1`
      : [];
    const customerId = customer[0] ? n(customer[0], "id") : null;
    const status = fieldValue(fields, ["status"]) || "pending";
    const paymentStatus = fieldValue(fields, ["payment_status"]);
    const paymentMethod = fieldValue(fields, ["payment_method"]);
    const shipmentStatus = fieldValue(fields, ["shipment_status"]) || "unfulfilled";
    const address = fieldValue(fields, ["ship_address", "address"]);
    let orderId = byRecord[0] ? n(byRecord[0], "id") : numberOwner ? n(numberOwner, "id") : 0;
    if (orderId) {
      await sql`
        update orders set
          status = ${status},
          payment_status = ${paymentStatus},
          payment_method = ${paymentMethod},
          shipment_status = ${shipmentStatus},
          ship_email = case when ${email} <> '' then ${email} else ship_email end,
          ship_address = case when ${address} <> '' then ${address} else ship_address end,
          shop_customer_id = coalesce(shop_customer_id, ${customerId}),
          processing_note = case when processing_note = '' and ${label} ~ '^MT-[0-9]+$' then ${label} else processing_note end,
          zendesk_order_id = ${recordId}
        where id = ${orderId}
      `;
    } else {
      const inserted = await sql<Row>`
        insert into orders (
          organization_id, shop_customer_id, status, ship_email, ship_address, payment_status, payment_method,
          shipment_status, notes, approval_note, processing_note, zendesk_order_id
        ) values (
          ${organizationId}, ${customerId}, ${status}, ${email}, ${address}, ${paymentStatus}, ${paymentMethod},
          ${shipmentStatus}, ${fieldValue(fields, ["items"])}, ${"Imported from Zendesk orders."}, ${/^MT-\d+$/.test(label) ? label : ""}, ${recordId}
        )
        returning id
      `;
      orderId = n(inserted[0], "id");
    }
    if (orderId) await rememberOrderLines(sql, orderId, fields, label);
    count += 1;
  }
  return count;
}

async function pullPayments(sql: Sql, call: Call) {
  const records = await listRecords(call, "mts_payment");
  let count = 0;
  for (const record of records) {
    const fields = obj(record.custom_object_fields);
    const id = orderIdFromNumber(text(fields.order_number));
    if (!id) continue;
    const existing = await sql<Row>`select id from orders where id = ${id} limit 1`;
    if (!existing[0]) continue;
    await sql`
      update orders set
        payment_status = ${text(fields.status)},
        payment_method = ${text(fields.method)},
        alternative_invoice_id = case when ${text(fields.reference)} <> '' then ${text(fields.reference)} else alternative_invoice_id end,
        zendesk_payment_id = ${text(record.id)}
      where id = ${id}
    `;
    count += 1;
  }
  return count;
}

let catalogFreshUntil = 0;
let catalogSource: "zendesk" | "local" = "local";
let catalogInflight: Promise<"zendesk" | "local"> | null = null;

function recordSku(record: Row) {
  return text(obj(record.custom_object_fields).sku) || text(record.external_id);
}

export function catalogIdsToHide(
  local: { id: number; sku: string; zendeskRecordId: string }[],
  remoteSkus: Set<string>,
  failedSkus: Set<string>,
) {
  if (!remoteSkus.size) return [];
  return local
    .filter((row) => row.zendeskRecordId && !remoteSkus.has(row.sku) && !failedSkus.has(row.sku))
    .map((row) => row.id);
}

let alignInflight: Promise<number> | null = null;

export async function alignCatalog(sql: Sql, call: Call) {
  if (alignInflight) return alignInflight;
  alignInflight = alignCatalogOnce(sql, call).finally(() => {
    alignInflight = null;
  });
  return alignInflight;
}

async function alignCatalogOnce(sql: Sql, call: Call) {
  await ensureCommerce(call);
  await sql`
    update products p set zendesk_record_id = ''
    where p.zendesk_record_id <> ''
      and p.id <> (select min(q.id) from products q where q.zendesk_record_id = p.zendesk_record_id)
  `;
  const remote = await listRecords(call, "mts_product");
  const remoteSkus = new Set(remote.map(recordSku).filter((sku) => sku && sku !== "mts-probe"));
  const local = await sql<Row>`select id, sku from products order by id`;
  for (const product of local) {
    const sku = s(product, "sku");
    if (!sku || remoteSkus.has(sku)) continue;
    try {
      await pushProduct(sql, n(product, "id"), call);
      remoteSkus.add(sku);
    } catch (error) {
      if (!catalogUnavailable(error)) throw error;
    }
  }
  const count = await pullProducts(sql, call);
  return count;
}

export async function refreshCustomerCatalog(sql: Sql, call: Call) {
  if (Date.now() < catalogFreshUntil) return catalogSource;
  if (catalogInflight) return catalogInflight;
  catalogInflight = (async () => {
    try {
      const count = await alignCatalog(sql, call);
      catalogSource = count > 0 ? "zendesk" : "local";
      catalogFreshUntil = Date.now() + (count > 0 ? 5 * 60_000 : 0);
      return catalogSource;
    } catch (error) {
      catalogFreshUntil = Date.now() + (catalogUnavailable(error) ? 5 * 60_000 : 30_000);
      catalogSource = "local";
      return "local" as const;
    } finally {
      catalogInflight = null;
    }
  })();
  return catalogInflight;
}

function catalogUnavailable(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  return /403|404|422|401|400|oauth|client credentials|invalid_client|does not exist|forbidden|custom object|recordnotfound|not found|invalid attribute/i.test(message);
}

export async function importDeskOrders(sql: Sql, call: Call) {
  return pullOrders(sql, call);
}

export async function syncCommerce(sql: Sql, call: Call) {
  const localProducts = await sql<Row>`select id from products order by id`;
  const localOrders = await sql<Row>`select id from orders order by id`;
  try {
    await ensureCommerce(call);
  } catch (error) {
    if (!catalogUnavailable(error)) throw error;
    return { products: localProducts.length, orders: localOrders.length, payments: 0 };
  }
  let orders = 0;
  let payments = 0;
  try {
    orders = await pullOrders(sql, call);
    payments = await pullPayments(sql, call);
  } catch (error) {
    if (!catalogUnavailable(error)) throw error;
  }
  let products = localProducts.length;
  try {
    products = await alignCatalog(sql, call);
  } catch (error) {
    if (!catalogUnavailable(error)) throw error;
  }
  for (const order of localOrders) {
    try {
      await pushOrder(sql, n(order, "id"), call);
    } catch (error) {
      if (!catalogUnavailable(error)) throw error;
      break;
    }
  }
  return { products, orders: localOrders.length || orders, payments };
}

async function zendeskUser(sql: Sql, customerId: number, call: Call) {
  const rows = await sql<Row>`select * from shop_customers where id = ${customerId} limit 1`;
  const customer = rows[0];
  if (!customer) return null;
  let userId = s(customer, "zendesk_user_id");
  if (!userId) {
    const found = await call(`/users/search.json?query=${encodeURIComponent(`type:user email:${s(customer, "email")}`)}`);
    const match = (Array.isArray(found.users) ? found.users : []).map(obj).find((user) => s(user, "email").toLowerCase() === s(customer, "email"));
    userId = match ? text(match.id) : "";
    if (userId) await sql`update shop_customers set zendesk_user_id = ${userId} where id = ${customerId}`;
  }
  if (!userId) return { customer, user: null };
  const payload = await call(`/users/${encodeURIComponent(userId)}.json`);
  return { customer, user: obj(payload.user) };
}

export async function syncBillingAddress(sql: Sql, customerId: number, call: Call) {
  await ensureCommerce(call);
  const loaded = await zendeskUser(sql, customerId, call);
  if (!loaded?.user) return;
  const fields = obj(loaded.user.user_fields);
  const remote = {
    address: text(fields.mts_address),
    city: text(fields.mts_city),
    region: text(fields.mts_region),
    postal: text(fields.mts_postal),
    country: text(fields.mts_country),
  };
  const local = {
    address: s(loaded.customer, "address"),
    city: s(loaded.customer, "city"),
    region: s(loaded.customer, "region"),
    postal: s(loaded.customer, "postal"),
    country: s(loaded.customer, "country"),
  };
  const pulled = {
    address: remote.address || local.address,
    city: remote.city || local.city,
    region: remote.region || local.region,
    postal: remote.postal || local.postal,
    country: remote.country || local.country || "United States",
  };
  await sql`
    update shop_customers set
      address = ${pulled.address},
      city = ${pulled.city},
      region = ${pulled.region},
      postal = ${pulled.postal},
      country = ${pulled.country}
    where id = ${customerId}
  `;
  const missing = (Object.keys(remote) as (keyof typeof remote)[]).some((key) => !remote[key] && pulled[key]);
  if (!missing) return;
  await call(`/users/${encodeURIComponent(text(loaded.user.id))}.json`, {
    method: "PUT",
    body: JSON.stringify({
      user: {
        user_fields: {
          mts_address: pulled.address,
          mts_city: pulled.city,
          mts_region: pulled.region,
          mts_postal: pulled.postal,
          mts_country: pulled.country,
        },
      },
    }),
  });
}

export async function pushBillingAddress(sql: Sql, customerId: number, call: Call) {
  await ensureCommerce(call);
  const loaded = await zendeskUser(sql, customerId, call);
  if (!loaded?.user) return;
  await call(`/users/${encodeURIComponent(text(loaded.user.id))}.json`, {
    method: "PUT",
    body: JSON.stringify({
      user: {
        user_fields: {
          mts_address: s(loaded.customer, "address"),
          mts_city: s(loaded.customer, "city"),
          mts_region: s(loaded.customer, "region"),
          mts_postal: s(loaded.customer, "postal"),
          mts_country: s(loaded.customer, "country") || "United States",
        },
      },
    }),
  });
}
