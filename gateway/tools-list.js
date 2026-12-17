import { stripForwardedPresentation } from './mcp-apps/presentation.js';

const SCHEMA_KEYS = new Set([
  'type', 'enum', 'required', 'additionalProperties', 'default', 'const',
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
  'minLength', 'maxLength', 'minItems', 'maxItems', 'uniqueItems', 'format',
]);

/** Drop prose from JSON Schema while keeping enough structure for clients to call tools. */
export function compactSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema;
  const out = {};
  for (const key of SCHEMA_KEYS) {
    if (schema[key] !== undefined) out[key] = schema[key];
  }
  if (schema.properties && typeof schema.properties === 'object') {
    out.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([k, v]) => [k, compactSchema(v)]));
  }
  if (schema.items) out.items = compactSchema(schema.items);
  for (const key of ['oneOf', 'anyOf', 'allOf']) {
    if (Array.isArray(schema[key])) out[key] = schema[key].map(compactSchema);
  }
  return out;
}

/**
 * Shrink a tool definition for tools/list. Full schemas remain available via tools_list{name}.
 * ChatGPT re-fetches tools/list on every call without Accept-Encoding; keeping this under ~15 KB
 * avoids multi-RTT TCP windows across high-latency links.
 */
export function compactToolForList(tool, { withDevice = false } = {}) {
  // Gateway-owned tools keep their _meta (widget bindings). Forwarded device tools are scrubbed.
  const source = (withDevice ? stripForwardedPresentation(tool) : tool) ?? {};
  const description = String(source.description || '').split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, 140);
  const inputSchema = compactSchema(source.inputSchema ?? { type: 'object', properties: {} }) ?? { type: 'object', properties: {} };
  inputSchema.type = 'object';
  inputSchema.properties = {
    ...(inputSchema.properties ?? {}),
    ...(withDevice ? { device_id: { type: 'string' } } : {}),
  };
  const out = { name: source.name, description, inputSchema };
  if (source.annotations && typeof source.annotations === 'object') out.annotations = source.annotations;
  if (source._meta && typeof source._meta === 'object') out._meta = source._meta;
  return out;
}
