import assert from "node:assert/strict";
import { test } from "node:test";
import { newDraft } from "../../../extras/gui/web/lib/draft.js";

const a = { data: "a", url: "a" }, b = { data: "b", url: "b" };

test("寄出 A 后马上写 B，A 的回执不清掉 B，也不能重复寄", async () => {
  const d = newDraft();
  d.setText("A");
  d.setImages([a]);
  const ack = Promise.withResolvers<void>();
  const sent: string[] = [];
  const first = d.send((text, pics) => {
    sent.push(text, ...pics);
    return ack.promise;
  });
  assert.deepEqual([d.text, d.images, d.reserved, d.busy], ["", [], 1, true]);
  d.setText("B");
  d.setImages([b]);
  await d.send(async () => { sent.push("重复寄"); });
  ack.resolve();
  await first;
  assert.deepEqual(sent, ["A", "a"]);
  assert.deepEqual([d.text, d.images, d.reserved, d.busy], ["B", [b], 0, false]);
});

test("切走再回来，寄出失败的原信放回新草稿前面", async () => {
  const d = newDraft();
  d.setText("A");
  d.setImages([a]);
  const ack = Promise.withResolvers<void>();
  const first = d.send(() => ack.promise);
  d.setText("B");
  d.setImages([b]);
  let refreshed = false;
  d.refresh = () => { refreshed = true; };
  ack.reject(new Error("寄出失败"));
  await first;
  assert.ok(refreshed);
  assert.deepEqual([d.text, d.images, d.reserved, d.busy], ["A\nB", [a, b], 0, false]);
  await d.send(async () => { throw new Error("仍然失败"); });
  assert.equal(d.text, "A\nB");
});
