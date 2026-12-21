const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'' };

export function unescapeXml(text: string): string {
  return text.replace(/&(?:#x([\da-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (_match, hex, dec, name) => {
    if (name) {
      return ENTITIES[name.toLowerCase()];
    }
    return String.fromCodePoint(Number.parseInt(hex ?? dec, hex ? 16 : 10));
  });
}

export function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, char => `&${Object.keys(ENTITIES).find(name => ENTITIES[name] === char)};`);
}

/** Text of the first `name` element, with or without a namespace prefix. */
export function tag(xml: string, name: string): string | undefined {
  const match = new RegExp(`<(?:[\\w-]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>`).exec(xml);
  return match ? match[1].trim() : undefined;
}
