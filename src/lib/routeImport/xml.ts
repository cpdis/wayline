/**
 * Minimal, tolerant streaming XML tokenizer used for GPX and TCX.
 *
 * Hand-written instead of DOMParser so the same code runs on the main thread, in a
 * Web Worker (no DOMParser there) and under Vitest's node environment. It is not a
 * validating parser: namespace prefixes are stripped and names are lower-cased, unknown
 * entities are left as-is, mismatched end tags are recovered from, and an unterminated
 * document stops cleanly with `truncated: true`. Work is linear in the input length.
 */

export interface SaxHandler {
  /** `name` is the local name, lower-cased; attribute names likewise. */
  open(name: string, attrs: Record<string, string>): void;
  /** `text` is the decoded character data directly inside the element (leaf text). */
  close(name: string, text: string): void;
}

export interface SaxResult {
  truncated: boolean;
  /** Elements seen (open tags), useful to tell "not XML at all" from "XML without points". */
  elementCount: number;
}

/** Real GPX/TCX nest < 15 levels; the cap keeps end-tag recovery linear on hostile input. */
const MAX_DEPTH = 256;

const ATTR_RE = /([^\s=/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const ENTITY_RE = /&(#[xX][0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g;

export function localName(qname: string): string {
  const colon = qname.lastIndexOf(':');
  return (colon >= 0 ? qname.slice(colon + 1) : qname).toLowerCase();
}

export function decodeEntities(s: string): string {
  if (s.indexOf('&') < 0) return s;
  return s.replace(ENTITY_RE, (whole, ent: string) => {
    switch (ent) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        const code =
          ent[1] === 'x' || ent[1] === 'X'
            ? parseInt(ent.slice(2), 16)
            : parseInt(ent.slice(1), 10);
        if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return whole;
        try {
          return String.fromCodePoint(code);
        } catch {
          return whole;
        }
      }
    }
  });
}

export function saxParse(xml: string, handler: SaxHandler): SaxResult {
  const n = xml.length;
  const stack: string[] = [];
  let text = '';
  let i = 0;
  let elementCount = 0;
  let truncated = false;

  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) break; // trailing character data outside the root is ignored
    if (lt > i && stack.length > 0) text += decodeEntities(xml.slice(i, lt));

    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      if (end < 0) {
        truncated = true;
        break;
      }
      i = end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (end < 0) {
        truncated = true;
        break;
      }
      text += xml.slice(lt + 9, end);
      i = end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      if (end < 0) {
        truncated = true;
        break;
      }
      i = end + 2;
      continue;
    }
    if (xml.startsWith('<!', lt)) {
      // DOCTYPE or other declaration; may contain an internal subset in [...]
      let j = lt + 2;
      let depth = 0;
      for (; j < n; j++) {
        const c = xml.charCodeAt(j);
        if (c === 0x5b) depth++;
        else if (c === 0x5d) depth--;
        else if (c === 0x3e && depth <= 0) break;
      }
      if (j >= n) {
        truncated = true;
        break;
      }
      i = j + 1;
      continue;
    }

    // Ordinary start or end tag: find the closing '>' outside quoted attribute values.
    let j = lt + 1;
    let quote = 0;
    for (; j < n; j++) {
      const c = xml.charCodeAt(j);
      if (quote) {
        if (c === quote) quote = 0;
      } else if (c === 0x22 || c === 0x27) {
        quote = c;
      } else if (c === 0x3e) {
        break;
      }
    }
    if (j >= n) {
      truncated = true;
      break;
    }
    const raw = xml.slice(lt + 1, j);
    i = j + 1;

    if (raw.charCodeAt(0) === 0x2f) {
      // End tag
      const name = localName(raw.slice(1).trim());
      const idx = stack.lastIndexOf(name);
      if (idx < 0) continue; // stray end tag: ignore
      while (stack.length - 1 > idx) {
        const inner = stack.pop() as string;
        handler.close(inner, '');
      }
      stack.pop();
      handler.close(name, text);
      text = '';
      continue;
    }

    const selfClosing = raw.charCodeAt(raw.length - 1) === 0x2f;
    const body = selfClosing ? raw.slice(0, -1) : raw;
    const m = /^\s*([^\s/>]+)/.exec(body);
    if (!m || !m[1]) continue;
    const name = localName(m[1]);
    const attrs: Record<string, string> = {};
    const rest = body.slice(m[0].length);
    if (rest.length > 0) {
      ATTR_RE.lastIndex = 0;
      let a: RegExpExecArray | null;
      while ((a = ATTR_RE.exec(rest)) !== null) {
        const key = a[1];
        if (!key) continue;
        attrs[localName(key)] = decodeEntities(a[2] ?? a[3] ?? '');
      }
    }
    elementCount++;
    text = '';
    handler.open(name, attrs);
    if (selfClosing) {
      handler.close(name, '');
    } else {
      if (stack.length >= MAX_DEPTH) {
        truncated = true;
        break;
      }
      stack.push(name);
    }
  }

  if (stack.length > 0) truncated = true;
  return { truncated, elementCount };
}

/**
 * Decodes XML bytes to a string, honouring a BOM (UTF-8 / UTF-16 LE / BE), BOM-less
 * UTF-16 and a Latin-1 / Windows-1252 encoding declaration. Defaults to UTF-8.
 */
export function decodeXmlBytes(bytes: Uint8Array): string {
  const b0 = bytes[0];
  const b1 = bytes[1];
  const b2 = bytes[2];
  if (b0 === 0xef && b1 === 0xbb && b2 === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  if (b0 === 0xff && b1 === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (b0 === 0xfe && b1 === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  if (b0 === 0x3c && b1 === 0x00) return new TextDecoder('utf-16le').decode(bytes);
  if (b0 === 0x00 && b1 === 0x3c) return new TextDecoder('utf-16be').decode(bytes);

  let head = '';
  const headLen = Math.min(bytes.length, 256);
  for (let k = 0; k < headLen; k++) head += String.fromCharCode(bytes[k] ?? 0);
  const enc = /encoding\s*=\s*["']([A-Za-z0-9._-]+)["']/.exec(head)?.[1]?.toLowerCase();
  if (enc && /^(iso-8859-1|latin-?1|windows-1252|cp1252|us-ascii|ascii)$/.test(enc)) {
    try {
      return new TextDecoder('windows-1252').decode(bytes);
    } catch {
      // fall through to UTF-8
    }
  }
  return new TextDecoder('utf-8').decode(bytes);
}
