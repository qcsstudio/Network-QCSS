import assert from 'node:assert/strict';
const site = "https://www.qcsstudio.com";
export function validatePayload(expected, contentType, bytes) {
  const mime = contentType.split(';', 1)[0].trim().toLowerCase();
  assert.ok(bytes.length > 0 && bytes.length <= 25 * 1024 * 1024, expected.path);
  if (expected.kind.endsWith('-image')) {
    const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const webp = bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP';
    const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    assert.ok((mime === 'image/png' && png) || (mime === 'image/webp' && webp) || (mime === 'image/jpeg' && jpeg), `Image bytes do not match ${mime}: ${expected.path}`);
    return;
  }

  const content = bytes.toString('utf8');
  if (expected.kind === 'rss') {
    assert.equal(mime, 'application/rss+xml');
    assert.doesNotMatch(content, /<!\s*(?:DOCTYPE|ENTITY)\b/i);
    assert.match(content, /<rss\b[^>]*>[\s\S]*<channel\b[^>]*>[\s\S]*<item\b[^>]*>[\s\S]*<\/channel>\s*<\/rss>\s*$/i);
  } else {
    assert.equal(mime, 'text/html');
    assert.match(content, /<html\b/i);
    const canonicals = [...content.matchAll(/<link\b[^>]*>/gi)].map(([tag]) => tag)
      .filter(tag => /\brel=["']canonical["']/i.test(tag))
      .map(tag => tag.match(/\bhref=["']([^"']+)["']/i)?.[1]);
    assert.equal(canonicals.length, 1, `${expected.path} canonical count`);
    assert.equal(canonicals[0], site + expected.path, `${expected.path} canonical mismatch`);
  }
}

