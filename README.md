# Framesill

Framesill conforms short video edits against the original decoded frames. It generates a matching browser proxy, stores frame-indexed cut and caption decisions, checks relinked originals, and verifies the finished picture and captions before exposing them for download.

![Framesill on desktop with a preview of the generated test clip, two ordered cuts, caption ranges and three verified download links](docs/screenshots/desktop.png)

The color pattern and its embedded counter are part of the generated test clip. The monitor reads presentation time from the decoded frame ledger and shows it below the player. [View the narrow layout](docs/screenshots/narrow.png).

## Run locally

Use Node.js 24+ and FFmpeg with `ffprobe` and the `libx264` encoder on PATH. Current native Homebrew FFmpeg and Ubuntu 24.04 FFmpeg are the verification targets. No npm dependencies are needed to run the editor.

```sh
git clone https://github.com/orivstelq/framesill.git
cd framesill
npm start
```

Open [Framesill](http://127.0.0.1:8082). Set `FRAMESILL_PORT` for a different loopback port and `FRAMESILL_WORKSPACE` for a dedicated data directory. The default workspace is `.framesill` next to the code when launched from the repository.

## Conform workflow

1. **Import video** decodes source frame evidence and builds a reduced-size H.264 proxy. Select a source and scrub the monitor by frame.
2. **Mark in** selects the current frame. **Mark out** makes the current frame the last included frame. The edit panel always shows an inclusive in-frame and an exclusive out-frame. Add cuts and reorder them in the cut list.
3. Add a caption against a source frame range. The caption track shows where those source cues land after trimming, rearranging, and repeating cuts.
4. **Unlink copy** releases the workspace's original copies while keeping the proxy and ledger. **Relink original** checks the selected replacement's picture size, decoded frame count, presentation timing, and decoded frame hashes. Files with a different wrapper can relink if the decoded evidence agrees. The verified replacement becomes active when workspace state commits.
5. **Verify and export** writes a lossless H.264 picture MP4, a WebVTT sidecar, and a JSON report. All three download links are tied to the displayed export revision. If you edit again, the panel marks those files as an earlier export. Once another render publishes, reload the editor if an older link reports that its revision has been superseded.

## Move an edit between workspaces

1. In the first workspace, choose **Save portable EDL**. The version 2 JSON contains cuts, captions and one fingerprint per referenced source. It contains no video, filenames or paths.
2. Import the same videos in the second workspace in any order. Include sources used only by captions. Names and containers can differ if the decoded picture and timing match exactly.
3. Choose **Load EDL** and select the JSON. Each fingerprint must match exactly one source. A missing or ambiguous match or an invalid edit leaves the current timeline intact. A successful load replaces the cuts and captions together.

An unlinked source can still match by its stored ledger. Relink the originals used by cuts before rendering. **Save local EDL** keeps the version 1 format. **Load EDL** reads those files using literal workspace source IDs, so use them only with the original source assignments.

Try the [two-workspace walkthrough](docs/verification.md#transfer-an-edit-between-workspaces).

## Formats and limits

| Scope | Support |
| --- | --- |
| Containers | MP4, MOV, Matroska and WebM |
| Input video | A single progressive, square-pixel, even-dimension 8-bit YUV 4:2:0 video track up to 1920 × 1080, with H.264, HEVC, VP8, VP9, AV1 or FFV1 decoding |
| Sources | Up to six sources, 32 MiB, 60 seconds, or 1,800 decoded frames per source |
| Edit | Up to 48 cuts, 120 source captions, 120 seconds, and 2,400 output frames. Originals in a single render share dimensions. |
| Output | Lossless decoded picture in H.264 MP4, millisecond WebVTT, and JSON with frame/caption evidence |

The supported workflow exports picture and sidecar captions. Source audio and embedded subtitles are omitted from proxies and exports, and rotation must be normalized before import. Use a player with lossless H.264 decoding for the exported picture. The browser monitor uses a smaller conventional H.264 proxy.

The source clock is normalized to nearest-microsecond precision. This preserves the exact selected frame sequence and records all output frame start times and the final endpoint. Caption times round independently to the nearest WebVTT millisecond. The project does not treat container metadata or average frame rate as a decoded timing result. See the [architecture](docs/architecture.md) and [verification procedure](docs/verification.md).

## Test

```sh
npm ci --ignore-scripts
npm test
npm run test:browser
```

The browser test uses installed Google Chrome for H.264 playback. Tests generate two seven-frame 160 × 90 sources locally. No sample clips are fetched. The runtime workbench works independently of Playwright.

## Interrupted sessions

Stop the prior server before opening the same workspace. A crash can leave a `.server.lock` with its PID. Verify that the recorded process has exited before removing that lock. Preserve `workspace.json` and its numbered source and render directories. If a `.work` staging directory or `workspace.json.pending` remains, move it outside the workspace before restart. A numbered source directory absent from `workspace.json` is from an interrupted import. Preserve it outside the workspace if you need to inspect that media. Each source keeps up to two original copies so a failed relink remains recoverable. Keep both copies with the published workspace state if you need to recover an interrupted relink.

[MIT license](LICENSE) · [Security boundaries](SECURITY.md)
