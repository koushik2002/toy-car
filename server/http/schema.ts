// A small JSON Schema validator for request validation. Workers forbid generating code at
// runtime (Ajv compiles schemas with `new Function`), so this one interprets schemas directly.
// It supports the keywords the API uses and follows Fastify's defaults: types are coerced
// (`coerceTypes: 'array'`), defaults are filled in, and the first error is reported.

export type Schema = {
  type?: string | readonly string[];
  properties?: { readonly [key: string]: Schema };
  required?: readonly string[];
  additionalProperties?: boolean | Schema;
  items?: Schema;
  enum?: readonly unknown[];
  const?: unknown;
  pattern?: string;
  format?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  minProperties?: number;
  maxProperties?: number;
  anyOf?: readonly Schema[];
  oneOf?: readonly Schema[];
  allOf?: readonly Schema[];
  nullable?: boolean;
  default?: unknown;
  [key: string]: unknown;
};

export class SchemaError extends Error {
  statusCode = 400;
  code = 'FST_ERR_VALIDATION';
  validation: { instancePath: string; message: string }[];
  constructor(context: string, instancePath: string, message: string) {
    super(`${context}${instancePath} ${message}`);
    this.validation = [{ instancePath, message }];
  }
}

const patternCache = new Map<string, RegExp>();
function regex(pattern: string) {
  let compiled = patternCache.get(pattern);
  if (!compiled) {
    compiled = new RegExp(pattern, 'u');
    patternCache.set(pattern, compiled);
  }
  return compiled;
}

const uuid = /^(?:urn:uuid:)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const dateShape = /^(\d\d\d\d)-(\d\d)-(\d\d)$/;
const timeShape = /^(\d\d):(\d\d):(\d\d(?:\.\d+)?)(z|[+-]\d\d(?::?\d\d)?)$/i;
const email =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;

function validDate(value: string) {
  const match = dateShape.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1];
}

function validDateTime(value: string) {
  const parts = value.split(/t|\s/i);
  if (parts.length !== 2 || !validDate(parts[0])) return false;
  const time = timeShape.exec(parts[1]);
  if (!time) return false;
  return Number(time[1]) <= 23 && Number(time[2]) <= 59 && Number(time[3]) <= 60;
}

const formats: Record<string, (value: string) => boolean> = {
  uuid: (value) => uuid.test(value),
  date: validDate,
  'date-time': validDateTime,
  email: (value) => email.test(value),
  uri: (value) => {
    try {
      return Boolean(new URL(value).protocol);
    } catch {
      return false;
    }
  },
};

function typeOf(value: unknown) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function matchesType(value: unknown, type: string) {
  const actual = typeOf(value);
  if (type === 'number') return actual === 'number' || actual === 'integer';
  return actual === type;
}

// Ajv's `coerceTypes: 'array'` rules, for the scalar types the API uses.
function coerce(value: unknown, type: string): { ok: boolean; value: unknown } {
  if (matchesType(value, type)) return { ok: true, value };
  if (type === 'array') return { ok: true, value: [value] };
  if (Array.isArray(value) && value.length === 1) return coerce(value[0], type);
  const actual = typeOf(value);
  switch (type) {
    case 'string':
      if (actual === 'number' || actual === 'integer' || actual === 'boolean')
        return { ok: true, value: String(value) };
      if (value === null) return { ok: true, value: '' };
      break;
    case 'number':
    case 'integer':
      if (actual === 'boolean') return { ok: true, value: value ? 1 : 0 };
      if (value === null) return { ok: true, value: 0 };
      if (actual === 'string' && (value as string).trim() !== '') {
        const number = Number(value);
        if (Number.isFinite(number) && (type === 'number' || Number.isInteger(number)))
          return { ok: true, value: number };
      }
      break;
    case 'boolean':
      if (value === 'true' || value === 1) return { ok: true, value: true };
      if (value === 'false' || value === 0 || value === null) return { ok: true, value: false };
      break;
    case 'null':
      if (value === '' || value === 0 || value === false) return { ok: true, value: null };
      break;
  }
  return { ok: false, value };
}

function equal(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// Returns the (possibly coerced) value, or throws a SchemaError.
export function validate(schema: Schema, input: unknown, context: string): unknown {
  return check(schema, input, '', context);
}

function check(schema: Schema, input: unknown, path: string, context: string): unknown {
  const fail = (message: string): never => {
    throw new SchemaError(context, path, message);
  };
  let value = input;
  if (schema.anyOf || schema.oneOf) {
    const options = (schema.anyOf ?? schema.oneOf)!;
    let matches = 0;
    let result: unknown;
    for (const option of options) {
      try {
        const candidate = check(option, structuredCloneSafe(value), path, context);
        if (matches === 0) result = candidate;
        matches++;
        if (schema.anyOf) break;
      } catch (error) {
        if (!(error instanceof SchemaError)) throw error;
      }
    }
    if (matches === 0)
      fail(
        schema.anyOf ? 'must match a schema in anyOf' : 'must match exactly one schema in oneOf',
      );
    if (schema.oneOf && matches > 1) fail('must match exactly one schema in oneOf');
    value = result;
  }
  if (schema.allOf) for (const part of schema.allOf) value = check(part, value, path, context);

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? [...schema.type] : [schema.type];
    if (schema.nullable && !types.includes('null')) types.push('null');
    if (!types.some((type) => matchesType(value, type))) {
      let coerced = false;
      for (const type of types) {
        const attempt = coerce(value, type);
        if (attempt.ok) {
          value = attempt.value;
          coerced = true;
          break;
        }
      }
      if (!coerced) fail(`must be ${types.join(',')}`);
    }
  }
  if (schema.const !== undefined && !equal(value, schema.const)) fail('must be equal to constant');
  if (schema.enum && !schema.enum.some((option) => equal(option, value)))
    fail('must be equal to one of the allowed values');

  if (typeof value === 'string') {
    const length = [...value].length;
    if (schema.minLength !== undefined && length < schema.minLength)
      fail(`must NOT have fewer than ${schema.minLength} characters`);
    if (schema.maxLength !== undefined && length > schema.maxLength)
      fail(`must NOT have more than ${schema.maxLength} characters`);
    if (schema.pattern !== undefined && !regex(schema.pattern).test(value))
      fail(`must match pattern "${schema.pattern}"`);
    if (schema.format && formats[schema.format] && !formats[schema.format](value))
      fail(`must match format "${schema.format}"`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum)
      fail(`must be >= ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum)
      fail(`must be <= ${schema.maximum}`);
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum)
      fail(`must be > ${schema.exclusiveMinimum}`);
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum)
      fail(`must be < ${schema.exclusiveMaximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems)
      fail(`must NOT have fewer than ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems)
      fail(`must NOT have more than ${schema.maxItems} items`);
    if (schema.items)
      value = value.map((item, index) => check(schema.items!, item, `${path}/${index}`, context));
    if (schema.uniqueItems) {
      const seen = new Map<string, number>();
      (value as unknown[]).forEach((item, index) => {
        const key = JSON.stringify(item);
        if (seen.has(key))
          fail(
            `must NOT have duplicate items (items ## ${seen.get(key)} and ${index} are identical)`,
          );
        seen.set(key, index);
      });
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const object = value as Record<string, unknown>;
    const properties = schema.properties ?? {};
    for (const [key, property] of Object.entries(properties))
      if (object[key] === undefined && property.default !== undefined)
        object[key] = structuredCloneSafe(property.default);
    for (const key of schema.required ?? [])
      if (object[key] === undefined) fail(`must have required property '${key}'`);
    const keys = Object.keys(object);
    if (schema.minProperties !== undefined && keys.length < schema.minProperties)
      fail(`must NOT have fewer than ${schema.minProperties} properties`);
    if (schema.maxProperties !== undefined && keys.length > schema.maxProperties)
      fail(`must NOT have more than ${schema.maxProperties} properties`);
    for (const key of keys) {
      const property = properties[key];
      if (property) object[key] = check(property, object[key], `${path}/${key}`, context);
      else if (schema.additionalProperties === false) fail('must NOT have additional properties');
      else if (typeof schema.additionalProperties === 'object')
        object[key] = check(schema.additionalProperties, object[key], `${path}/${key}`, context);
    }
  }
  return value;
}

function structuredCloneSafe<T>(value: T): T {
  return value === undefined || value === null || typeof value !== 'object'
    ? value
    : (JSON.parse(JSON.stringify(value)) as T);
}

// Fastify serialises responses with a schema through fast-json-stringify, which drops
// properties the schema does not list. Keep that behaviour for the few routes that use it.
export function filterResponse(schema: Schema | undefined, value: unknown): unknown {
  if (!schema || value === null || value === undefined) return value;
  if (Array.isArray(value))
    return schema.items ? value.map((item) => filterResponse(schema.items, item)) : value;
  if (typeof value === 'object' && schema.properties && schema.additionalProperties !== true) {
    const output: Record<string, unknown> = {};
    for (const [key, property] of Object.entries(schema.properties)) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) output[key] = filterResponse(property, item);
    }
    return output;
  }
  return value;
}
