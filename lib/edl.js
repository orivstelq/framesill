import { createHash } from 'node:crypto';
import { MAX_SOURCES, parseEdit, requireMedia } from './timeline.js';

// Version 2 binds the same picture and normalized clock evidence as relink.
// Array order and compact UTF-8 JSON are part of the file format.
export function sourceFingerprint({ width, height, ledger, hashes }) {
  const evidence = [width, height, ledger.originUs, ledger.starts, ledger.end, hashes];
  return createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
}

export function portableEdit(edit, assets) {
  const { clips, captions } = parseEdit(edit, assets);
  const ids = [...new Set([...clips, ...captions].map(range => range.asset))];
  const sources = ids.map(id => sourceFingerprint(assets.get(id)));
  // Combining two identical sources would apply each one's captions to both.
  requireMedia(new Set(sources).size === sources.length,
    'Two edited sources have identical picture and timing. Save a local EDL to keep them separate.');
  const reference = range => ({ ...range, asset: ids.indexOf(range.asset) });
  return { version: 2, sources, clips: clips.map(reference), captions: captions.map(reference) };
}

export function importEdit(raw, assets) {
  if (raw?.version === 1) return parseEdit(raw, assets);
  requireMedia(raw?.version === 2, 'Use a version 1 or 2 Framesill EDL.');
  const { sources, clips, captions } = raw;
  requireMedia(Array.isArray(sources) && sources.length <= MAX_SOURCES &&
    sources.every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)) &&
    new Set(sources).size === sources.length, 'Invalid or duplicate portable EDL source fingerprints.');
  requireMedia(Array.isArray(clips) && Array.isArray(captions), 'Portable EDL needs cut and caption lists.');
  requireMedia(Object.keys(raw).every(key => ['version', 'sources', 'clips', 'captions'].includes(key)),
    'Unexpected fields in portable EDL.');

  const local = Map.groupBy(assets.values(), sourceFingerprint);
  const ids = sources.map((hash, index) => {
    const matches = local.get(hash);
    const label = 'EDL source ' + (index + 1) + ' (' + hash.slice(0, 12) + ')';
    requireMedia(matches, label + ' is missing. Import the matching video first.');
    requireMedia(matches.length === 1, label + ' is ambiguous. Multiple workspace sources match.');
    return matches[0].id;
  });

  const used = new Set();
  function remap(range, fields) {
    const index = range?.asset;
    requireMedia(Number.isInteger(index) && index >= 0 && index < ids.length, 'Invalid portable EDL source reference.');
    requireMedia(Object.keys(range).every(key => fields.includes(key)), 'Unexpected fields in portable EDL range.');
    used.add(index);
    return { ...range, asset: ids[index] };
  }
  const edit = {
    version: 1,
    clips: clips.map(clip => remap(clip, ['asset', 'start', 'end'])),
    captions: captions.map(cue => remap(cue, ['asset', 'start', 'end', 'text'])),
  };
  requireMedia(used.size === sources.length, 'Portable EDL contains unused source fingerprints.');
  return parseEdit(edit, assets);
}
