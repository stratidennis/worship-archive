import { readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { DOMParser } from '@xmldom/xmldom';
import JSZip from 'jszip';

const OPEN_XML = new Set(['.pptx', '.pptm', '.ppsx', '.ppsm', '.potx', '.potm']);
const OPEN_DOCUMENT = new Set(['.odp', '.otp', '.fodp', '.sxi']);
const DRAWING_NAMESPACES = [
  'http://schemas.openxmlformats.org/drawingml/2006/main',
  'http://purl.oclc.org/ooxml/drawingml/main',
];
const DOCUMENT_NAMESPACES = [
  'urn:oasis:names:tc:opendocument:xmlns:text:1.0',
  'http://openoffice.org/2000/text',
];
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_XML_BYTES = 512 * 1024;
const MAX_TEXT_CHARS = 24_000;
const CACHE_LIMIT = 2000;

const cache = new Map<string, { fingerprint: string; text: string[] }>();

function paragraphs(xml: string, openXml: boolean): string[] {
  // Presentation text needs no declarations or external entities.
  if (!xml || /<!DOCTYPE/i.test(xml)) return [];
  let valid = true;
  const document = new DOMParser({
    errorHandler: () => {
      valid = false;
    },
  }).parseFromString(xml, 'application/xml');
  if (!valid) return [];
  const namespaces = openXml ? DRAWING_NAMESPACES : DOCUMENT_NAMESPACES;
  return namespaces.flatMap((namespace) =>
    Array.from(document.getElementsByTagNameNS(namespace, 'p'), (paragraph) =>
      openXml
        ? Array.from(
            paragraph.getElementsByTagNameNS(namespace, 't'),
            (run) => run.textContent,
          ).join('')
        : (paragraph.textContent ?? ''),
    ),
  );
}

function readSlideXml(entry: JSZip.JSZipObject): Promise<string> {
  return new Promise((resolve, reject) => {
    const input = entry.nodeStream();
    const chunks: Buffer[] = [];
    let size = 0;
    input.on('data', (bytes: Buffer) => {
      size += bytes.length;
      if (size > MAX_XML_BYTES) {
        input.pause();
        resolve('');
        return;
      }
      chunks.push(bytes);
    });
    input.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    input.once('error', reject);
  });
}

async function slideText(file: Buffer, ext: string): Promise<string[]> {
  const openXml = OPEN_XML.has(ext);
  if (ext === '.fodp') {
    return file.length <= MAX_XML_BYTES ? paragraphs(file.toString('utf8'), false) : [];
  }
  const zip = await JSZip.loadAsync(file);
  const entries = openXml
    ? zip
        .file(/^ppt\/slides\/slide\d+\.xml$/)
        .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))
        .slice(0, 60)
    : [zip.file('content.xml')].filter((entry) => entry !== null);
  const texts: string[] = [];
  let remaining = MAX_TEXT_CHARS;
  for (const entry of entries) {
    const xml = await readSlideXml(entry);
    // Keep a slide together so a lyric that wraps across two paragraphs can match.
    const text = paragraphs(xml, openXml).join(' ').trim();
    if (text) texts.push(text.slice(0, remaining));
    remaining -= text.length;
    if (remaining <= 0) break;
  }
  return texts;
}

/** Read supported deck formats on demand. A corrupt or offline file still has its filename. */
export async function readPresentationText(path: string): Promise<string[]> {
  const ext = extname(path).toLowerCase();
  if (!OPEN_XML.has(ext) && !OPEN_DOCUMENT.has(ext)) return [];
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return [];
    const fingerprint = `${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
    const previous = cache.get(path);
    if (previous?.fingerprint === fingerprint) return previous.text;
    const text = await slideText(await readFile(path), ext).catch(() => []);
    cache.delete(path);
    cache.set(path, { fingerprint, text });
    if (cache.size > CACHE_LIMIT) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    return text;
  } catch {
    return [];
  }
}
