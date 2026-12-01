// Plain text from a .docx sample letter (2026-12-01): the paragraphs of word/document.xml, one per line, read
// with the zip reader the backups use. No formatting is kept; a sample letter only needs its words.
import { readZip } from '../zip.mjs';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name) => {
    if (name[0] === '#') return String.fromCodePoint(name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1)));
    return ENTITIES[name.toLowerCase()] ?? match;
  });
}

export async function docxText(buffer) {
  const entry = (await readZip(buffer)).find(item => item.name === 'word/document.xml');
  if (!entry) throw new Error('the file has no word/document.xml; it may not be a Word document');
  const xml = entry.data.toString('utf8');
  const paragraphs = [];
  for (const [paragraph] of xml.matchAll(/<w:p(?:\s[^>]*)?\/>|<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g)) {
    let text = '';
    for (const [token, inner] of paragraph.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\/>|<w:(?:br|cr)\/>/g)) {
      text += inner !== undefined ? decode(inner) : token === '<w:tab/>' ? '\t' : '\n';
    }
    paragraphs.push(text.trimEnd());
  }
  return paragraphs.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
