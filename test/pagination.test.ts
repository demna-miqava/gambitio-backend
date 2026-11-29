import { test } from "node:test";
import assert from "node:assert/strict";
import { paginationSchema } from "../src/schemas/pagination.js";

test("page and limit are whole numbers written in digits, nothing else", () => {
  assert.deepEqual(paginationSchema.parse({}), { page: 1, limit: 10 });
  assert.deepEqual(paginationSchema.parse({ page: "3", limit: "25" }), { page: 3, limit: 25 });
  assert.deepEqual(paginationSchema.parse({ page: "007" }), { page: 7, limit: 10 });
  for (const bad of ["1abc", "2.5", "1e2", " 3", "+4", "-1", "abc", "", "0", "1001"]) {
    assert.equal(paginationSchema.safeParse({ page: bad }).success, false, `page=${JSON.stringify(bad)}`);
  }
  for (const bad of ["10x", "5.0", "0", "101"]) {
    assert.equal(paginationSchema.safeParse({ limit: bad }).success, false, `limit=${JSON.stringify(bad)}`);
  }
});
