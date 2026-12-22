// Arguments against a tool's own schema.
//
// The schemas are written for the model, and the handlers trust them: `ref` is
// "a string" because the description says so. That is fine for somebody who
// has a shell anyway. For somebody who does not, a value of the wrong shape is
// how a check gets skipped — ["--output=x"] is not a string that starts with
// "-", until it is turned into one. So their calls have to fit the schema
// exactly, including having nothing in them that it does not mention.

const TYPES = {
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  integer: (v) => Number.isInteger(v),
  boolean: (v) => typeof v === 'boolean',
  array: (v) => Array.isArray(v),
  object: (v) => typeof v === 'object' && v !== null && !Array.isArray(v),
};

export function checkArguments(schema, value, where = 'arguments') {
  if (!schema || typeof schema !== 'object') return;
  const types = [schema.type ?? []].flat();
  if (types.length && !types.some((t) => TYPES[t]?.(value))) {
    throw new Error(`${where} must be ${types.map((t) => (/^[aio]/.test(t) ? `an ${t}` : `a ${t}`)).join(' or ')}`);
  }
  if (schema.enum && !schema.enum.includes(value)) throw new Error(`${where} must be one of: ${schema.enum.join(', ')}`);

  if (Array.isArray(value)) {
    value.forEach((item, i) => checkArguments(schema.items, item, `${where}[${i}]`));
    return;
  }
  if (!TYPES.object(value) || (!schema.properties && !schema.additionalProperties)) return;
  for (const name of schema.required ?? []) {
    if (value[name] === undefined || value[name] === null) throw new Error(`${where}.${name} is required`);
  }
  for (const [name, item] of Object.entries(value)) {
    // An explicit "nothing" is how some clients leave a field out.
    if (item === undefined || item === null) continue;
    const known = schema.properties && Object.hasOwn(schema.properties, name);
    const rule = known ? schema.properties[name] : schema.additionalProperties;
    if (!rule) throw new Error(`${where}.${name} is not a parameter of this tool`);
    if (rule !== true) checkArguments(rule, item, `${where}.${name}`);
  }
}
