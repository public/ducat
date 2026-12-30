// A private, iterative XML reader. It validates the entire input before a statement is read.
export interface XmlElement {
  name: string;
  ns: string;
  attrs: Record<string, string>;
  children: XmlElement[];
  text: string;
}

interface Frame {
  raw: string;
  node: XmlElement;
  text: string[];
  bindings: string[];
}

interface Namespace {
  uri: string;
}
const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';
const XMLNS_NAMESPACE = 'http://www.w3.org/2000/xmlns/';

class XmlFault {
  constructor(
    readonly reason: string,
    readonly offset = -1,
  ) {}
}
const fail = (reason = 'malformed XML', offset = -1): never => {
  throw new XmlFault(reason, offset);
};
const space = (char: string): boolean => char === ' ' || char === '\n' || char === '\t';
const nameCharacter = (char: string): boolean =>
  char !== '' && !space(char) && !`<>/=&"'`.includes(char);
const valid = (point: number): boolean =>
  point === 9 ||
  point === 10 ||
  point === 13 ||
  (point >= 32 && point <= 0xd7ff) ||
  (point >= 0xe000 && point <= 0xfffd) ||
  (point >= 0x10000 && point <= 0x10ffff);

function decode(source: string, origin: number): string {
  const parts: string[] = [];
  let start = 0;
  for (;;) {
    const at = source.indexOf('&', start);
    if (at < 0) {
      parts.push(source.slice(start));
      break;
    }
    parts.push(source.slice(start, at));
    const end = source.indexOf(';', at + 1);
    if (end < 0) {
      fail('unclosed entity reference', origin + at);
    }
    const ref = source.slice(at + 1, end);
    const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    if (Object.hasOwn(entities, ref)) {
      parts.push(entities[ref]!);
    } else if (ref.startsWith('#')) {
      const hex = ref[1] === 'x';
      const digits = ref.slice(hex ? 2 : 1);
      if (!(hex ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/).test(digits)) {
        fail('invalid character reference', origin + at);
      }
      const point = Number.parseInt(digits, hex ? 16 : 10);
      if (!valid(point)) {
        fail('forbidden character', origin + at);
      }
      parts.push(String.fromCodePoint(point));
    } else {
      fail('unknown entity', origin + at);
    }
    start = end + 1;
  }
  return parts.join('');
}

/** Parse XML without interpreting a DTD or expanding user-defined entities. */
export function readStatementXml(input: string): XmlElement {
  const source = input.replace(/\r\n?/g, '\n');
  let pos = 0;
  try {
    for (; pos < source.length; pos += 1) {
      const point = source.codePointAt(pos)!;
      if (!valid(point)) {
        fail('forbidden character');
      }
      if (point > 0xffff) {
        pos += 1;
      }
    }
    pos = source.charCodeAt(0) === 0xfeff ? 1 : 0;
    const stack: Frame[] = [];
    const noNamespace: Namespace = { uri: '' };
    const xmlNamespace: Namespace = { uri: XML_NAMESPACE };
    // Intern once per declaration: aliases share identity without rehashing a URI per attribute.
    const interned = new Map<string, Namespace>([
      ['', noNamespace],
      [XML_NAMESPACE, xmlNamespace],
    ]);
    const namespaces = new Map<string, Namespace[]>([['xml', [xmlNamespace]]]);
    let root: XmlElement | undefined;
    const skip = (): void => {
      while (pos < source.length && space(source[pos]!)) {
        pos += 1;
      }
    };
    const name = (): string => {
      const start = pos;
      while (nameCharacter(source[pos] ?? '') && !source.startsWith('?>', pos)) {
        pos += 1;
      }
      const value = source.slice(start, pos);
      if (!value) {
        fail();
      }
      const colon = value.indexOf(':');
      if (
        colon === 0 ||
        colon === value.length - 1 ||
        (colon >= 0 && value.indexOf(':', colon + 1) >= 0)
      ) {
        fail();
      }
      return value;
    };
    const split = (raw: string): [string, string] => {
      const at = raw.indexOf(':');
      return at < 0 ? ['', raw] : [raw.slice(0, at), raw.slice(at + 1)];
    };
    const uri = (prefix: string): Namespace => {
      const values = namespaces.get(prefix);
      if (prefix !== '' && !values?.length) {
        fail();
      }
      return values?.[values.length - 1] ?? noNamespace;
    };
    const close = (): void => {
      const frame = stack.pop()!;
      frame.node.text = frame.text.join('');
      for (const prefix of frame.bindings) {
        namespaces.get(prefix)!.pop();
      }
    };
    while (pos < source.length) {
      if (source[pos] !== '<') {
        const end = source.indexOf('<', pos);
        const chunk = source.slice(pos, end < 0 ? source.length : end);
        const delimiter = chunk.indexOf(']]>');
        if (delimiter >= 0) {
          fail('invalid text delimiter', pos + delimiter);
        }
        if (!stack.length && chunk.includes('&')) {
          fail();
        }
        const value = decode(chunk, pos);
        if (stack.length) {
          stack[stack.length - 1]!.text.push(value);
        } else {
          for (const char of value) {
            if (!space(char)) {
              fail();
            }
          }
        }
        pos = end < 0 ? source.length : end;
        continue;
      }
      if (source.startsWith('<!--', pos)) {
        const end = source.indexOf('-->', pos + 4);
        if (
          end < 0 ||
          (end > pos + 4 && source[end - 1] === '-') ||
          source.slice(pos + 4, end).includes('--')
        ) {
          fail('invalid comment');
        }
        pos = end + 3;
        continue;
      }
      if (source.startsWith('<![CDATA[', pos)) {
        if (!stack.length) {
          fail();
        }
        const end = source.indexOf(']]>', pos + 9);
        if (end < 0) {
          fail();
        }
        stack[stack.length - 1]!.text.push(source.slice(pos + 9, end));
        pos = end + 3;
        continue;
      }
      if (source.startsWith('<?', pos)) {
        const start = pos;
        pos += 2;
        const target = name();
        const end = source.indexOf('?>', pos);
        if (end < 0) {
          fail();
        }
        if (target.toLowerCase() === 'xml') {
          if (target !== 'xml' || start !== (source.charCodeAt(0) === 0xfeff ? 1 : 0)) {
            fail('invalid XML declaration');
          }
          let phase = 0;
          while (pos < end) {
            const before = pos;
            skip();
            if (pos === end) {
              break;
            }
            if (pos === before) {
              fail('invalid XML declaration');
            }
            const key = name();
            skip();
            if (source[pos++] !== '=') {
              fail('invalid XML declaration');
            }
            skip();
            const quote = source[pos++];
            if (quote !== '"' && quote !== "'") {
              fail('invalid XML declaration');
            }
            const valueEnd = source.indexOf(quote!, pos);
            if (valueEnd < 0 || valueEnd >= end) {
              fail('invalid XML declaration');
            }
            const value = source.slice(pos, valueEnd);
            pos = valueEnd + 1;
            if (key === 'version' && phase === 0 && value === '1.0') {
              phase = 1;
            } else if (
              key === 'encoding' &&
              phase === 1 &&
              /^[A-Za-z][A-Za-z0-9._-]*$/.test(value)
            ) {
              phase = 2;
            } else if (
              key === 'standalone' &&
              (phase === 1 || phase === 2) &&
              (value === 'yes' || value === 'no')
            ) {
              phase = 3;
            } else {
              fail('invalid XML declaration');
            }
          }
          if (phase === 0) {
            fail('invalid XML declaration');
          }
        } else if (!space(source[pos] ?? '') && !source.startsWith('?>', pos)) {
          fail();
        }
        pos = end + 2;
        continue;
      }
      if (source.startsWith('<!', pos)) {
        fail(source.startsWith('<!DOCTYPE', pos) ? 'DOCTYPE is forbidden' : 'invalid declaration');
      }
      if (source.startsWith('</', pos)) {
        pos += 2;
        const raw = name();
        skip();
        if (source[pos] !== '>' || !stack.length || stack[stack.length - 1]!.raw !== raw) {
          fail('closing tag does not match');
        }
        pos += 1;
        close();
        continue;
      }
      pos += 1;
      const raw = name();
      const rawAttrs: [string, string][] = [];
      const seen = new Set<string>();
      let empty = false;
      for (;;) {
        const before = pos;
        skip();
        if (source.startsWith('/>', pos)) {
          empty = true;
          pos += 2;
          break;
        }
        if (source[pos] === '>') {
          pos += 1;
          break;
        }
        if (pos === before) {
          fail();
        }
        const key = name();
        if (seen.has(key)) {
          fail();
        }
        seen.add(key);
        skip();
        if (source[pos++] !== '=') {
          fail();
        }
        skip();
        const quote = source[pos++];
        if (quote !== '"' && quote !== "'") {
          fail();
        }
        const end = source.indexOf(quote!, pos);
        if (end < 0) {
          fail();
        }
        const value = source.slice(pos, end);
        if (value.includes('<')) {
          fail();
        }
        rawAttrs.push([key, decode(value, pos)]);
        pos = end + 1;
      }
      const bindings: string[] = [];
      for (const [key, value] of rawAttrs) {
        if (key === 'xmlns' || key.startsWith('xmlns:')) {
          const prefix = key === 'xmlns' ? '' : key.slice(6);
          if (
            prefix === 'xmlns' ||
            value === XMLNS_NAMESPACE ||
            (prefix === 'xml') !== (value === XML_NAMESPACE) ||
            (prefix !== '' && value === '')
          ) {
            fail('invalid namespace binding');
          }
          let namespace = interned.get(value);
          if (!namespace) {
            namespace = { uri: value };
            interned.set(value, namespace);
          }
          const values = namespaces.get(prefix) ?? [];
          values.push(namespace);
          namespaces.set(prefix, values);
          bindings.push(prefix);
        }
      }
      const [prefix, local] = split(raw);
      const node: XmlElement = {
        name: local,
        ns: uri(prefix).uri,
        attrs: Object.create(null) as Record<string, string>,
        children: [],
        text: '',
      };
      const expanded = new Map<Namespace, Set<string>>();
      for (const [key, value] of rawAttrs) {
        if (key === 'xmlns' || key.startsWith('xmlns:')) {
          node.attrs[key] = value;
          continue;
        }
        const [attrPrefix, attrName] = split(key);
        const attrNs = attrPrefix ? uri(attrPrefix) : noNamespace;
        const names = expanded.get(attrNs) ?? new Set<string>();
        if (names.has(attrName)) {
          fail();
        }
        names.add(attrName);
        expanded.set(attrNs, names);
        // A qualified name is kept whole, so it can't be taken for an unqualified one.
        node.attrs[attrNs === noNamespace ? attrName : key] = value;
      }
      if (stack.length) {
        stack[stack.length - 1]!.node.children.push(node);
      } else if (root) {
        fail();
      } else {
        root = node;
      }
      stack.push({ raw, node, text: [], bindings });
      if (empty) {
        close();
      }
    }
    if (stack.length || !root) {
      fail('unclosed or missing document');
    }
    return root!;
  } catch (error) {
    if (!(error instanceof XmlFault)) {
      throw error;
    }
    const at = error.offset < 0 ? Math.min(pos, source.length) : error.offset;
    let line = 1;
    for (let index = 0; index < at; index += 1) {
      if (source.charCodeAt(index) === 10) {
        line += 1;
      }
    }
    throw new SyntaxError(`Statement XML line ${line}: ${error.reason}`);
  }
}
