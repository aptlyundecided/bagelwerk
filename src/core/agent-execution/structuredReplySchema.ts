/**
 * A small JSON Schema check for structured replies.
 *
 * Providers do not all enforce the schema they are given: Ollama Cloud delivers structure as a
 * `reply` tool call whose arguments are never checked, so a reply can be valid JSON and still be
 * missing a required field. This checks the parsed value against the requested schema and names
 * the first problem it finds.
 *
 * It covers the subset our Node schemas use: `type` (object, array, string, integer, number,
 * boolean, null, or a list of them), `required`, `enum`, `const`, `properties`, `items`,
 * `additionalProperties` (`false` or a schema), plus `anyOf` / `oneOf` / `allOf`. Other keywords
 * (formats, lengths, ranges, `$ref`) are ignored rather than guessed at, so an unsupported schema
 * is checked less strictly, never rejected wrongly.
 */

type Schema = Record<string, unknown>;

function isSchema(value: unknown): value is Schema {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function matchesType(value: unknown, type: string): boolean {
  const actual = typeOf(value);
  if (type === "number") return actual === "number" || actual === "integer";
  return actual === type;
}

function article(type: string): string {
  return /^[aeiou]/.test(type) ? `an ${type}` : `a ${type}`;
}

function label(path: string): string {
  return path ? `"${path}"` : "the reply";
}

function join(path: string, key: string): string {
  return path ? `${path}.${key}` : key;
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function check(value: unknown, schema: unknown, path: string): string | undefined {
  if (schema === false) return `${label(path)} is not allowed`;
  if (!isSchema(schema)) return undefined;

  if (schema.type !== undefined) {
    const types = (Array.isArray(schema.type) ? schema.type : [schema.type]).filter((type): type is string => typeof type === "string");
    if (types.length > 0 && !types.some((type) => matchesType(value, type))) {
      return `${label(path)} must be ${types.map(article).join(" or ")} (got ${typeOf(value)})`;
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((option) => sameJson(option, value))) {
    return `${label(path)} must be one of ${schema.enum.map((option) => JSON.stringify(option)).join(", ")} (got ${JSON.stringify(value)})`;
  }
  if ("const" in schema && !sameJson(schema.const, value)) {
    return `${label(path)} must be ${JSON.stringify(schema.const)} (got ${JSON.stringify(value)})`;
  }

  if (Array.isArray(schema.allOf)) {
    for (const part of schema.allOf) {
      const issue = check(value, part, path);
      if (issue) return issue;
    }
  }
  for (const keyword of ["anyOf", "oneOf"] as const) {
    const options = schema[keyword];
    if (!Array.isArray(options) || options.length === 0) continue;
    const issues = options.map((option) => check(value, option, path));
    const passing = issues.filter((issue) => issue === undefined).length;
    if (passing === 0) return issues.length === 1 ? issues[0] : `${label(path)} matches none of the allowed shapes (first: ${issues[0]})`;
    if (keyword === "oneOf" && passing > 1) return `${label(path)} matches more than one of the allowed shapes`;
  }

  if (typeOf(value) === "object") {
    const object = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === "string" && !Object.prototype.hasOwnProperty.call(object, key)) return `missing required property "${join(path, key)}"`;
      }
    }
    const properties = isSchema(schema.properties) ? schema.properties : {};
    for (const [key, nested] of Object.entries(object)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) {
        const issue = check(nested, properties[key], join(path, key));
        if (issue) return issue;
      } else if (schema.additionalProperties === false) {
        return `unexpected property "${join(path, key)}"`;
      } else if (isSchema(schema.additionalProperties)) {
        const issue = check(nested, schema.additionalProperties, join(path, key));
        if (issue) return issue;
      }
    }
  }

  if (Array.isArray(value) && schema.items !== undefined && !Array.isArray(schema.items)) {
    for (const [index, item] of value.entries()) {
      const issue = check(item, schema.items, `${path}[${index}]`);
      if (issue) return issue;
    }
  }

  return undefined;
}

/** Returns the first way `value` breaks `schema`, or `undefined` when it conforms (see module comment for the keywords covered). */
export function checkAgainstJsonSchema(value: unknown, schema: unknown): string | undefined {
  return check(value, schema, "");
}
