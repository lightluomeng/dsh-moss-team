const patternCache = new Map();

function jsonType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function matchesType(value, type) {
  const actual = jsonType(value);
  if (type === 'number') return actual === 'number' || actual === 'integer';
  return actual === type;
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((key) => Object.prototype.hasOwnProperty.call(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function pointerJoin(base, part) {
  return base + '/' + String(part).replace(/~/g, '~0').replace(/\//g, '~1');
}

function resolveRef(root, ref) {
  if (!ref.startsWith('#/')) throw new Error('unsupported $ref: ' + ref);
  let current = root;
  for (const raw of ref.slice(2).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!current || typeof current !== 'object' || !Object.prototype.hasOwnProperty.call(current, key)) {
      throw new Error('unresolved $ref: ' + ref);
    }
    current = current[key];
  }
  return current;
}

function regexFor(pattern) {
  if (!patternCache.has(pattern)) patternCache.set(pattern, new RegExp(pattern, 'u'));
  return patternCache.get(pattern);
}

function validateNode(schema, value, root, pointer, errors) {
  if (schema === true || schema === undefined) return;
  if (schema === false) {
    errors.push({ pointer, keyword: 'false', message: 'schema rejects every value' });
    return;
  }
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
    errors.push({ pointer, keyword: '$schema', message: 'invalid schema node' });
    return;
  }

  if (schema.$ref !== undefined) {
    let target;
    try {
      target = resolveRef(root, schema.$ref);
    } catch (error) {
      errors.push({ pointer, keyword: '$ref', message: error.message });
      return;
    }
    validateNode(target, value, root, pointer, errors);
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesType(value, type))) {
      errors.push({ pointer, keyword: 'type', message: 'expected ' + types.join('|') + ' got ' + jsonType(value) });
      return;
    }
  }

  if (Object.prototype.hasOwnProperty.call(schema, 'const') && !deepEqual(value, schema.const)) {
    errors.push({ pointer, keyword: 'const', message: 'expected constant ' + JSON.stringify(schema.const) });
  }
  if (schema.enum && !schema.enum.some((item) => deepEqual(item, value))) {
    errors.push({ pointer, keyword: 'enum', message: 'not in enum' });
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && [...value].length < schema.minLength) {
      errors.push({ pointer, keyword: 'minLength', message: 'shorter than ' + schema.minLength });
    }
    if (schema.maxLength !== undefined && [...value].length > schema.maxLength) {
      errors.push({ pointer, keyword: 'maxLength', message: 'longer than ' + schema.maxLength });
    }
    if (schema.pattern !== undefined) {
      let regex;
      try {
        regex = regexFor(schema.pattern);
      } catch (error) {
        errors.push({ pointer, keyword: 'pattern', message: 'invalid pattern: ' + error.message });
        return;
      }
      if (!regex.test(value)) errors.push({ pointer, keyword: 'pattern', message: 'does not match ' + schema.pattern });
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push({ pointer, keyword: 'minimum', message: 'less than ' + schema.minimum });
    if (schema.maximum !== undefined && value > schema.maximum) errors.push({ pointer, keyword: 'maximum', message: 'greater than ' + schema.maximum });
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) errors.push({ pointer, keyword: 'exclusiveMinimum', message: 'not greater than ' + schema.exclusiveMinimum });
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) errors.push({ pointer, keyword: 'exclusiveMaximum', message: 'not less than ' + schema.exclusiveMaximum });
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push({ pointer, keyword: 'minItems', message: 'fewer than ' + schema.minItems });
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push({ pointer, keyword: 'maxItems', message: 'more than ' + schema.maxItems });
    if (schema.uniqueItems) {
      const seen = new Set();
      for (const item of value) {
        const key = canonical(item);
        if (seen.has(key)) errors.push({ pointer, keyword: 'uniqueItems', message: 'duplicate array item' });
        seen.add(key);
      }
    }
    if (schema.items !== undefined) {
      value.forEach((item, index) => validateNode(schema.items, item, root, pointerJoin(pointer, index), errors));
    }
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (schema.minProperties !== undefined && keys.length < schema.minProperties) errors.push({ pointer, keyword: 'minProperties', message: 'fewer than ' + schema.minProperties });
    if (schema.maxProperties !== undefined && keys.length > schema.maxProperties) errors.push({ pointer, keyword: 'maxProperties', message: 'more than ' + schema.maxProperties });
    if (schema.propertyNames !== undefined) {
      for (const key of keys) validateNode(schema.propertyNames, key, root, pointerJoin(pointer, key), errors);
    }
    const properties = schema.properties || {};
    for (const required of schema.required || []) {
      if (!Object.prototype.hasOwnProperty.call(value, required)) {
        errors.push({ pointer, keyword: 'required', message: 'missing required property ' + required });
      }
    }
    for (const key of keys) {
      const childPointer = pointerJoin(pointer, key);
      if (Object.prototype.hasOwnProperty.call(properties, key)) {
        validateNode(properties[key], value[key], root, childPointer, errors);
      } else if (schema.additionalProperties === false) {
        errors.push({ pointer: childPointer, keyword: 'additionalProperties', message: 'additional property not allowed' });
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        validateNode(schema.additionalProperties, value[key], root, childPointer, errors);
      }
    }
  }

  if (schema.allOf) for (const branch of schema.allOf) validateNode(branch, value, root, pointer, errors);
  if (schema.anyOf) {
    const matches = schema.anyOf.filter((branch) => validateSchema(branch, value, root).valid).length;
    if (matches === 0) errors.push({ pointer, keyword: 'anyOf', message: 'no anyOf branch matched' });
  }
  if (schema.oneOf) {
    const matches = schema.oneOf.filter((branch) => validateSchema(branch, value, root).valid).length;
    if (matches !== 1) errors.push({ pointer, keyword: 'oneOf', message: 'expected exactly one oneOf branch, matched ' + matches });
  }
  if (schema.not !== undefined && validateSchema(schema.not, value, root).valid) {
    errors.push({ pointer, keyword: 'not', message: 'matched forbidden schema' });
  }
  if (schema.if !== undefined) {
    const condition = validateSchema(schema.if, value, root).valid;
    if (condition && schema.then !== undefined) validateNode(schema.then, value, root, pointer, errors);
    if (!condition && schema.else !== undefined) validateNode(schema.else, value, root, pointer, errors);
  }
}

export function validateSchema(schema, value, root = schema) {
  const errors = [];
  validateNode(schema, value, root, '', errors);
  return { valid: errors.length === 0, errors };
}

export function assertSchema(schema, value, root = schema, label = 'value') {
  const result = validateSchema(schema, value, root);
  if (!result.valid) {
    const first = result.errors[0];
    throw new Error(label + ' schema validation failed at ' + (first.pointer || '/') + ': ' + first.message);
  }
  return value;
}

export function canonicalJson(value) {
  return canonical(value);
}
