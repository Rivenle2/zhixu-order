import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';

const MAX_IMAGE = 128 * 1024;
const MAX_SOURCE = 2 * 1024 * 1024;
const ASSETS = 'app.asar.unpacked/out/renderer/assets';
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const GRAPHICS = new Set(['path', 'rect', 'circle', 'ellipse', 'polygon', 'polyline', 'line', 'g']);
const ATTRIBUTES = new Set(('d x y width height rx ry cx cy r points x1 y1 x2 y2 transform '
  + 'fill-rule clip-rule fill-opacity fill stroke stroke-width').split(' '));
const XML_PAINT_TAGS = new Set(['defs', 'linearGradient', 'radialGradient', 'stop']);
const XML_PAINT_ATTRS = new Set(['id', 'offset', 'stop-color', 'stop-opacity', 'gradientUnits',
  'gradientTransform', 'fx', 'fy']);
const ID = /^[a-z][a-z0-9_-]*$/;
const IDENT = /^[a-z_$][\w$]*$/i;
const PAINT = /^(?:currentColor|none|transparent|black|white|#[\da-f]{3,8})$/i;
const VIEW_BOX = /^-?[\d.]+[ ,]+-?[\d.]+[ ,]+[\d.]+[ ,]+[\d.]+$/;
const ROOT_PATTERN = /^(?:AgentIcon|agent-catalog)-[\w-]+\.js$/;
const EMPTY = Object.freeze({ ok: true, version: 'none', icons: {}, labels: {}, aliases: {} });

function bundleAssets(executable) {
  const app = executable?.match(/^(.*?\.app)\/Contents\//)?.[1];
  return app ? path.join(app, 'Contents', 'Resources', ASSETS) : '';
}

function realPath(candidate) {
  if (!candidate) return '';
  try { return fs.realpathSync(candidate); } catch { return ''; }
}

function locateAssets({ assetsDir, orcaBin = process.env.ORCA_BIN || process.env.ORCA_CLI_COMMAND }) {
  const override = assetsDir ?? process.env.ORCA_AGENT_ASSETS_DIR;
  const candidates = override !== undefined ? [override] : [
    bundleAssets(process.execPath), bundleAssets(realPath(process.execPath)),
    bundleAssets(realPath(orcaBin)), bundleAssets(orcaBin),
    ...['/Applications', path.join(os.homedir(), 'Applications')].map(dir =>
      path.join(dir, 'Orca.app', 'Contents', 'Resources', ASSETS)),
  ];
  return candidates.map(realPath).find(dir => {
    try { return dir && fs.statSync(dir).isDirectory(); } catch { return false; }
  }) || '';
}

// Vite emits sibling files. Restrict both the lexical name and the resolved target.
function localFile(dir, raw, extensions, limit) {
  const name = raw.replace(/^\.\//, '');
  if (!/^[\w-][\w.-]*$/.test(name) || !extensions.includes(path.extname(name))) return null;
  const resolved = realPath(path.resolve(dir, name));
  if (!resolved || path.dirname(resolved) !== dir) return null;
  try {
    const stat = fs.statSync(resolved);
    if (stat.isFile() && stat.size <= limit) return { name, resolved, stat };
  } catch {}
  return null;
}

function attributeValue(name, value, svgImage = false) {
  if (typeof value !== 'string') return false;
  if (name === 'viewBox') return VIEW_BOX.test(value);
  if (name === 'xmlns') return svgImage && value === 'http://www.w3.org/2000/svg';
  if (['fill', 'stroke', 'stop-color'].includes(name)) {
    return PAINT.test(value) || (svgImage && /^url\(#[\w-]+\)$/.test(value));
  }
  if (name === 'fill-rule' || name === 'clip-rule') return /^(evenodd|nonzero)$/.test(value);
  if (name === 'id') return /^[\w-]+$/.test(value);
  if (name === 'gradientUnits') return /^(userSpaceOnUse|objectBoundingBox)$/.test(value);
  if (name === 'transform' || name === 'gradientTransform') {
    return /^(?:\s*(?:translate|scale|rotate|matrix|skewX|skewY)\([\d.eE+,\s-]+\)\s*)+$/.test(value);
  }
  if (name === 'd') return /^[MmZzLlHhVvCcSsQqTtAa0-9.eE+,\s-]+$/.test(value);
  return /^[\d.eE+,\s%()-]+$/.test(value);
}

// SVG used as an image still passes a complete tag/attribute allowlist.
function safeSvgImage(bytes) {
  const source = bytes.toString('utf8').trim();
  const stack = [];
  let cursor = 0;
  let root = false;
  for (const token of source.matchAll(/<(\/?)([\w-]+)([^<>]*?)(\/?)>/g)) {
    if (source.slice(cursor, token.index).trim()) return false;
    cursor = token.index + token[0].length;
    const [, closing, tag, attrs, selfClosing] = token;
    if (closing) {
      if (!stack.length || stack.pop() !== tag || attrs.trim() || selfClosing) return false;
      continue;
    }
    if (!stack.length) {
      if (root || tag !== 'svg') return false;
      root = true;
    } else if (!GRAPHICS.has(tag) && !XML_PAINT_TAGS.has(tag)) return false;
    let rest = attrs;
    const seen = new Set();
    while (rest.trim()) {
      const attr = rest.match(/^\s+([\w-]+)\s*=\s*(["'])(.*?)\2/s);
      if (!attr) return false;
      const [, name, , value] = attr;
      if (seen.has(name) || !(ATTRIBUTES.has(name) || XML_PAINT_ATTRS.has(name)
        || (tag === 'svg' && ['viewBox', 'xmlns'].includes(name))) || !attributeValue(name, value, true)) return false;
      seen.add(name);
      rest = rest.slice(attr[0].length);
    }
    if (!selfClosing) stack.push(tag);
  }
  return root && !stack.length && !source.slice(cursor).trim();
}

function image(mime, bytes) {
  if (!bytes.length || bytes.length > MAX_IMAGE) return null;
  const valid = mime === 'png' ? bytes.subarray(0, 8).equals(PNG)
    : mime === 'webp' ? bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
      : mime === 'svg+xml' && safeSvgImage(bytes);
  const src = valid && `data:image/${mime};base64,${bytes.toString('base64')}`;
  return src && src.length <= MAX_IMAGE ? { kind: 'img', src } : null;
}

function dataImage(value) {
  if (!value || value.length > MAX_IMAGE) return null;
  const match = value.match(/^data:image\/(png|webp|svg\+xml);base64,([\w+/]+={0,2})$/);
  if (match && match[2].length % 4 === 0) return image(match[1], Buffer.from(match[2], 'base64'));
  if (value.startsWith(SVG_DATA_PREFIX)) {
    try { return image('svg+xml', Buffer.from(decodeURIComponent(value.slice(SVG_DATA_PREFIX.length)))); } catch {}
  }
  return null;
}

// Tokenize only the syntax needed to recognize static Vite output. Strings are opaque.
const TOKEN = /(?:\/\*[\s\S]*?\*\/|\/\/[^\r\n]*)|(?:`(?:\\[\s\S]|[^`\\])*`|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')|[\w$]+|===|\|\||[^\s]/g;
const SVG_DATA_PREFIX = 'data:image/svg+xml,';
const QUOTED = /^["'`]/;

function literal(token = '') {
  return QUOTED.test(token) && !token.includes('\\') && !token.includes('${') ? token.slice(1, -1) : '';
}

function syntax(source) {
  const tokens = (source.match(TOKEN) || []).filter(token => !token.startsWith('//') && !token.startsWith('/*'));
  const ends = new Map();
  const stack = [];
  const open = { ')': '(', ']': '[', '}': '{' };
  tokens.forEach((token, at) => {
    if (token === '(' || token === '[' || token === '{') stack.push(at);
    if (Object.hasOwn(open, token) && tokens[stack.at(-1)] === open[token]) ends.set(stack.pop(), at);
  });
  function fields(start, end) {
    const spans = [];
    let first = start;
    for (let at = start; at < end; at++) {
      if (tokens[at] === ',') {
        if (first < at) spans.push([first, at]);
        first = at + 1;
      } else if (ends.has(at)) at = ends.get(at);
    }
    if (first < end) spans.push([first, end]);
    return spans;
  }
  const key = at => literal(tokens[at]) || tokens[at] || '';
  const properties = at => new Map(fields(at + 1, ends.get(at)).filter(([start]) => tokens[start + 1] === ':')
    .map(([start, end]) => [key(start), [start + 2, end]]));
  return { tokens, ends, properties, fields, key };
}

function parseSvgComponent(s, start, end) {
  const { tokens, ends, properties, fields } = s;
  const calls = new Map();
  const bindings = new Map();
  let monochrome = false;
  for (let at = start; at < end; at++) {
    if (tokens[at] === 'monochrome') monochrome = true;
    if (!['jsx', 'jsxs'].includes(tokens[at]) || tokens[at + 1] !== '(') continue;
    const tag = literal(tokens[at + 2]);
    if (!tag) continue;
    if (!GRAPHICS.has(tag) && !XML_PAINT_TAGS.has(tag) && tag !== 'svg') return null;
    const propsAt = at + 4;
    if (tokens[propsAt] !== '{' || ends.get(propsAt) + 1 !== ends.get(at + 1)) return null;
    const props = properties(propsAt);
    if ([...props.keys()].some(key => /^(?:on|href$|xlink|dangerously)/i.test(key))) return null;
    const callAt = at - 2;
    calls.set(callAt, { tag, props });
    const assignmentAt = XML_PAINT_TAGS.has(tag) && tokens.slice(callAt - 3, callAt).join('') === '?null:'
      ? callAt - 5 : callAt - 1;
    if (tokens[assignmentAt] === '=' && IDENT.test(tokens[assignmentAt - 1] || '')) {
      bindings.set(tokens[assignmentAt - 1], callAt);
    }
  }
  const roots = [...calls.entries()].filter(([, node]) => node.tag === 'svg');
  if (roots.length !== 1) return null;
  const [, root] = roots[0];
  const viewBox = literal(tokens[root.props.get('viewBox')?.[0]]);
  if (!attributeValue('viewBox', viewBox)) return null;

  // Interpret only JSX children (inline calls, memoized variables or arrays of either).
  function children(span, depth) {
    if (!span) return '';
    if (depth > 12) throw new Error('unsupported SVG nesting');
    const [at, to] = span;
    if (tokens[at] === '[' && ends.get(at) === to - 1) {
      return fields(at + 1, to - 1).map(child => children(child, depth + 1)).join('');
    }
    const node = calls.get(at) || (to === at + 1 && calls.get(bindings.get(tokens[at])));
    if (!node || node.tag === 'svg') throw new Error('unsupported SVG child');
    if (XML_PAINT_TAGS.has(node.tag)) return '';
    return `<${node.tag}${attributes(node)}>${children(node.props.get('children'), depth + 1)}</${node.tag}>`;
  }
  function attributes({ tag, props }) {
    const attrs = [];
    if (tag === 'svg' && !props.has('fill')) attrs.push(' fill="currentColor"');
    if (tag === 'svg' && !props.has('stroke')) attrs.push(' stroke="none"');
    for (const [key, [at, end]] of props) {
      const name = key.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase());
      if (!ATTRIBUTES.has(name) || (tag === 'svg' && ['width', 'height'].includes(name))) continue;
      let value = end === at + 1 ? literal(tokens[at]) : '';
      if (monochrome && (name === 'fill' || name === 'stroke') && (!value || value.startsWith('url('))) {
        value = 'currentColor';
      }
      if (!attributeValue(name, value)) throw new Error('unsupported SVG attribute');
      attrs.push(` ${name}="${value}"`);
    }
    return attrs.join('');
  }
  try {
    const content = children(root.props.get('children'), 0);
    return content ? { kind: 'svg', viewBox, attrs: attributes(root), content } : null;
  } catch { return null; }
}

function parseAssets(roots, readImage, readSource) {
  const icons = Object.create(null);
  const labels = Object.create(null);
  const aliases = Object.create(null);

  function moduleImages(s, imports = true) {
    const { tokens, ends, fields } = s;
    const values = new Map();
    for (let at = 0; at < tokens.length; at++) {
      const token = tokens[at];
      if (token === 'import' && imports && tokens[at + 1] === '{') {
        const close = ends.get(at + 1);
        const dep = tokens[close + 1] === 'from' && readSource(literal(tokens[close + 2]));
        // Only follow sibling modules exporting direct image literals.
        if (!dep || !dep.includes('data:image/')) continue;
        const parsed = syntax(dep);
        const external = moduleImages(parsed, false);
        const exports = new Map();
        for (let i = 0; i < parsed.tokens.length; i++) {
          if (parsed.tokens[i] !== 'export' || parsed.tokens[i + 1] !== '{') continue;
          for (const [start] of parsed.fields(i + 2, parsed.ends.get(i + 1))) {
            const local = parsed.tokens[start];
            const exported = parsed.tokens[start + 1] === 'as' ? parsed.tokens[start + 2] : local;
            if (external.has(local)) exports.set(exported, external.get(local));
          }
        }
        for (const [start] of fields(at + 2, close)) {
          const exported = tokens[start];
          const local = tokens[start + 1] === 'as' ? tokens[start + 2] : exported;
          if (exports.has(exported)) values.set(local, exports.get(exported));
        }
      }
      if (IDENT.test(token) && tokens[at + 1] === '=') {
        const asset = staticImage(s, at + 2);
        if (asset) values.set(token, asset);
      }
    }
    return values;
  }

  function staticImage({ tokens }, at) {
    const found = dataImage(literal(tokens[at]));
    if (found) return found;
    if (tokens[at] === 'new' && tokens[at + 1] === 'URL' && tokens[at + 2] === '('
      && tokens.slice(at + 4, at + 11).join('') === ',import.meta.url)') {
      return readImage(literal(tokens[at + 3]));
    }
    return null;
  }

  const catalogIcons = Object.create(null);
  for (const root of roots) {
    const source = readSource(root);
    if (!source) continue;
    const s = syntax(source);
    const { tokens, ends, properties, fields } = s;
    const images = moduleImages(s);
    const functions = new Map();
    for (let at = 0; at < tokens.length; at++) {
      if (tokens[at] === 'function' && tokens[at + 2] === '(') {
        const body = ends.get(at + 2) + 1;
        if (tokens[body] === '{' && ends.has(body)) functions.set(tokens[at + 1], [at + 3, ends.get(body)]);
      }
      if (tokens[at] !== '{' || !ends.has(at)) continue;
      if (root.startsWith('agent-catalog-') && tokens[at + 1] === 'id' && tokens[at + 2] === ':') {
        const id = literal(tokens[at + 3]);
        if (!ID.test(id)) continue;
        const props = properties(at);
        const labelAt = props.get('label')?.[0];
        const args = tokens[labelAt + 1] === '(' ? fields(labelAt + 2, ends.get(labelAt + 1)) : [];
        const label = literal(tokens[args[1]?.[0]]) || literal(tokens[labelAt]);
        if (label) labels[id] = label;
        const iconAt = props.get('iconUrl')?.[0];
        const icon = staticImage(s, iconAt) || images.get(tokens[iconAt]);
        if (icon) catalogIcons[id] = icon;
      } else if (root.startsWith('AgentIcon-') && tokens[at - 1] === '=') {
        // The local image table is selected by the agent ID; only accept image entries.
        for (const [id, [valueAt]] of properties(at)) {
          if (!ID.test(id)) continue;
          const icon = staticImage(s, valueAt) || images.get(tokens[valueAt]);
          if (icon) icons[id] = icon;
        }
      }
    }
    if (!root.startsWith('AgentIcon-')) continue;
    const parsedIcons = new Map();
    for (const [start, end] of functions.values()) {
      for (let at = start; at < end; at++) {
        if (tokens[at] === '[' && tokens[at + 2] === '===' && tokens[at + 4] === '?' && tokens[at + 6] === ':'
          && tokens[at + 1] === tokens[at + 7] && tokens[at + 8] === ']') {
          const from = literal(tokens[at + 3]);
          const to = literal(tokens[at + 5]);
          if (ID.test(from) && ID.test(to) && from !== to) aliases[from] = to;
        }
        if (tokens[at] !== 'if' || tokens[at + 1] !== '(') continue;
        const close = ends.get(at + 1);
        const body = close + 1;
        const branchEnd = tokens[body] === '{' ? ends.get(body) : undefined;
        if (!branchEnd) continue;
        const ids = [];
        const agentVar = tokens[at + 2];
        for (let condition = at + 2; condition < close; condition += 4) {
          const id = literal(tokens[condition + 2]);
          if (tokens[condition] !== agentVar || tokens[condition + 1] !== '===' || !ID.test(id)
            || (condition + 3 !== close && tokens[condition + 3] !== '||')) {
            ids.length = 0;
            break;
          }
          ids.push(id);
        }
        if (!ids.length) continue;
        for (let call = body + 1; call < branchEnd; call++) {
          const fn = tokens[call + 2];
          if (!['jsx', 'jsxs'].includes(tokens[call]) || tokens[call + 1] !== '(' || !functions.has(fn)) continue;
          if (!parsedIcons.has(fn)) parsedIcons.set(fn, parseSvgComponent(s, ...functions.get(fn)));
          const icon = parsedIcons.get(fn);
          if (!icon) continue;
          const [first, ...rest] = ids;
          icons[first] = icon;
          for (const id of rest) aliases[id] = first;
          break;
        }
      }
    }
  }

  for (const [id, icon] of Object.entries(catalogIcons)) {
    if (icons[id]?.kind !== 'svg') icons[id] = icon;
  }
  return { icons, labels, aliases };
}

export function createNativeAgentIconReader(options = {}) {
  let cached = EMPTY;
  let dir = '';
  let fingerprint = '';
  let dependencies = [];
  let directoryStamp;
  let roots = [];
  let appVersion = '';
  let appStamp;
  return function readNativeAgentIcons() {
    if (!dir || !fs.existsSync(dir)) dir = locateAssets(options);
    if (!dir) return EMPTY;
    try {
      const dirMtime = fs.statSync(dir).mtimeMs;
      const appInfo = bundleAssets(dir) && path.resolve(dir, '../../../../../Info.plist');
      const appInfoStat = appInfo && fs.statSync(appInfo, { throwIfNoEntry: false });
      const appInfoStamp = appInfoStat ? [appInfoStat.mtimeMs, appInfoStat.size] : null;
      if (directoryStamp?.dir !== dir || directoryStamp.mtime !== dirMtime || !fingerprint) {
        roots = fs.readdirSync(dir).filter(name => ROOT_PATTERN.test(name)).sort();
        directoryStamp = { dir, mtime: dirMtime };
      }
      if (appStamp !== JSON.stringify(appInfoStamp)) {
        appStamp = JSON.stringify(appInfoStamp);
        appVersion = appInfoStat?.size <= MAX_IMAGE
          ? fs.readFileSync(appInfo, 'utf8').match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]*)<\/string>/)?.[1] || ''
          : '';
      }
      const describe = (file) => file ? [file.resolved, file.stat.mtimeMs, file.stat.size] : null;
      const fingerprintOf = (files) => JSON.stringify([
        dir, appVersion, appInfoStamp,
        roots, files.map(({ name, exts, limit }) => [name, describe(localFile(dir, name, exts, limit))]),
      ]);
      if (fingerprint && fingerprint === fingerprintOf(dependencies)) return cached;
      const reads = new Map();
      function read(name, exts, limit) {
        if (!name) return null;
        const key = name + ':' + limit;
        if (!reads.has(key)) {
          const file = localFile(dir, name, exts, limit);
          let content = null;
          if (file) {
            let fd;
            try {
              fd = fs.openSync(file.resolved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
              const stat = fs.fstatSync(fd);
              if (stat.isFile() && stat.size <= limit) {
                const bytes = Buffer.alloc(stat.size + 1);
                const size = fs.readSync(fd, bytes);
                if (size === stat.size) content = bytes.subarray(0, size);
              }
            } catch {
              // A host update can replace these files while the worker is collecting.
            } finally {
              if (fd !== undefined) fs.closeSync(fd);
            }
          }
          reads.set(key, { name, exts, limit, content });
        }
        return reads.get(key).content;
      }
      const result = parseAssets(roots,
        name => {
          const bytes = read(name, ['.png', '.webp', '.svg'], MAX_IMAGE);
          const extension = path.extname(name);
          return bytes ? image(extension === '.svg' ? 'svg+xml' : extension.slice(1), bytes) : null;
        },
        name => read(name, ['.js'], MAX_SOURCE)?.toString('utf8'));
      dependencies = [...reads.values()].map(({ name, exts, limit }) => ({ name, exts, limit }));
      fingerprint = fingerprintOf(dependencies);
      const version = createHash('sha256').update(fingerprint).digest('hex').slice(0, 24);
      cached = { ok: true, version, ...result };
      return cached;
    } catch {
      fingerprint = '';
      return EMPTY;
    }
  };
}
