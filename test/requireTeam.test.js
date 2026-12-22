import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { makeRequireTeam } from "../lib/requireTeam.js";

const verify = async (token) => {
  if (token !== "good") throw new Error("bad token");
  return { email: "Team@example.com" };
};

async function call(headers = {}) {
  let reached = false;
  const app = express();
  app.post("/send", makeRequireTeam(verify), (_req, res) => {
    reached = true;
    res.json({ success: true });
  });
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/send`, { method: "POST", headers });
    return { status: res.status, reached };
  } finally {
    server.close();
  }
}

test("no token is refused", async () => {
  assert.deepEqual(await call(), { status: 401, reached: false });
});

test("a header that is not a bearer token is refused", async () => {
  assert.deepEqual(await call({ authorization: "good" }), { status: 401, reached: false });
});

test("a bad token is refused", async () => {
  assert.deepEqual(await call({ authorization: "Bearer nope" }), { status: 401, reached: false });
});

test("a signed-in person gets through", async () => {
  assert.deepEqual(await call({ authorization: "Bearer good" }), { status: 200, reached: true });
});

test("ALLOWED_EMAILS limits who gets through", async (t) => {
  t.after(() => delete process.env.ALLOWED_EMAILS);
  process.env.ALLOWED_EMAILS = "other@example.com";
  assert.deepEqual(await call({ authorization: "Bearer good" }), { status: 403, reached: false });
  process.env.ALLOWED_EMAILS = "other@example.com, team@example.com";
  assert.deepEqual(await call({ authorization: "Bearer good" }), { status: 200, reached: true });
});
