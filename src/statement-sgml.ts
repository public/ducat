// A private, iterative reader for the header and body of OFX 1.x SGML. It needs no list of tags:
// a start tag followed by text is a scalar, and every other element must have its end tag.

/** An element of the body; `text` is trimmed and empty for an element with children. */
export interface SgmlElement {
  name: string;
  children: SgmlElement[];
  text: string;
}

export const space = (char: string | undefined): boolean =>
  char === ' ' || char === '\t' || char === '\n' || char === '\r';

// Messages name a physical line and a fixed reason, never anything read from the file.
function fail(source: string, offset: number, reason: string): never {
  let line = 1;
  for (let at = source.indexOf('\n'); at >= 0 && at < offset; at = source.indexOf('\n', at + 1)) {
    line += 1;
  }
  throw new SyntaxError(`OFX line ${line}: ${reason}`);
}

const REQUIRED: readonly (readonly [string, RegExp])[] = [
  ['OFXHEADER', /^100$/],
  ['DATA', /^OFXSGML$/],
  ['VERSION', /^1\d\d$/],
  ['SECURITY', /^NONE$/],
  ['COMPRESSION', /^NONE$/],
];

/** Check the `KEY:VALUE` lines up to the blank line and return the offset of the body. */
function header(source: string): number {
  const values = new Map<string, string>();
  let pos = 0;
  for (;;) {
    const end = source.indexOf('\n', pos);
    if (end < 0) {
      fail(source, pos, 'header has no blank line after it');
    }
    const line = source.slice(pos, source[end - 1] === '\r' ? end - 1 : end);
    if (line === '') {
      pos = end + 1;
      break;
    }
    const match = /^([A-Za-z][A-Za-z0-9._-]*):([\x20-\x7e]*)$/.exec(line);
    if (!match) {
      fail(source, pos, 'invalid header line');
    }
    if (values.has(match[1]!)) {
      fail(source, pos, 'repeated header');
    }
    values.set(match[1]!, match[2]!);
    pos = end + 1;
  }
  for (const [key, pattern] of REQUIRED) {
    if (!pattern.test(values.get(key) ?? '')) {
      fail(source, 0, `missing or unsupported ${key} header`);
    }
  }
  return pos;
}

/** Trim the four XML space characters. */
export function trim(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && space(value[start])) {
    start += 1;
  }
  while (end > start && space(value[end - 1])) {
    end -= 1;
  }
  return value.slice(start, end);
}

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>' };

/** Read a header and one root element from `source`, which has no byte order mark. */
export function readOfxSgml(source: string): SgmlElement {
  let pos = header(source);
  const tag = /<(\/?)([A-Z][A-Z0-9._]*)>/y;
  const tagAt = (at: number): RegExpExecArray => {
    tag.lastIndex = at;
    return tag.exec(source) ?? fail(source, at, 'unsupported markup');
  };
  const skip = (): void => {
    while (space(source[pos])) {
      pos += 1;
    }
  };
  const stack: SgmlElement[] = [];
  let root: SgmlElement | undefined;
  for (;;) {
    skip();
    if (pos === source.length) {
      break;
    }
    if (source[pos] !== '<') {
      fail(source, pos, 'unexpected text');
    }
    const [whole, slash, name] = tagAt(pos);
    if (slash) {
      if (stack.pop()?.name !== name) {
        fail(source, pos, 'end tag does not match');
      }
      pos += whole.length;
      continue;
    }
    if (root && !stack.length) {
      fail(source, pos, 'more than one root element');
    }
    const node: SgmlElement = { name: name!, children: [], text: '' };
    if (stack.length) {
      stack[stack.length - 1]!.children.push(node);
    } else {
      root = node;
    }
    pos += whole.length;
    const next = source.indexOf('<', pos);
    const end = next < 0 ? source.length : next;
    const value = trim(source.slice(pos, end));
    pos = end;
    if (value) {
      if (!stack.length) {
        fail(source, pos, 'unexpected text');
      }
      node.text = value
        .replace(/\r\n?/g, '\n')
        .replace(/&(?:amp|lt|gt);/g, (entity) => ENTITIES[entity]!);
      if (source.startsWith(`</${node.name}>`, pos)) {
        pos += node.name.length + 3;
      }
      continue;
    }
    if (pos === source.length) {
      fail(source, pos, 'unclosed element');
    }
    const [following, closing, other] = tagAt(pos);
    if (!closing) {
      stack.push(node);
    } else if (other === node.name) {
      pos += following.length;
    } else {
      fail(source, pos, 'empty element without its end tag');
    }
  }
  if (!root || stack.length) {
    fail(source, pos, 'unclosed or missing document');
  }
  return root;
}
