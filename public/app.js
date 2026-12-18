const $ = id => document.getElementById(id);
const ui = {
  list: $('source-list'), details: $('source-details'), preview: $('preview'), slider: $('scrubber'),
  first: $('range-in'), last: $('range-out'), caption: $('caption'), notice: $('notice'),
};

let state = { assets: [], revision: 0, edit: { version: 1, clips: [], captions: [] }, export: null };
let selected;
let selectedCut = -1;
let selectedCue = -1;
let frame = 0;
let pending = false;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function action(text, onClick, className) {
  const button = element('button', text, className);
  button.type = 'button';
  button.disabled = pending;
  button.addEventListener('click', onClick);
  return button;
}

function kv(title, value) {
  const row = element('div', null, 'info');
  row.append(element('dt', title), element('dd', value));
  return row;
}

function note(text, error = false) {
  ui.notice.hidden = !text;
  ui.notice.textContent = text;
  ui.notice.classList.toggle('error', error);
}

function tc(us) {
  const ms = Math.floor(us / 1000);
  const sub = (value, length = 2) => String(value).padStart(length, '0');
  return sub(Math.floor(ms / 60_000)) + ':' + sub(Math.floor(ms / 1000) % 60) + '.' + sub(ms % 1000, 3);
}

const asset = id => state.assets.find(source => source.id === id);
const current = () => asset(selected);
const boundary = (source, index) => index === source.starts.length ? source.durationUs : source.starts[index];
const rangeLength = range => boundary(asset(range.asset), range.end) - boundary(asset(range.asset), range.start);

function HttpError(data) {
  const delta = data.details;
  let message = data.error ?? 'The local server could not complete this request.';
  if (delta?.kind && delta.expected !== undefined) {
    message += ' ' + delta.kind + (delta.frame === undefined ? '' : ' at frame ' + delta.frame) +
      '. Expected ' + String(delta.expected) + ', received ' + String(delta.actual) + '.';
  } else if (delta?.lines?.length) {
    message += ' ' + delta.lines.at(-1);
  }
  return new Error(message);
}

async function request(path, options = {}) {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw HttpError(data);
  return data;
}

function post(path, body, headers = {}) {
  return request(path, { method: 'POST', body, headers: { ...headers, 'x-framesill-request': 'local' } });
}

async function operation(message, run, success) {
  if (pending) return;
  pending = true;
  draw();
  note(message);
  try {
    const result = await run();
    state = result.workspace ?? result;
    if (success) success(result);
    note('');
  } catch (error) {
    note(error.message, true);
  } finally {
    pending = false;
    draw();
  }
}

function jump(next, seek = true) {
  const source = current();
  if (!source) return;
  frame = Math.min(Math.max(next, 0), source.starts.length - 1);
  ui.slider.value = String(frame);
  $('frame-label').textContent = 'Frame ' + frame + ' of ' + (source.starts.length - 1);
  $('time-label').value = tc(source.starts[frame]);
  if (seek && ui.preview.readyState >= 1) {
    ui.preview.pause();
    const center = source.starts[frame] + (boundary(source, frame + 1) - source.starts[frame]) / 2;
    ui.preview.currentTime = center / 1_000_000;
  }
}

function setupRange(source, start, end) {
  ui.first.max = String(source.starts.length - 1);
  ui.last.max = String(source.starts.length);
  ui.first.value = String(start);
  ui.last.value = String(end);
  rangeReadout();
}

function select(id, { start = 0, end, cut = -1, cue = -1 } = {}) {
  const source = asset(id);
  if (!source) return;
  const switched = selected !== id;
  selected = id;
  selectedCut = cut;
  selectedCue = cue;
  setupRange(source, start, end ?? source.starts.length);
  if (switched || !ui.preview.hasAttribute('src')) ui.preview.src = '/media/' + id + '/proxy.mp4';
  ui.caption.value = cue < 0 ? '' : state.edit.captions[cue].text;
  jump(start);
  draw();
}

function rangeReadout() {
  const source = current();
  const start = Number(ui.first.value);
  const end = Number(ui.last.value);
  $('range-readout').textContent = source && start >= 0 && end > start && end <= source.starts.length
    ? tc(boundary(source, start)) + ' – ' + tc(boundary(source, end)) + ' · ' + (end - start) + ' frames'
    : 'Choose an in-frame and a later out-frame.';
}

function sourcePanel() {
  $('source-count').textContent = state.assets.length + ' / 6';
  ui.list.replaceChildren();
  if (!state.assets.length) ui.list.append(element('li', 'No sources yet.', 'muted empty-small'));
  for (const source of state.assets) {
    const li = element('li');
    const choose = action(source.name, () => select(source.id), 'source-button');
    choose.setAttribute('aria-pressed', String(source.id === selected));
    choose.append(element('span', (source.vfr ? 'VFR' : 'CFR') + ' · ' + source.starts.length + ' frames', 'source-meta'));
    li.append(choose);
    ui.list.append(li);
  }
  ui.details.replaceChildren();
  const source = current();
  if (!source) return;
  const details = element('dl');
  details.append(kv('Picture', source.width + ' × ' + source.height + ' · ' + source.codec.toUpperCase()),
    kv('Time base', source.timeBase), kv('Original', !source.linked ? 'Proxy only' : source.relinked ? 'Relinked · pixels verified' : 'Linked'),
    kv('Audio', source.audioTracks ? source.audioTracks + ' track(s) · picture export only' : 'None'));
  const controls = element('div', null, 'source-actions');
  controls.append(action(source.linked ? 'Replace original' : 'Relink original', () => $('relink-file').click()));
  if (source.linked) controls.append(action('Unlink copy', () => {
    if (!confirm('Release the workspace copy of this original? Your uploaded file is unchanged.')) return;
    operation('Unlinking the workspace copy…', () => post('/api/assets/' + source.id + '/unlink'));
  }, 'quiet'));
  ui.details.append(details, controls);
}

function monitor() {
  const source = current();
  const disabled = pending || !source;
  ui.preview.hidden = !source;
  $('empty-preview').hidden = Boolean(source);
  $('preview-format').textContent = source ? 'Editing proxy' : '';
  ui.slider.disabled = disabled;
  ui.slider.max = String((source?.starts.length ?? 1) - 1);
  $('mark-in').disabled = disabled;
  $('mark-out').disabled = disabled;
  ui.first.disabled = disabled;
  ui.last.disabled = disabled;
  ui.caption.disabled = disabled;
  $('append-cut').disabled = disabled;
  $('append-caption').disabled = disabled;
  $('append-cut').textContent = selectedCut < 0 ? 'Add cut' : 'Update cut';
  $('append-caption').textContent = selectedCue < 0 ? 'Add caption' : 'Update caption';
  $('new-cut').hidden = selectedCut < 0;
  $('new-caption').hidden = selectedCue < 0;
  if (source) jump(frame, false);
}

function timeline() {
  const duration = state.edit.clips.reduce((sum, clip) => sum + rangeLength(clip), 0);
  $('timeline-duration').textContent = tc(duration);
  $('picture-track').replaceChildren();
  $('caption-track').replaceChildren();
  $('ruler').replaceChildren(...Array.from({ length: 5 }, (_, index) => element('span', tc(Math.round(duration * index / 4)))));
  const cuts = $('cut-list');
  const cues = $('caption-list');
  cuts.replaceChildren();
  cues.replaceChildren();
  if (!state.edit.clips.length) {
    $('picture-track').append(element('p', 'Add a source range to start the timeline.', 'empty-track'));
    cuts.append(element('li', 'No cuts yet.', 'muted'));
  }
  if (!state.edit.captions.length) cues.append(element('li', 'No captions yet.', 'muted'));

  let offset = 0;
  let captionCount = 0;
  for (const [index, clip] of state.edit.clips.entries()) {
    const source = asset(clip.asset);
    const length = rangeLength(clip);
    const pick = () => select(clip.asset, { start: clip.start, end: clip.end, cut: index });
    const block = action(source.name, pick, 'clip');
    block.style.flexGrow = String(length);
    block.setAttribute('aria-pressed', String(selectedCut === index));
    block.append(element('span', tc(length)));
    $('picture-track').append(block);
    const li = element('li', null, 'edit-row');
    const label = element('div', null, 'edit-label');
    label.append(action((index + 1) + ' · ' + source.name, pick, 'quiet'), element('span', 'Frames ' + clip.start + '–' + clip.end + ' · ' + tc(offset)));
    const reorder = element('div', null, 'row-buttons');
    reorder.append(orderButton(index, -1), orderButton(index, 1), action('Remove', () => remove('clips', index)));
    li.append(label, reorder);
    cuts.append(li);
    for (const [cueIndex, cue] of state.edit.captions.entries()) {
      if (cue.asset !== clip.asset) continue;
      const inFrame = Math.max(clip.start, cue.start);
      const outFrame = Math.min(clip.end, cue.end);
      if (inFrame >= outFrame) continue;
      const start = offset + boundary(source, inFrame) - boundary(source, clip.start);
      const end = offset + boundary(source, outFrame) - boundary(source, clip.start);
      const caption = action(cue.text, () => select(cue.asset, { start: cue.start, end: cue.end, cue: cueIndex }), 'caption-block');
      caption.style.left = (100 * start / duration) + '%';
      caption.style.width = (100 * (end - start) / duration) + '%';
      caption.style.top = (captionCount++ % 2) * 27 + 'px';
      caption.title = tc(start) + ' – ' + tc(end) + ' · ' + cue.text;
      $('caption-track').append(caption);
    }
    offset += length;
  }

  if (!captionCount) $('caption-track').append(element('p', 'Captions land where their source ranges intersect cuts.', 'empty-track'));
  for (const [index, cue] of state.edit.captions.entries()) {
    const li = element('li', null, 'edit-row');
    const copy = element('div', null, 'edit-label');
    copy.append(action(cue.text, () => select(cue.asset, { start: cue.start, end: cue.end, cue: index }), 'quiet'),
      element('span', asset(cue.asset).name + ' · frames ' + cue.start + '–' + cue.end));
    li.append(copy, action('Remove', () => remove('captions', index)));
    cues.append(li);
  }
}

function draw() {
  $('import').disabled = pending || state.assets.length >= 6;
  $('render').disabled = pending || !state.edit.clips.length;
  $('load-edl').disabled = pending;
  $('save-local-edl').disabled = pending;
  $('save-edl').disabled = pending;
  sourcePanel();
  monitor();
  timeline();
  const output = state.export;
  $('delivery').hidden = !output;
  if (output) {
    $('delivery-state').textContent = 'Revision ' + output.revision + (output.stale ? ' · earlier edit' : ' · all checks passed');
    $('delivery-summary').textContent = output.frames + ' decoded frames · ' + tc(output.durationUs) + ' · ' + output.cues + ' caption cues';
    for (const link of $('delivery').querySelectorAll('[data-export-file]')) {
      link.href = '/export/' + output.revision + '/' + link.dataset.exportFile;
    }
  }
}

function orderButton(index, delta) {
  const text = delta < 0 ? 'Earlier' : 'Later';
  const button = action(text, () => {
    const edit = structuredClone(state.edit);
    const partner = index + delta;
    [edit.clips[index], edit.clips[partner]] = [edit.clips[partner], edit.clips[index]];
    persist(edit, () => {
      if (selectedCut === index) selectedCut = partner;
      else if (selectedCut === partner) selectedCut = index;
    });
  });
  button.disabled = pending || index + delta < 0 || index + delta >= state.edit.clips.length;
  return button;
}

function remove(kind, index) {
  const edit = structuredClone(state.edit);
  edit[kind].splice(index, 1);
  persist(edit, () => {
    if (kind === 'clips') selectedCut = -1;
    else { selectedCue = -1; ui.caption.value = ''; }
  });
}

function persist(edit, success) {
  return operation('Saving edit decisions…', () => post('/api/edit', JSON.stringify({ edit, revision: state.revision }), { 'Content-Type': 'application/json' }), success);
}

function range() {
  return { asset: selected, start: Number(ui.first.value), end: Number(ui.last.value) };
}

$('range-form').addEventListener('submit', event => {
  event.preventDefault();
  const edit = structuredClone(state.edit);
  if (selectedCut < 0) edit.clips.push(range());
  else edit.clips[selectedCut] = range();
  persist(edit, () => { selectedCut = -1; });
});
$('caption-form').addEventListener('submit', event => {
  event.preventDefault();
  const edit = structuredClone(state.edit);
  const cue = { ...range(), text: ui.caption.value };
  if (selectedCue < 0) edit.captions.push(cue);
  else edit.captions[selectedCue] = cue;
  persist(edit, () => { selectedCue = -1; ui.caption.value = ''; });
});
$('new-cut').addEventListener('click', () => select(selected));
$('new-caption').addEventListener('click', () => { selectedCue = -1; ui.caption.value = ''; draw(); });
ui.first.addEventListener('input', rangeReadout);
ui.last.addEventListener('input', rangeReadout);
ui.slider.addEventListener('input', () => jump(Number(ui.slider.value)));
ui.preview.addEventListener('loadedmetadata', () => jump(frame));
ui.preview.addEventListener('timeupdate', () => {
  if (ui.preview.paused) return;
  const source = current();
  const offset = ui.preview.currentTime * 1_000_000;
  let next = 0;
  while (next + 1 < source.starts.length && source.starts[next + 1] <= offset) next++;
  jump(next, false);
});
$('mark-in').addEventListener('click', () => { ui.first.value = String(frame); rangeReadout(); });
$('mark-out').addEventListener('click', () => { ui.last.value = String(frame + 1); rangeReadout(); });

$('import').addEventListener('click', () => $('import-file').click());
$('import-file').addEventListener('change', event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  if (file.size > 32 * 1024 * 1024) return note('Upload exceeds the 32 MiB source limit.', true);
  operation('Decoding frames and building the editing proxy…', () =>
    post('/api/assets', file, { 'x-media-name': encodeURIComponent(file.name) }), result => select(result.id));
});
$('relink-file').addEventListener('change', event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file || !current()) return;
  if (file.size > 32 * 1024 * 1024) return note('Upload exceeds the 32 MiB source limit.', true);
  operation('Checking the original against the source ledger…', () => post('/api/assets/' + selected + '/relink', file));
});
$('render').addEventListener('click', () => operation('Rendering and verifying picture and captions…', () => post('/api/render')));

function downloadEDL(edit, filename) {
  const anchor = element('a');
  const url = URL.createObjectURL(new Blob([JSON.stringify(edit, null, 2) + '\n'], { type: 'application/json' }));
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
$('save-local-edl').addEventListener('click', () => downloadEDL(state.edit, 'edit-decisions.json'));
$('save-edl').addEventListener('click', () => operation('Preparing portable edit decisions…', async () => {
  const edit = await request('/api/edl/' + state.revision);
  downloadEDL(edit, 'portable-edit-decisions.json');
  return state;
}));
$('load-edl').addEventListener('click', () => $('edl-file').click());
$('edl-file').addEventListener('change', async event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  if (file.size > 256 * 1024) return note('Edit decision file is too large.', true);
  try {
    const edit = JSON.parse(await file.text());
    persist(edit, () => { selectedCut = -1; selectedCue = -1; ui.caption.value = ''; });
  } catch { note('Choose a valid JSON edit decision file.', true); }
});

try {
  state = await request('/api/workspace');
  if (state.assets.length) select(state.assets[0].id);
  draw();
} catch (error) { note(error.message, true); }
