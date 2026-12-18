import assert from 'node:assert/strict';
import test from 'node:test';
import { importEdit, portableEdit, sourceFingerprint } from '../lib/edl.js';
import { MediaError } from '../lib/timeline.js';

const source = {
  id: 'source-1', width: 160, height: 90, name: '/private/video.mp4',
  ledger: { originUs: 1000, starts: [0, 40_000], end: 80_000 },
  hashes: ['a'.repeat(64), 'b'.repeat(64)],
};
const other = { ...source, id: 'source-2', hashes: [...source.hashes].reverse() };
const assets = (...rows) => new Map(rows.map(row => [row.id, row]));
const clip = { asset: source.id, start: 0, end: 1 };
const edit = { version: 1, clips: [clip], captions: [] };
const portable = portableEdit(edit, assets(source));

test('v2 fingerprint binds all relink evidence, including frames outside the cut', () => {
  assert.equal(sourceFingerprint(source), 'ce2c16963db0c591fe934be9c638d62bcde40fbdb452b33c5ac61e6a8b26a8e0');
  const equivalent = { ...source, name: 'different.mov', fileSha256: 'different', codec: 'ffv1',
    ledger: { ...source.ledger, timeBase: '1/1000', rawPTS: ['1', '41'] } };
  assert.deepEqual(importEdit(portable, assets(equivalent)), edit);
  for (const change of [
    { width: 162 }, { height: 92 }, { hashes: [source.hashes[0], 'c'.repeat(64)] },
    { ledger: { ...source.ledger, originUs: 1001 } },
    { ledger: { ...source.ledger, starts: [0, 40_001] } },
    { ledger: { ...source.ledger, end: 80_001 } },
    { ledger: { ...source.ledger, starts: [0] }, hashes: source.hashes.slice(0, 1) },
  ]) {
    assert.throws(() => importEdit(portable, assets({ ...source, ...change })), /missing/);
  }
});

test('only referenced sources travel, including sources used exclusively by captions', () => {
  const cue = { ...clip, asset: other.id, text: 'Off timeline' };
  const local = { ...edit, clips: [clip, clip], captions: [cue] };
  const unused = { ...source, id: 'source-3' };
  const edl = portableEdit(local, assets(source, other, unused));
  assert.deepEqual(edl, {
    version: 2, sources: [sourceFingerprint(source), sourceFingerprint(other)],
    clips: [{ asset: 0, start: 0, end: 1 }, { asset: 0, start: 0, end: 1 }],
    captions: [{ asset: 1, start: 0, end: 1, text: 'Off timeline' }],
  });
  assert.throws(() => importEdit(edl, assets(source)), /source 2 .*missing/);
  const renamed = { ...other, id: 'source-3', link: null };
  assert.deepEqual(importEdit(edl, assets(renamed, source)), { ...local, captions: [{ ...cue, asset: renamed.id }] });
  assert.throws(() => portableEdit(local, assets(source, { ...other, hashes: source.hashes })), /identical/);
});

test('malformed portable manifests cannot fall back to workspace IDs', () => {
  const [hash] = portable.sources;
  const local = assets(source, other);
  for (const invalid of [
    { version: 3 }, { version: '2' }, { sources: null }, { sources: {} }, { sources: [null] },
    { sources: [hash.toUpperCase()] }, { sources: [hash.slice(1)] }, { sources: [hash, hash] },
    { sources: [hash, sourceFingerprint(other)] }, { sources: Array.from({ length: 7 }, (_, i) => String(i).repeat(64)) },
    { path: '/video' }, { clips: [{ ...portable.clips[0], filename: 'file.mp4' }] },
    { clips: null }, { captions: {} }, { clips: [null] }, { clips: [clip] }, { captions: [{ asset: 1 }] },
    ...[-1, 0.5, '0', null, [], {}].map(asset => ({ clips: [{ ...clip, asset }] })),
  ]) {
    assert.throws(() => importEdit({ ...portable, ...invalid }, local), MediaError);
  }
});

test('remapped edits obey picture, clip, caption, frame and duration limits', () => {
  const wider = { ...other, width: 162 };
  const local = assets(source, wider);
  const [range] = portable.clips;
  const mixed = { ...portable, sources: [...portable.sources, sourceFingerprint(wider)], clips: [range, { ...range, asset: 1 }] };
  assert.throws(() => importEdit(mixed, local), /dimensions/);
  assert.throws(() => importEdit({ ...portable, clips: Array(49).fill(range) }, local), /clip or caption limit/);
  assert.throws(() => importEdit({ ...portable, captions: Array(121).fill({ ...range, text: 'cue' }) }, local), /clip or caption limit/);
  const long = { ...source, ledger: { originUs: 0, starts: Array.from({ length: 1000 }, (_, i) => i * 60_000), end: 60_000_000 },
    hashes: Array(1000).fill(source.hashes[0]) };
  const repeat = end => ({ ...portable, sources: [sourceFingerprint(long)], clips: Array(3).fill({ ...range, end }) });
  assert.throws(() => importEdit(repeat(1000), assets(long)), /output frame limit/);
  assert.throws(() => importEdit(repeat(800), assets(long)), /120-second/);
});
