# Verification

The native integration test generates controlled seven-frame MP4 sources at 160 × 90 with decoded frame starts

```text
0, 40000, 101000, 121000, 180000, 250000, 280000 microseconds
```

The final frame lasts 60,000 microseconds, so the original ends at 340,000. The test imports the original and verifies the proxy ledger. It then unlinks the original, rejects a replacement whose third frame appears 3,000 microseconds later, and relinks an exact original.

The cut list selects source frames 4 through 6, followed by frames 1 through 2. The independently known output timestamps are 0, 70,000, 100,000, 160,000 and 221,000 microseconds. The endpoint is 241,000. The test decodes the output and checks the hashes against those five original ordinals. It also checks complete WebVTT text for both intersections of a source caption across the reordered cuts.

```text
00:00:00.000 --> 00:00:00.100
00:00:00.160 --> 00:00:00.241
```

The integration suite checks the terminal condition against the actual decoded frame duration, so a correct set of output frame starts with an incorrect trailing hold fails verification. Earlier or later cut boundaries also fail if the output pixel hash does not match the selected original.

The test also imports the shifted source as a separate camera, places its frames 1 through 2 after the first cut, and verifies its distinct 224,000 microsecond frame placement in the same output.

The regression suite also interrupts workspace-state publication during a verified relink. Reopening can still render the prior accepted bytes, and retrying publishes the replacement. A separate check holds an open picture download while two renders supersede it. The open download keeps the original bytes, and subsequent requests for all three older artifacts report the superseded revision.

`npm test` exercises the timestamp ledger, cut and caption timing oracle, validation errors, and end-to-end decoded evidence. The browser suite checks import, proxy playback readiness, range selection, caption placement, relink, render, download, and the narrow layout.

To inspect a conformed picture outside the application, read the JSON evidence report with the MP4 and VTT saved next to it. `ffprobe -select_streams v:0 -show_frames picture.mp4` exposes decoded PTS and duration. `ffmpeg -i picture.mp4 -an -fps_mode passthrough -f framehash -hash SHA256 -` emits decoded frame hashes for comparison with `outputFrameSha256`. The report contains the full cut boundaries, caption occurrences, clip-relative source selections, and SHA-256 digests of the archived media and VTT.

## Transfer an edit between workspaces

From the repository root, run `node --test test/transfer.test.js` for the complete automated walkthrough. It creates two temporary workspaces, imports the two fixtures in opposite orders, serializes the EDL through JSON, renders both edits and compares the verified output. An extra MP4 free box in the second workspace changes the original file digest without changing the decoded picture. The test also compares the workspace view and on-disk state byte for byte around rejected loads.

To repeat the transfer in the editor, generate the fixtures in a new directory and start workspace A.

```sh
demo=$(mktemp -d)
echo "$demo"
node --input-type=module - "$demo" <<'JS'
import { join } from 'node:path';
import { fixtureTimes, makeFixture } from './test/fixtures.js';
const dir = process.argv[2];
await makeFixture(join(dir, 'original.mp4'));
await makeFixture(join(dir, 'shifted.mp4'), fixtureTimes.map((t, i) => i === 2 ? t + 3000 : t));
JS
FRAMESILL_WORKSPACE="$demo/a" FRAMESILL_PORT=8183 npm start
```

1. Open [workspace A](http://127.0.0.1:8183). Import `original.mp4` first and `shifted.mp4` second from the printed directory.
2. Select each source in turn. Add the following cuts in row order. Set **In** and **Out** again for each caption before choosing **Add caption**.

   | Source | Cut In / Out | Caption In / Out | Text |
   | --- | --- | --- | --- |
   | original.mp4 | 4 / 7 | 0 / 6 | First camera |
   | shifted.mp4 | 1 / 3 | 2 / 7 | Second camera |

3. Choose **Save portable EDL**, then **Verify and export**. Download the verification report and WebVTT. Stop the server with Control-C. In the same shell, start workspace B.

   ```sh
   FRAMESILL_WORKSPACE="$demo/b" FRAMESILL_PORT=8184 npm start
   ```

4. Open [workspace B](http://127.0.0.1:8184). Import only `shifted.mp4` and add a temporary cut. **Load EDL** should report a missing source and leave that cut intact. Import `original.mp4` and load the same file again. The first cut now uses `source-2` and the second uses `source-1`.
5. Verify and export again. Compare the two reports' five `outputFrameSha256` entries in order, `outputPTS` of `[0, 70000, 100000, 160000, 224000]`, `durationUs` of `241000`, and `cues`. Both WebVTT files should contain **First camera** from 0 to 100 ms and **Second camera** from 224 to 241 ms.
6. Import a second copy of `original.mp4` in B and load the EDL once more. The editor should report an ambiguous source and keep both cuts and captions.
