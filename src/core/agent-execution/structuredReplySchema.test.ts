import assert from "node:assert/strict";
import test from "node:test";

import { checkAgainstJsonSchema } from "./structuredReplySchema";

const ACTION = {
  type: "object",
  additionalProperties: false,
  required: ["op", "steps"],
  properties: {
    op: { type: "string", enum: ["search", "read", "report"] },
    limit: { type: "integer" },
    final: { type: "boolean" },
    steps: { type: "array", items: { type: "object", required: ["path"], properties: { path: { type: "string" } } } },
  },
};

test("a conforming value passes", () => {
  assert.equal(checkAgainstJsonSchema({ op: "read", limit: 3, final: false, steps: [{ path: "a.ts" }] }, ACTION), undefined);
});

test("a missing required property is named", () => {
  assert.equal(checkAgainstJsonSchema({ steps: [] }, ACTION), 'missing required property "op"');
  assert.equal(checkAgainstJsonSchema({ op: "read", steps: [{}] }, ACTION), 'missing required property "steps[0].path"');
});

test("a value outside the enum lists the allowed values", () => {
  assert.equal(checkAgainstJsonSchema({ op: "grep", steps: [] }, ACTION), '"op" must be one of "search", "read", "report" (got "grep")');
});

test("wrong types are named, and integer is stricter than number", () => {
  assert.equal(checkAgainstJsonSchema({ op: "read", steps: "a.ts" }, ACTION), '"steps" must be an array (got string)');
  assert.equal(checkAgainstJsonSchema({ op: "read", steps: [], limit: 2.5 }, ACTION), '"limit" must be an integer (got number)');
  assert.equal(checkAgainstJsonSchema({ op: "read", steps: [], final: "yes" }, ACTION), '"final" must be a boolean (got string)');
  assert.equal(checkAgainstJsonSchema([], ACTION), "the reply must be an object (got array)");
  assert.equal(checkAgainstJsonSchema(3, { type: "number" }), undefined);
  assert.equal(checkAgainstJsonSchema(null, { type: ["string", "null"] }), undefined);
});

test("additionalProperties false rejects unknown keys; a schema there checks them", () => {
  assert.equal(checkAgainstJsonSchema({ op: "read", steps: [], why: "x" }, ACTION), 'unexpected property "why"');
  assert.equal(checkAgainstJsonSchema({ a: 1, b: "2" }, { type: "object", additionalProperties: { type: "integer" } }), '"b" must be an integer (got string)');
});

test("anyOf and oneOf accept a value matching an allowed shape", () => {
  const schema = { anyOf: [{ type: "string" }, { type: "object", required: ["op"] }] };
  assert.equal(checkAgainstJsonSchema("x", schema), undefined);
  assert.equal(checkAgainstJsonSchema({ op: 1 }, schema), undefined);
  assert.match(checkAgainstJsonSchema({}, schema) ?? "", /matches none of the allowed shapes/);
});

test("keywords outside the covered subset are ignored rather than rejected", () => {
  assert.equal(checkAgainstJsonSchema("abc", { type: "string", minLength: 10, format: "uri" }), undefined);
  assert.equal(checkAgainstJsonSchema({ anything: true }, {}), undefined);
});
