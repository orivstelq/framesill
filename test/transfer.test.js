import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openWorkspace } from '../lib/workspace.js';
import { fixtureTimes, makeFixture } from './fixtures.js';

async function render(store) {
  const { revision } = await store.render();
  async function read(name) {
    const { fd } = await store.openMedia('/export/' + revision + '/' + name);
    try { return await fd.readFile('utf8'); }
    finally { await fd.close(); }
  }
  const report = JSON.parse(await read('verification.json'));
  assert.equal(report.verified, true);
  return { report, vtt: await read('captions.vtt') };
}

test('portable EDL transfers a verified edit between workspaces with reversed source IDs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'framesill-transfer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const original = join(dir, 'original.mp4');
  const shifted = join(dir, 'shifted.mp4');
  await makeFixture(original);
  await makeFixture(shifted, fixtureTimes.map((pts, i) => i === 2 ? pts + 3000 : pts));
  const wrapper = join(dir, 'wrapper.mp4');
  // An empty MP4 free box changes the file digest without changing the decoded evidence.
  await writeFile(wrapper, Buffer.concat([await readFile(original), Buffer.from([0, 0, 0, 8, 102, 114, 101, 101])]));

  const a = await openWorkspace(join(dir, 'a'));
  const b = await openWorkspace(join(dir, 'b'));
  try {
    await a.importAsset(createReadStream(original), 'Original.mp4');
    await a.importAsset(createReadStream(shifted), 'Shifted.mp4');
    const local = {
      version: 1,
      clips: [{ asset: 'source-1', start: 4, end: 7 }, { asset: 'source-2', start: 1, end: 3 }],
      captions: [
        { asset: 'source-1', start: 0, end: 6, text: 'First camera' },
        { asset: 'source-2', start: 2, end: 7, text: 'Second camera' },
      ],
    };
    await a.setEdit(local, a.view().revision);
    const revision = a.view().revision;
    assert.throws(() => a.exportEDL(revision - 1), /workspace changed/);
    const edl = JSON.parse(JSON.stringify(a.exportEDL(revision)));
    assert.equal(a.view().revision, revision);
    const first = await render(a);
    assert.deepEqual(first.report.outputPTS, [0, 70_000, 100_000, 160_000, 224_000]);
    assert.equal(first.report.durationUs, 241_000);
    assert.equal(first.vtt, 'WEBVTT\n\n1\n00:00:00.000 --> 00:00:00.100\nFirst camera\n\n' +
      '2\n00:00:00.224 --> 00:00:00.241\nSecond camera\n');

    await b.importAsset(createReadStream(shifted), 'Original.mp4');
    const prior = { version: 1, clips: [{ asset: 'source-1', start: 0, end: 1 }], captions: [] };
    await b.setEdit(prior, b.view().revision);
    async function reject(edit, reason, revision = b.view().revision) {
      const before = structuredClone(b.view());
      const path = join(dir, 'b', 'workspace.json');
      const bytes = await readFile(path);
      await assert.rejects(b.setEdit(edit, revision), reason);
      assert.deepEqual(b.view(), before);
      assert.deepEqual(await readFile(path), bytes);
    }
    await reject(edl, /source 1 .*missing/);
    await b.importAsset(createReadStream(wrapper), 'Renamed.mp4');
    await reject(edl, /workspace changed/, b.view().revision - 1);
    await reject({ ...edl, clips: [edl.clips[0], { ...edl.clips[1], end: 8 }] }, /exclusive end/);
    await reject({ ...edl, captions: [edl.captions[0], { ...edl.captions[1], start: -1 }] }, /exclusive end/);
    await reject({ ...edl, captions: [{ ...edl.captions[0], text: 'a\n\nb' }] }, /blank lines/);
    await reject({ ...edl, sources: [] }, /source reference/);
    await reject({ ...prior, clips: [{ ...prior.clips[0], asset: 'source-3' }] }, /unknown source/);

    const before = b.view().revision;
    const loaded = await b.setEdit(edl, before);
    assert.equal(loaded.revision, before + 1);
    assert.equal(loaded.edit.version, 1);
    assert.deepEqual(loaded.edit.clips.map(clip => clip.asset), ['source-2', 'source-1']);
    assert.deepEqual(loaded.edit.captions.map(cue => cue.asset), ['source-2', 'source-1']);
    assert.deepEqual(b.exportEDL(loaded.revision), edl);
    const second = await render(b);
    assert.notEqual(first.report.originalInputs[0].sha256, second.report.originalInputs[0].sha256);
    for (const key of ['outputFrameSha256', 'outputPTS', 'originUs', 'durationUs', 'cues']) {
      assert.deepEqual(second.report[key], first.report[key], key);
    }
    assert.equal(second.vtt, first.vtt);

    await b.importAsset(createReadStream(original), 'Copy.mp4');
    await reject(edl, /ambiguous/);
    await b.setEdit(local, b.view().revision);
    assert.deepEqual(b.view().edit, local); // Version 1 still uses the literal workspace IDs.
  } finally {
    await a.close();
    await b.close();
  }
});
