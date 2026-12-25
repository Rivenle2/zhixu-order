const ESCAPE = /\\(?:u\{([\da-f]{1,6})\}|u([\da-f]{4})|x([\da-f]{2}))/gi;

function decodeEscapes(text) {
  return text.replace(ESCAPE, (raw, braced, short, byte) => {
    const point = Number.parseInt(braced ?? short ?? byte, 16);
    return point <= 0x10ffff ? String.fromCodePoint(point) : raw;
  });
}

// Keep the source line number, and never echo any matched secret.
export function assertCleanReleaseText(filename, content, forbidden) {
  const lines = content.split(/\r\n?|\n/);
  const matches = value => {
    forbidden.lastIndex = 0;
    return forbidden.test(value);
  };
  for (const [index, line] of lines.entries()) {
    let value = line;
    while (true) {
      if (matches(value)) throw new Error(`发行包检测到禁用内容：${filename}:${index + 1}`);
      const decoded = decodeEscapes(value);
      if (decoded === value) break;
      value = decoded;
    }
  }
}
