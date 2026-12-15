// schema.mjs — tiny zero-dependency JSON Schema (draft-07 subset) validator.
//
// Validation keywords implemented: type (string or array), enum, const, pattern, minLength,
// minItems, uniqueItems, items (single schema), required, properties, additionalProperties
// (boolean or schema), propertyNames, minProperties.
// Annotations ($schema, $id, $comment, title, description, default, examples) are ignored.
//
// Fail closed: any other keyword, a misspelt keyword or an unknown type name THROWS. A schema
// must never contain a rule that looks enforced but is silently skipped.
//
// validateSchema returns a list of "path: message" strings; empty means valid.

const ANNOTATIONS = new Set(["$schema", "$id", "$comment", "title", "description", "default", "examples"]);
const KEYWORDS = new Set([
  "type", "enum", "const", "pattern", "minLength", "minItems", "uniqueItems", "items",
  "required", "properties", "additionalProperties", "propertyNames", "minProperties",
]);
const TYPES = new Set(["null", "boolean", "object", "array", "number", "integer", "string"]);

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Order-insensitive canonical JSON representation for Draft-07 deep equality (enum/const/uniqueItems).
function canon(v) {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (isPlainObject(v)) {
    const keys = Object.keys(v).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

function typeOf(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (Number.isInteger(v)) return "integer";
  return typeof v;
}

function typeMatches(v, t) {
  const actual = typeOf(v);
  return actual === t || (t === "number" && actual === "integer");
}

// WeakMap cache avoids re-validating schema AST and recompiling RegExp objects on repeated calls.
const COMPILED_CACHE = new WeakMap();

function compileSchemaNode(schema, at = "#", problems = []) {
  if (!isPlainObject(schema)) {
    problems.push(`${at}: schema must be an object`);
    return null;
  }
  for (const key of Object.keys(schema)) {
    if (!KEYWORDS.has(key) && !ANNOTATIONS.has(key)) problems.push(`${at}: unsupported keyword "${key}"`);
  }
  let types = null;
  if (schema.type !== undefined) {
    types = [].concat(schema.type);
    for (const t of types) if (!TYPES.has(t)) problems.push(`${at}/type: unknown type ${JSON.stringify(t)}`);
  }
  let enumSet = null;
  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum)) problems.push(`${at}/enum: must be an array`);
    else enumSet = new Set(schema.enum.map(canon));
  }
  const hasConst = Object.hasOwn(schema, "const");
  const constCanon = hasConst ? canon(schema.const) : null;

  let required = null;
  if (schema.required !== undefined) {
    if (!(Array.isArray(schema.required) && schema.required.every((k) => typeof k === "string"))) {
      problems.push(`${at}/required: must be an array of strings`);
    } else {
      required = schema.required;
    }
  }

  let patternRe = null;
  if (schema.pattern !== undefined) {
    try { patternRe = new RegExp(schema.pattern); } catch { problems.push(`${at}/pattern: invalid regular expression`); }
  }

  let properties = null;
  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) problems.push(`${at}/properties: must be an object`);
    else {
      properties = Object.create(null);
      for (const [k, sub] of Object.entries(schema.properties)) {
        properties[k] = compileSchemaNode(sub, `${at}/properties/${k}`, problems);
      }
    }
  }

  const items = schema.items !== undefined ? compileSchemaNode(schema.items, `${at}/items`, problems) : null;
  const propertyNames = schema.propertyNames !== undefined ? compileSchemaNode(schema.propertyNames, `${at}/propertyNames`, problems) : null;

  let additionalProperties = true;
  if (schema.additionalProperties !== undefined) {
    if (typeof schema.additionalProperties === "boolean") additionalProperties = schema.additionalProperties;
    else additionalProperties = compileSchemaNode(schema.additionalProperties, `${at}/additionalProperties`, problems);
  }

  return {
    raw: schema,
    types,
    enumSet,
    hasConst,
    constCanon,
    minLength: schema.minLength,
    pattern: schema.pattern,
    patternRe,
    minItems: schema.minItems,
    uniqueItems: Boolean(schema.uniqueItems),
    items,
    required,
    minProperties: schema.minProperties,
    properties,
    additionalProperties,
    propertyNames,
  };
}

function getCompiledSchema(schema) {
  if (!isPlainObject(schema)) {
    throw new Error("schema cannot be enforced by scripts/lib/schema.mjs:\n  #: schema must be an object");
  }
  const hit = COMPILED_CACHE.get(schema);
  if (hit) return hit;
  const problems = [];
  const compiled = compileSchemaNode(schema, "#", problems);
  if (problems.length) {
    throw new Error(`schema cannot be enforced by scripts/lib/schema.mjs:\n  ${problems.join("\n  ")}`);
  }
  COMPILED_CACHE.set(schema, compiled);
  return compiled;
}

function checkCompiled(value, node, path, errors) {
  if (node.types !== null) {
    if (!node.types.some((t) => typeMatches(value, t))) {
      errors.push(`${path}: expected ${node.types.join("|")}, got ${typeOf(value)}`);
      return;
    }
  }
  if (node.enumSet !== null && !node.enumSet.has(canon(value))) {
    errors.push(`${path}: ${JSON.stringify(value)} not in ${JSON.stringify(node.raw.enum)}`);
  }
  if (node.hasConst && canon(value) !== node.constCanon) {
    errors.push(`${path}: must be ${JSON.stringify(node.raw.const)}`);
  }
  if (typeof value === "string") {
    if (node.minLength !== undefined && value.length < node.minLength) errors.push(`${path}: shorter than ${node.minLength}`);
    if (node.patternRe !== null && !node.patternRe.test(value)) errors.push(`${path}: does not match ${node.pattern}`);
  }
  if (Array.isArray(value)) {
    if (node.minItems !== undefined && value.length < node.minItems) errors.push(`${path}: fewer than ${node.minItems} items`);
    if (node.uniqueItems) {
      const seen = new Set();
      for (let i = 0; i < value.length; i++) {
        const key = canon(value[i]);
        if (seen.has(key)) errors.push(`${path}[${i}]: duplicate item ${key}`);
        seen.add(key);
      }
    }
    if (node.items !== null) {
      for (let i = 0; i < value.length; i++) checkCompiled(value[i], node.items, `${path}[${i}]`, errors);
    }
  }
  if (isPlainObject(value)) {
    if (node.required !== null) {
      for (let i = 0; i < node.required.length; i++) {
        const k = node.required[i];
        if (!Object.hasOwn(value, k)) errors.push(`${path}: missing required "${k}"`);
      }
    }
    const keys = Object.keys(value);
    if (node.minProperties !== undefined && keys.length < node.minProperties) {
      errors.push(`${path}: fewer than ${node.minProperties} properties`);
    }
    const props = node.properties;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (node.propertyNames !== null) checkCompiled(k, node.propertyNames, `${path}{${JSON.stringify(k)}}`, errors);
      if (props !== null && Object.hasOwn(props, k)) checkCompiled(value[k], props[k], `${path}.${k}`, errors);
      else if (node.additionalProperties === false) errors.push(`${path}: unexpected property "${k}"`);
      else if (node.additionalProperties !== true && node.additionalProperties !== null) {
        checkCompiled(value[k], node.additionalProperties, `${path}.${k}`, errors);
      }
    }
  }
}

export function validateSchema(value, schema, path = "$") {
  const compiled = getCompiledSchema(schema);
  const errors = [];
  checkCompiled(value, compiled, path, errors);
  return errors;
}
