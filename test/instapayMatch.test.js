import test from "node:test";
import assert from "node:assert/strict";
import { parseCredit, soundKey, nameScore, handleScore, pickOrder } from "../lib/instapayMatch.js";

const SMS = "تم إضافة تحويل لحظي لحسابكم رقم 0000 بمبلغ 955.00 جم من منى احمد سامى عبدالعظيم الشريف رقم مرجعي 100200300400 يوم 01-12 الساعة 10:15 للمزيد اتصل بـ 00000";
const NOTIF = "You have received  955.00 EGP from monaahmed7@instapay";

test("reads the Ahly SMS", () => {
  assert.deepEqual(parseCredit(SMS), {
    source: "ahly_sms", amount: 955, name: "منى احمد سامى عبدالعظيم الشريف", handle: null,
    reference: "100200300400", day: "01-12", time: "10:15",
  });
});

test("reads Arabic-Indic digits and thousands separators", () => {
  const c = parseCredit("تم إضافة تحويل لحظي لحسابكم رقم ٠١٨٠ بمبلغ ١,٢٥٠.٠٠ جم من محمد علي رقم مرجعي ١٢٣ يوم 1-1 الساعة 9:05");
  assert.equal(c.amount, 1250);
  assert.equal(c.reference, "123");
});

test("reads the InstaPay notification", () => {
  const c = parseCredit(NOTIF);
  assert.equal(c.amount, 955);
  assert.equal(c.handle, "monaahmed7@instapay");
});

test("ignores other texts", () => {
  assert.equal(parseCredit("Mayyal Mayyal has 25% off (up to 100 EGP)"), null);
  assert.equal(parseCredit(""), null);
});

test("sound keys match across Arabic and English", () => {
  const pairs = [["منى", "Mona"], ["احمد", "Ahmed"], ["محمد", "Mohamed"], ["يوسف", "Youssef"], ["مصطفى", "Mostafa"],
    ["شريف", "Sherif"], ["خالد", "Khaled"], ["جمال", "Gamal"], ["مريم", "Mariam"], ["نور", "Nour"], ["عبدالعظيم", "Abdelazim"]];
  for (const [ar, en] of pairs) assert.equal(soundKey(ar), soundKey(en), `${ar} vs ${en}`);
});

test("name score", () => {
  const payer = "منى احمد سامى عبدالعظيم الشريف";
  assert.equal(nameScore(payer, "Mona Ahmed"), 1);
  assert.equal(nameScore(payer, "Mona"), 1);
  assert.equal(nameScore(payer, "Mona Mohamed"), 0.5);
  assert.equal(nameScore(payer, "Sara Ahmed"), 0);
  assert.equal(handleScore("monaahmed7@instapay", "Mona Ahmed"), 1);
  assert.equal(handleScore("monaahmed7@instapay", "Sara Ahmed"), 0);
});

const credit = parseCredit(SMS);

test("one order with the amount and a matching name confirms", () => {
  const r = pickOrder(credit, [{ id: 1, name: "Mona Ahmed", total: "955.00" }, { id: 2, name: "Sara Ali", total: "600.00" }]);
  assert.equal(r.decision, "confirm");
  assert.equal(r.order.id, 1);
});

test("one order with the amount but no name or screenshot asks", () => {
  assert.equal(pickOrder(credit, [{ id: 1, name: "Sara Ali", total: "955.00" }]).decision, "ask");
});

test("screenshot wins a tie on amount", () => {
  const r = pickOrder(credit, [{ id: 1, name: "Sara Ali", total: "955", sentScreenshot: true }, { id: 2, name: "Mona Adel", total: "955" }]);
  assert.equal(r.order.id, 1);
});

test("name wins a tie on amount", () => {
  const r = pickOrder(credit, [{ id: 1, name: "Sara Ali", total: "955" }, { id: 2, name: "Mona Ahmed", total: "955" }]);
  assert.equal(r.order.id, 2);
});

test("two equal candidates ask", () => {
  const r = pickOrder(credit, [{ id: 1, name: "Sara", total: "955", sentScreenshot: true }, { id: 2, name: "Dina", total: "955", sentScreenshot: true }]);
  assert.equal(r.decision, "ask");
  assert.equal(r.reason, "tie");
});

test("no order with the amount asks", () => {
  assert.equal(pickOrder(credit, [{ id: 1, name: "Mona Ahmed", total: "900" }]).reason, "no_order_with_amount");
});
