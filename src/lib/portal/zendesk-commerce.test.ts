import assert from "node:assert/strict";
import test from "node:test";
import { deleteOrderRecords } from "./zendesk-commerce.ts";

type Init = { method?: string } | undefined;

function recorder(fail: Record<string, string> = {}) {
  const calls: { path: string; method: string }[] = [];
  const call = async (path: string, init?: Init) => {
    calls.push({ path, method: init?.method ?? "GET" });
    for (const [match, message] of Object.entries(fail)) if (path.includes(match)) throw new Error(message);
    return {};
  };
  return { calls, call };
}

test("deletes the order record and its payment record in Zendesk", async () => {
  const { calls, call } = recorder();
  await deleteOrderRecords(call, { orderRecordId: "01ORDER", paymentRecordId: "01PAY" });
  assert.deepEqual(calls, [
    { path: "/custom_objects/mts_order/records/01ORDER", method: "DELETE" },
    { path: "/custom_objects/mts_payment/records/01PAY", method: "DELETE" },
  ]);
});

test("does nothing for an order that was never copied to Zendesk", async () => {
  const { calls, call } = recorder();
  await deleteOrderRecords(call, { orderRecordId: "", paymentRecordId: "" });
  assert.equal(calls.length, 0);
});

test("a record that is already gone in Zendesk counts as deleted", async () => {
  const { call } = recorder({ "mts_order": "Zendesk returned 404. RecordNotFound" });
  await deleteOrderRecords(call, { orderRecordId: "01GONE", paymentRecordId: "" });
});

test("any other Zendesk failure on the order record stops the delete", async () => {
  const { call } = recorder({ "mts_order": "Zendesk returned 403. Zendesk refused this admin grant." });
  await assert.rejects(deleteOrderRecords(call, { orderRecordId: "01ORDER", paymentRecordId: "01PAY" }), /403/);
});

test("a failed payment record delete does not block the order delete", async () => {
  const { calls, call } = recorder({ "mts_payment": "Zendesk returned 500. boom" });
  await deleteOrderRecords(call, { orderRecordId: "01ORDER", paymentRecordId: "01PAY" });
  assert.equal(calls.length, 2);
});
