import { constants, createReadStream } from 'node:fs';
import { lstat, mkdir, open, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { importEdit, portableEdit } from './edl.js';
import { command, fileDigest, inspectPicture, makeProxy, renderPicture } from './ffmpeg.js';
import { compareEvidence, compose, MAX_SOURCES, MAX_SOURCE_BYTES, parseEdit, requireMedia, verifyCaptions, writeCaptions } from './timeline.js';

const formatVersion = 1;
const editEmpty = () => ({ version: 1, clips: [], captions: [] });
const validatedSlots = new Set(Array.from({ length: MAX_SOURCES }, (_, index) => 'source-' + (index + 1)));

async function isRealDirectory(path) {
  try {
    requireMedia((await lstat(path)).isDirectory(), 'Use a real directory for the Framesill workspace.');
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function syncDirectory(path) {
  const fd = await open(path, 'r');
  try { await fd.sync(); }
  finally { await fd.close(); }
}

async function readJSON(path, limit) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = await fd.stat();
    requireMedia(file.isFile() && file.size <= limit, 'Workspace data exceeds its supported size.');
    return JSON.parse(await fd.readFile({ encoding: 'utf8' }));
  } finally { await fd.close(); }
}

async function atomicJSON(path, data) {
  const temporary = path + '.pending';
  const fd = await open(temporary, 'wx', 0o600);
  try {
    try {
      await fd.writeFile(JSON.stringify(data) + '\n');
      await fd.sync();
    } finally { await fd.close(); }
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

async function copyBody(body, path, length) {
  requireMedia(!length || Number(length) <= MAX_SOURCE_BYTES, 'Upload exceeds the 32 MiB source limit.');
  const out = await open(path, 'wx', 0o600);
  try {
    let seen = 0;
    for await (const chunk of body) {
      seen += chunk.length;
      requireMedia(seen <= MAX_SOURCE_BYTES, 'Upload exceeds the 32 MiB source limit.');
      await out.writeFile(chunk);
    }
    requireMedia(seen > 0, 'Choose a video file.');
    await out.sync();
  } finally { await out.close(); }
}

function cleanName(name) {
  const safe = String(name ?? '').split(/[\/\\]/).at(-1).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 105);
  return safe || 'Untitled video';
}

const initial = () => ({ version: formatVersion, revision: 0, assets: [], edit: editEmpty(), export: null });

export async function openWorkspace(selected) {
  const root = resolve(selected);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await isRealDirectory(root);
  const lock = join(root, '.server.lock');
  const owner = await open(lock, 'wx', 0o600).catch(error => {
    if (error.code === 'EEXIST') throw new Error('Workspace already has a server lock. See interrupted-session recovery in the README.');
    throw error;
  });
  const work = join(root, '.work');
  const statePath = join(root, 'workspace.json');
  let state;
  try {
    await owner.writeFile(String(process.pid) + '\n');
    await owner.close();
    requireMedia(!await isRealDirectory(work), 'Workspace has an unfinished media operation. See interrupted-session recovery in the README.');
    state = await readJSON(statePath, 4 * 1024 * 1024).catch(error => {
      if (error.code === 'ENOENT') return initial();
      throw error;
    });
    requireMedia(state.version === formatVersion && Array.isArray(state.assets) && state.assets.length <= MAX_SOURCES &&
      state.assets.every(asset => validatedSlots.has(asset.id)), 'Unsupported workspace version or source layout.');
  } catch (error) {
    await owner.close().catch(() => {});
    await unlink(lock);
    throw error;
  }

  let busy = false;
  let writeHalted = false;
  const byID = () => new Map(state.assets.map(asset => [asset.id, asset]));
  const assetDir = id => join(root, id);
  const original = (id, slot) => join(assetDir(id), slot === 1 ? 'original-alt' : 'original');
  const originalFor = asset => original(asset.id, asset.link.slot ?? 0);
  const proxy = id => join(assetDir(id), 'proxy.mp4');
  const exportPath = slot => join(root, 'render-' + slot);

  async function save(next) {
    const revised = { ...next, revision: state.revision + 1 };
    await atomicJSON(statePath, revised);
    try { await syncDirectory(root); }
    catch (error) {
      // Either revision could survive a crash. Keep both file slots intact.
      writeHalted = true;
      throw error;
    }
    state = revised;
  }

  function view() {
    return {
      revision: state.revision,
      busy,
      edit: state.edit,
      export: state.export ? { revision: state.export.revision, frames: state.export.frames,
        durationUs: state.export.durationUs, cues: state.export.cues, stale: state.export.revision !== state.revision } : null,
      assets: state.assets.map(asset => ({
        id: asset.id, name: asset.name, codec: asset.codec, width: asset.width, height: asset.height, audioTracks: asset.audioTracks,
        linked: Boolean(asset.link), relinked: asset.link?.sha256 !== asset.fileSha256 && Boolean(asset.link),
        starts: asset.ledger.starts, durationUs: asset.ledger.end, vfr: asset.ledger.vfr, timeBase: asset.ledger.timeBase,
      })),
    };
  }

  async function change(action, scratch = false) {
    requireMedia(!writeHalted, 'Workspace state could not be synced. Restart the server before making changes.');
    requireMedia(!busy, 'Another workspace operation is in progress.');
    busy = true;
    let created = false;
    try {
      if (scratch) {
        await mkdir(work, { mode: 0o700 });
        created = true;
      }
      return await action();
    } finally {
      try { if (created) await rm(work, { recursive: true, force: true }); }
      finally { busy = false; }
    }
  }

  return {
    view,
    close: () => unlink(lock),
    async importAsset(body, name, length) {
      return change(async () => {
        const id = [...validatedSlots].find(slot => !byID().has(slot));
        requireMedia(id, 'This workspace already holds six sources.');
        requireMedia(!await isRealDirectory(assetDir(id)), 'This workspace contains an interrupted source import. See recovery instructions.');
        const staging = join(work, 'original');
        await copyBody(body, staging, length);
        const evidence = await inspectPicture(staging);
        const fileSha256 = await fileDigest(staging);
        await makeProxy(staging, evidence, join(work, 'proxy.mp4'));
        await syncDirectory(work);
        await rename(work, assetDir(id));
        await syncDirectory(root);
        const asset = { ...evidence, id, name: cleanName(name), fileSha256,
          link: { slot: 0, sha256: fileSha256, demuxer: evidence.demuxer } };
        await save({ ...state, assets: [...state.assets, asset] });
        return { id, workspace: view() };
      }, true);
    },
    exportEDL(revision) {
      requireMedia(state.revision === revision, 'The workspace changed. Reload it before saving this EDL.');
      return portableEdit(state.edit, byID());
    },
    async setEdit(raw, revision) {
      return change(async () => {
        requireMedia(state.revision === revision, 'The workspace changed. Reload it before saving this edit.');
        await save({ ...state, edit: importEdit(raw, byID()) });
        return view();
      });
    },
    async unlinkSource(id) {
      return change(async () => {
        const asset = byID().get(id);
        requireMedia(asset && await isRealDirectory(assetDir(id)), 'Unknown source.');
        await save({ ...state, assets: state.assets.map(row => row.id === id ? { ...row, link: null } : row) });
        for (const slot of [0, 1]) {
          await unlink(original(id, slot)).catch(error => { if (error.code !== 'ENOENT') throw error; });
        }
        await syncDirectory(assetDir(id));
        return view();
      });
    },
    async relinkSource(id, body, length) {
      return change(async () => {
        const asset = byID().get(id);
        requireMedia(asset && await isRealDirectory(assetDir(id)), 'Unknown source.');
        const staging = join(work, 'replacement');
        await copyBody(body, staging, length);
        const evidence = await inspectPicture(staging);
        const difference = compareEvidence(asset, evidence, { comparePixels: true, compareFormat: true, compareOrigin: true });
        requireMedia(!difference, 'The selected original differs from the proxy source ledger.', difference);
        const active = asset.link ? asset.link.slot ?? 0 : null;
        const slot = active === 0 ? 1 : 0;
        const link = { slot, sha256: await fileDigest(staging), demuxer: evidence.demuxer };
        await rename(staging, original(id, slot));
        await syncDirectory(assetDir(id));
        await save({ ...state, assets: state.assets.map(row => row.id === id ? { ...row, link } : row) });
        return view();
      }, true);
    },
    async render() {
      return change(async () => {
        const assets = byID();
        const edit = parseEdit(state.edit, assets);
        requireMedia(edit.clips.length, 'Add at least one cut to export.');
        for (const id of new Set(edit.clips.map(clip => clip.asset))) {
          const asset = assets.get(id);
          requireMedia(asset.link && await isRealDirectory(assetDir(id)), 'Relink ' + asset.name + ' before export.');
          const digest = await fileDigest(originalFor(asset)).catch(() => null);
          requireMedia(digest === asset.link.sha256, 'Original changed or is missing. Relink ' + asset.name + '.');
          assets.set(id, { ...asset, demuxer: asset.link.demuxer });
        }
        const expected = compose(edit, assets);
        const movie = join(work, 'picture.mp4');
        const actual = await renderPicture(edit, assets, expected, movie, id => originalFor(assets.get(id)));
        const captions = join(work, 'captions.vtt');
        await writeFile(captions, writeCaptions(expected.cues), { mode: 0o600 });
        let captionText = '';
        for await (const chunk of createReadStream(captions, { encoding: 'utf8' })) captionText += chunk;
        verifyCaptions(captionText, expected.cues);
        const ffmpegVersion = (await command('ffmpeg', ['-version'])).split('\n')[0];
        const revision = state.revision + 1;
        const report = {
          version: 1, exportRevision: revision, verified: true, ffmpegVersion, clock: 'microseconds', frameCount: actual.ledger.starts.length,
          originUs: actual.ledger.originUs, durationUs: actual.ledger.end,
          videoSha256: await fileDigest(movie), vttSha256: await fileDigest(captions),
          cuts: expected.cuts, cues: expected.cues, outputPTS: actual.ledger.starts, outputFrameSha256: actual.hashes,
          originalInputs: [...new Set(edit.clips.map(clip => clip.asset))].map(id => ({ id, sha256: assets.get(id).link.sha256 })),
          edit,
        };
        await writeFile(join(work, 'verification.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
        for (const name of ['picture.mp4', 'captions.vtt', 'verification.json']) {
          const file = await open(join(work, name), 'r');
          try { await file.sync(); }
          finally { await file.close(); }
        }
        const slot = state.export?.slot === 1 ? 0 : 1;
        const target = exportPath(slot);
        if (await isRealDirectory(target)) await rm(target, { recursive: true });
        await syncDirectory(work);
        await rename(work, target);
        await syncDirectory(root);
        await save({ ...state, export: { slot, revision, frames: report.frameCount,
          durationUs: report.durationUs, cues: report.cues.length } });
        return view();
      }, true);
    },
    async openMedia(path) {
      const match = /^\/media\/(source-[1-6])\/proxy\.mp4$/.exec(path);
      if (match && byID().has(match[1]) && await isRealDirectory(assetDir(match[1]))) {
        const fd = await openMediaFile(proxy(match[1]));
        return { fd, mime: 'video/mp4' };
      }
      const exportMatch = /^\/export\/([1-9]\d{0,14})\/(picture\.mp4|captions\.vtt|verification\.json)$/.exec(path);
      if (!exportMatch) return null;
      const [, version, name] = exportMatch;
      const revision = Number(version);
      const active = () => state.export?.revision === revision;
      const checkActive = () => requireMedia(active(), 'This export revision is no longer available. Reload the editor for the latest output.', {
        kind: 'stale-export', requestedRevision: revision, currentRevision: state.export?.revision ?? null,
      });
      checkActive();
      const slot = state.export.slot;
      const parent = exportPath(slot);
      let fd;
      try {
        if (await isRealDirectory(parent)) fd = await openMediaFile(join(parent, name));
        checkActive();
        if (!fd) return null;
        return { fd, mime: exportTypes[name], download: name, revision };
      } catch (error) {
        if (fd) await fd.close();
        checkActive();
        throw error;
      }
    },
  };
}

const exportTypes = { 'picture.mp4': 'video/mp4', 'captions.vtt': 'text/vtt; charset=utf-8', 'verification.json': 'application/json' };

function openMediaFile(path) {
  return open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
}
