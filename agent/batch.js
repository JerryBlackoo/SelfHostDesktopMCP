// Composition over the installed Desktop Commander. No second file reader or arbitrary shell.
import path from 'node:path';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { check } from './policy.js';

const MAX_BYTES = 256 * 1024, MAX_ITEMS = 20, MAX_LINES = 1000;
const MAX_DEPTH = 4, MAX_DIRECTORIES = 24, MAX_ENTRIES = 300, MAX_SCANNED = 600;
const ignoredDirectories = new Set(['.git','node_modules','dist','build','coverage','.cache','.venv','__pycache__']);
const entrypoints = /^(?:(?:src|app)\/)?(?:index|main|app|server)\.(?:js|mjs|cjs|ts|tsx|py|go|rs|java)$/i;
const filePath = { type: 'string', minLength: 1, maxLength: 1024 };
const ranges = {
  offset: { type: 'integer', minimum: 0, maximum: 10000000 },
  length: { type: 'integer', minimum: 1, maximum: MAX_LINES },
  ifVersion: { type: 'string', pattern: '^[0-9a-f]{64}$' },
};
const file = { type: 'object', properties: { path: filePath, ...ranges }, required: ['path'], additionalProperties: false };
const files = { type: 'array', items: file, minItems: 1, maxItems: MAX_ITEMS };
const maxTotalBytes = { type: 'integer', minimum: 1, maximum: MAX_BYTES };
const globList = { type: 'array', items: { type: 'string', minLength: 1, maxLength: 128 }, maxItems: MAX_ITEMS };
const operations = ['read_file', 'get_file_info', 'list_directory'];
const schema = (name, description, properties, required) => ({
  name, description, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  inputSchema: { type: 'object', properties: { ...properties, maxTotalBytes }, required, additionalProperties: false },
});
export const batchTools = [
  schema('read_files_batch', 'Read up to 20 local UTF-8 source files in one call. Absolute paths, zero-based line ranges. Reuse ifVersion only for the same page. Check per-file errors and truncation.', { files }, ['files']),
  schema('read_only_batch', 'Run only the listed read, stat or single-level directory operations. Absolute local paths. No shell input.',
    { operations: { ...files, items: { ...file, properties: { ...file.properties, name: { type: 'string', enum: operations } }, required: ['name','path'] } } }, ['operations']),
  schema('read_project_context', 'List a bounded project tree and read selected source files and manifests. Use depth (1–4), include/exclude relative globs. Git status is opt-in.',
    { root: filePath, files: { ...files, minItems: 0 }, depth: { type: 'integer', minimum: 1, maximum: MAX_DEPTH },
      include: globList, exclude: globList, gitStatus: { type: 'boolean' } }, ['root']),
];
const fail = code => { throw Object.assign(new Error(code), { code }); };
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const only = (v, keys) => object(v) && Object.keys(v).every(k => keys.includes(k));
const integer = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
const valid = s => typeof s === 'string' && s.length && s.length <= 1024 && !/[\x00-\x1f]/.test(s)
  && !s.startsWith('\\\\') && !s.startsWith('//') && !s.split(/[\\/]/).includes('..');
const inside = (root, child) => {
  const relative = path.relative(root, child);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
const versionOf = text => createHash('sha256').update(text).digest('hex');
const duration = start => Math.round((performance.now() - start) * 1000) / 1000;
const manifests = new Set(['package.json','tsconfig.json','pyproject.toml','pom.xml','Cargo.toml','go.mod','build.gradle','requirements.txt']);
const stableErrors = new Set(['POLICY_DENIED','INVALID_ARGUMENT','UNSUPPORTED_FILE','TOO_LARGE','BACKEND_ERROR',
  'ROOT_ESCAPE','TOOL_DISABLED','NOT_FOUND','GIT_DISABLED','BYTE_LIMIT']);

function validate(item, mixed, relative) {
  const name = mixed ? item?.name : 'read_file';
  const keys = ['path', ...(mixed ? ['name'] : []), ...(name === 'read_file' ? Object.keys(ranges) : [])];
  if (!operations.includes(name) || !only(item, keys) || !valid(item.path) || path.isAbsolute(item.path) === relative ||
      !integer(item.offset ?? 0, 0, 10000000) || !integer(item.length ?? 200, 1, MAX_LINES) ||
      ('ifVersion' in item && (typeof item.ifVersion !== 'string' || !/^[0-9a-f]{64}$/.test(item.ifVersion))))
    fail('INVALID_ARGUMENT');
  return { ...item, name };
}

async function authorize(policy, tool, input, root) {
  const absolute = path.resolve(root ?? '/', input);
  if (root && !inside(root, absolute)) fail('ROOT_ESCAPE');
  if (check(policy, tool, { path: absolute })) fail('POLICY_DENIED');
  const real = await fs.realpath(absolute).catch(() => fail('NOT_FOUND'));
  if (root && !inside(root, real)) fail('ROOT_ESCAPE');
  if (check(policy, tool, { path: real })) fail('POLICY_DENIED');
  const info = await fs.stat(real);
  if (tool === 'list_directory' ? !info.isDirectory() : !info.isFile()) fail('UNSUPPORTED_FILE');
  if (tool !== 'list_directory' && info.size > 8 * 1024 * 1024) fail('TOO_LARGE');
  if (tool === 'read_file' && /\.(pdf|docx?|xlsx?|png|jpe?g|webp|gif|zip|gz|mp[34]|exe|db|sqlite3?)$/i.test(real))
    fail('UNSUPPORTED_FILE');
  return real;
}

// Delegate again, including allowedDirectories and tool-specific restrictions of the underlying backend.
async function backend(ctx, name, args) {
  ctx.signal.throwIfAborted();
  if (check(ctx.policy, name, args)) fail('POLICY_DENIED');
  if (!ctx.enabled.has(name)) fail('TOOL_DISABLED');
  const result = await ctx.call(name, args, 10000, ctx.signal);
  if (result?.isError) fail('BACKEND_ERROR');
  if (!result?.content?.length || result.content.some(c => c.type !== 'text' || typeof c.text !== 'string')) fail('UNSUPPORTED_FILE');
  return result.content.map(c => c.text).join('\n');
}

function page(text, item) {
  // Desktop Commander 0.3.x prefixes text pages with pagination metadata.
  const m = /^\[Reading (\d+) lines? from (?:start|line \d+)(?: \(total: (\d+) lines?, (\d+) remaining\))?\]\r?\n\r?\n/.exec(text);
  const content = m ? text.slice(m[0].length) : text;
  const lines = m ? Number(m[1]) : undefined;
  const truncated = m?.[3] !== undefined ? Number(m[3]) > 0 : lines === undefined || lines >= (item.length ?? 200);
  const version = versionOf(text);
  return { ...(item.ifVersion === version ? { unchanged: true } : { content }), version, truncated,
    lines, totalLines: m?.[2] === undefined ? undefined : Number(m[2]),
    ...(truncated && lines ? { nextOffset: (item.offset ?? 0) + lines } : {}) };
}

async function operation(ctx, item, root) {
  const real = await authorize(ctx.policy, item.name, item.path, root);
  if (item.name === 'read_file') {
    const raw = await backend(ctx, item.name, { path: real, offset: item.offset ?? 0, length: item.length ?? 200 });
    return page(raw, item);
  }
  if (item.name === 'get_file_info')
    return { content: await backend(ctx, item.name, { path: real }), truncated: false };
  const raw = await backend(ctx, 'list_directory', { path: real, depth: 1 });
  const entries = raw.split('\n');
  const visible = entries.slice(0, 300).filter(line => {
    const match = /^\[(FILE|DIR)\] (.+)$/.exec(line);
    if (!match || !valid(match[2]) || path.basename(match[2]) !== match[2]) return false;
    return !check(ctx.policy, 'list_directory', { path: path.join(real, match[2]) });
  });
  return { content: visible.join('\n'), truncated: entries.length > 300 };
}

// Relative POSIX globs match only auto-discovered paths; explicit files still
// use the existing per-file authorization and override discovery filters.
function validateGlobs(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_ITEMS || !value.every(pattern =>
      valid(pattern) && pattern.length <= 128 && !path.posix.isAbsolute(pattern) &&
      !pattern.includes('\\') && !/[:{}!()[\]]/.test(pattern))) fail('INVALID_ARGUMENT');
  return value;
}
const matches = (relative, patterns) => patterns.some(pattern => path.posix.matchesGlob(relative, pattern));

async function projectTree(ctx, root, depth, excludes, budget) {
  const queue = [{ real: root, relative: '', level: 1 }];
  const seen = new Set([root]);
  const entries = [], selected = [];
  const skipped = { excluded: 0, denied: 0, depthLimit: 0, entryLimit: 0, directoryLimit: 0, byteLimit: 0, scanLimit: 0 };
  let bytes = 0, directories = 0, scanned = 0, truncated = false;
  walk: while (queue.length) {
    ctx.signal.throwIfAborted();
    if (directories >= MAX_DIRECTORIES) {
      skipped.directoryLimit += queue.length; truncated = true; break;
    }
    const dir = queue.shift();
    directories++;
    let raw;
    try { raw = await backend(ctx, 'list_directory', { path: dir.real, depth: 1 }); }
    catch (e) {
      if (!dir.relative) throw e;
      ctx.signal.throwIfAborted(); skipped.denied++; truncated = true; continue;
    }
    for (const line of raw.split('\n', MAX_SCANNED + 1)) {
      ctx.signal.throwIfAborted();
      if (++scanned > MAX_SCANNED) { skipped.scanLimit++; truncated = true; break walk; }
      if (entries.length >= MAX_ENTRIES) { skipped.entryLimit++; truncated = true; break walk; }
      if (/^\[WARNING\]/.test(line)) { truncated = true; skipped.entryLimit++; continue; }
      const match = /^\[(FILE|DIR)\] (.+)$/.exec(line);
      if (!match || !valid(match[2]) || path.basename(match[2]) !== match[2]) continue;
      const [, kind, name] = match;
      const relative = dir.relative ? dir.relative + '/' + name : name;
      if ((kind === 'DIR' && ignoredDirectories.has(name)) || matches(relative, excludes) ||
          (kind === 'DIR' && matches(relative + '/', excludes))) {
        skipped.excluded++; continue;
      }
      const child = path.join(dir.real, name);
      // Do not expose denied names or follow symlinks outside the requested root.
      let real;
      try {
        if (check(ctx.policy, 'list_directory', { path: child })) fail('POLICY_DENIED');
        real = await fs.realpath(child);
        if (!inside(root, real) || check(ctx.policy, 'list_directory', { path: real })) fail('ROOT_ESCAPE');
      } catch { skipped.denied++; continue; }
      const text = '[' + kind + '] ' + relative;
      const size = Buffer.byteLength(text) + (entries.length ? 1 : 0);
      if (bytes + size > budget) { skipped.byteLimit++; truncated = true; continue; }
      entries.push(text); bytes += size;
      if (kind === 'FILE') selected.push(relative);
      else if (dir.level < depth && !seen.has(real)) {
        seen.add(real); queue.push({ real, relative, level: dir.level + 1 });
      } else if (dir.level >= depth) {
        skipped.depthLimit++;
      }
    }
  }
  return { content: entries.join('\n'), truncated, skipped, selected, directories };
}

async function gitSummary(ctx, root) {
  // Git status can invoke repository-defined filters. Require an operator-trusted checkout.
  if (process.platform === 'win32' || !Array.isArray(ctx.trusted) || !ctx.trusted.includes(root) ||
      !/^\/[a-zA-Z0-9_./ -]+$/.test(root) || check(ctx.policy, 'read_file', { path: path.join(root,'.git') }))
    fail('GIT_DISABLED');
  const gitDir = await fs.lstat(path.join(root, '.git')).catch(() => null);
  if (!gitDir?.isDirectory()) fail('GIT_DISABLED');
  const command = "git --no-optional-locks --no-pager -C '" + root +
    "' -c core.fsmonitor=false -c core.hooksPath=/dev/null status --short --branch --ignore-submodules=all";
  const raw = await backend(ctx, 'start_process', { command, timeout_ms: 3000 });
  // Return aggregate counts only. Even a git filename can be a policy-protected path.
  const lines = raw.split('\n');
  if (!lines.some(line => line.startsWith('## ')) || lines.some(line => /still running|timed out/i.test(line)))
    fail('BACKEND_ERROR');
  return { tracked: lines.filter(line => /^[ MADRCUT?!]{2} /.test(line) && !line.startsWith('?? ')).length,
    untracked: lines.filter(line => line.startsWith('?? ')).length };

}

export async function runBatch(ctx, name, args) {
  const started = performance.now();
  const tool = batchTools.find(t => t.name === name);
  const project = name === 'read_project_context', mixed = name === 'read_only_batch';
  if (!tool || !only(args, Object.keys(tool.inputSchema.properties))) fail('INVALID_ARGUMENT');
  if (check(ctx.policy, name, {})) fail('POLICY_DENIED');
  const budget = args.maxTotalBytes ?? MAX_BYTES;
  const input = mixed ? args.operations : (project && args.files === undefined ? [] : args.files);
  if (!integer(budget, 1, MAX_BYTES) || !Array.isArray(input) || input.length > MAX_ITEMS || (!project && !input.length))
    fail('INVALID_ARGUMENT');
  const items = input.map(x => validate(x, mixed, project));
  const output = { files: [], totalBytes: 0 };
  let root;
  if (project) {
    if (!valid(args.root) || !path.isAbsolute(args.root) || ('gitStatus' in args && typeof args.gitStatus !== 'boolean'))
      fail('INVALID_ARGUMENT');
    root = await authorize(ctx.policy, 'list_directory', args.root);
    const depth = args.depth ?? 1;
    if (!integer(depth, 1, MAX_DEPTH)) fail('INVALID_ARGUMENT');
    const includes = validateGlobs(args.include), excludes = validateGlobs(args.exclude);
    const { selected, ...dir } = await projectTree(ctx, root, depth, excludes, budget);
    output.directory = dir;
    output.totalBytes += Buffer.byteLength(dir.content);
    const entries = dir.content.split('\n').map(line => line.replace(/^\[\w+\] /,''));
    output.testEntries = entries.filter(f => /^(tests?|spec|__tests__)$|\.(test|spec)\./i.test(path.posix.basename(f)));
    const discovered = selected.filter(f => includes.length ? matches(f, includes) :
      (manifests.has(path.posix.basename(f)) || entrypoints.test(f)));
    output.autoFilesSkipped = 0;
    for (const f of discovered) {
      if (items.some(item => item.path === f)) continue;
      if (items.length >= MAX_ITEMS) { output.autoFilesSkipped++; continue; }
      items.push({ name: 'read_file', path: f, length: 100 });
    }
    if (args.gitStatus) {
      try {
        const status = await gitSummary(ctx, root);
        if (output.totalBytes + Buffer.byteLength(JSON.stringify(status)) > budget) fail('BYTE_LIMIT');
        output.totalBytes += Buffer.byteLength(JSON.stringify(status));
        output.gitStatus = status;
      } catch (e) { output.gitError = stableErrors.has(e.code) ? e.code : 'BACKEND_ERROR'; }
    }
  }
  // Bound intermediate memory and preserve request order, even for partial failures.
  for (let i = 0; i < items.length; i += 4) {
    ctx.signal.throwIfAborted();
    const group = await Promise.all(items.slice(i, i+4).map(async item => {
      const start = performance.now();
      const row = { path: item.path, name: item.name, truncated: false };
      try {
        if (output.totalBytes >= budget) fail('BYTE_LIMIT');
        const result = await operation(ctx, item, root);
        if (Buffer.byteLength(result.content ?? '') > budget - output.totalBytes) fail('BYTE_LIMIT');
        Object.assign(row, result);
      } catch (e) {
        row.error = stableErrors.has(e.code) ? e.code : 'BACKEND_ERROR';
        row.truncated = row.error === 'BYTE_LIMIT';
      }
      return { ...row, durationMs: duration(start) };
    }));
    for (const row of group) {
      const size = Buffer.byteLength(row.content ?? '');
      if (size + output.totalBytes > budget) {
        output.files.push({ path: row.path, name: row.name, truncated: true, error: 'BYTE_LIMIT', durationMs: row.durationMs });
      } else { output.totalBytes += size; output.files.push(row); }
    }
  }
  ctx.signal.throwIfAborted();
  output.durationMs = duration(started);
  const problems = [...output.files.map(row => row.error), output.gitError].filter(Boolean);
  return { content: [{ type: 'text', text: JSON.stringify(output) }],
    ...(problems.length && { _meta: { batch: { failed: problems.length,
      denied: problems.filter(code => code === 'POLICY_DENIED').length } } }) };
}
