import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compactSchema, compactToolForList } from '../gateway/tools-list.js';

test('compactSchema drops prose but keeps callability fields', () => {
  const compact = compactSchema({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'Args',
    type: 'object',
    description: 'ignored at schema root',
    properties: {
      path: { type: 'string', description: 'Absolute path to the file to read. Supports ~ expansion and many other notes.' },
      offset: { type: 'number', minimum: 0, description: 'Start line' },
      nested: { type: 'object', properties: { flag: { type: 'boolean', description: 'x' } }, required: ['flag'] },
      mode: { type: 'string', enum: ['a', 'b'], description: 'pick one' },
    },
    required: ['path'],
    additionalProperties: false,
    examples: [{ path: '/tmp/x' }],
  });
  assert.deepEqual(compact, {
    type: 'object',
    properties: {
      path: { type: 'string' },
      offset: { type: 'number', minimum: 0 },
      nested: { type: 'object', properties: { flag: { type: 'boolean' } }, required: ['flag'] },
      mode: { type: 'string', enum: ['a', 'b'] },
    },
    required: ['path'],
    additionalProperties: false,
  });
});

test('compactToolForList truncates description, injects device_id, and strips forwarded UI meta', () => {
  const tool = {
    name: 'read_file',
    description: 'Read a file from disk.\n\nSupports many formats and long prose that must not ship on every tools/list.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'very long property help text '.repeat(40) } },
      required: ['path'],
    },
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: 'ui://secret' }, 'openai/outputTemplate': 'x', 'mcp/www_authenticate': ['keep'] },
  };
  const listed = compactToolForList(tool, { withDevice: true });
  assert.equal(listed.name, 'read_file');
  assert.equal(listed.description, 'Read a file from disk.');
  assert.equal(listed.inputSchema.properties.path.type, 'string');
  assert.equal(listed.inputSchema.properties.path.description, undefined);
  assert.deepEqual(listed.inputSchema.properties.device_id, { type: 'string' });
  assert.deepEqual(listed.annotations, { readOnlyHint: true });
  assert.deepEqual(listed._meta, { 'mcp/www_authenticate': ['keep'] });
  assert.ok(JSON.stringify(listed).length < JSON.stringify(tool).length / 2);
});

test('gateway-owned tools keep widget _meta bindings', () => {
  const show = compactToolForList({
    name: 'show_desktop_screenshot',
    description: 'Show a card.',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { resourceUri: 'ui://remote-desktop/viewer' }, 'openai/outputTemplate': 'ui://remote-desktop/viewer' },
  });
  assert.equal(show._meta.ui.resourceUri, 'ui://remote-desktop/viewer');
  assert.equal(show._meta['openai/outputTemplate'], 'ui://remote-desktop/viewer');
});
