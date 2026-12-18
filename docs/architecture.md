# Architecture

Framesill uses a local Node service and a browser editor. The operator uploads originals to create smaller H.264 editing proxies, edits frame-indexed ranges, relinks moved originals, and exports a conformed picture with WebVTT captions and an evidence report. Files stay in a bounded local workspace.

FFprobe decodes presentation-order timestamps. The ledger stores frame start and duration in integer microseconds, along with the original stream's time base and normalized YUV frame SHA-256 values. An edit decision uses half-open ordinal ranges into that ledger. It never multiplies a frame number by an average rate. The final frame's endpoint comes from an explicit frame duration or stream end, and invalid or ambiguous timing is rejected. The UI seeks the checked proxy near the center of a frame. The proxy player is a preview, and the controls select ordinals from the ledger.

A relink must reproduce the ledger frame for frame, including exact source timestamp positions after normalization and decoded image content. A different file can match if it decodes to the same evidence. A mismatch returns the first evidence discrepancy. A verified replacement is synced in the inactive original slot before the workspace publishes its new link. The active original remains available if publication fails. Two slots bound retained copies, and unlinking releases both after clearing the active link. Workspaces created before link slots were added read their existing original as slot zero.

A render selects frame ranges in their edit list order and assigns explicit PTS on a 1 MHz output clock. H.264 is lossless for the documented 8-bit input pixel format. The output is published only after decoding it again and comparing picture dimensions, the zero timeline origin, frame count, timeline, terminal endpoint, and hashes with the expected trace. The verifier separately re-parses written WebVTT cue timing. Caption ranges are mapped per cut intersection. Endpoints are rounded to milliseconds for WebVTT.

Each verified render publishes one revision for its picture, captions, and report. A download request names that revision. The server confirms it is active after opening the file, and the open descriptor keeps an in-flight download on those exact bytes if a later render reuses the directory slot. New requests for superseded revisions receive HTTP 410.

## Portable edit decisions

The editor downloads the displayed revision from `GET /api/edl/<revision>`. A version 2 file has four fields.

| Field | Meaning |
| --- | --- |
| `version` | Integer `2` |
| `sources` | Up to six distinct lowercase SHA-256 hex strings, in order of first use across clips then captions |
| `clips` | Ordered objects with `asset`, `start` and `end` |
| `captions` | Ordered objects with the same range fields and `text` |

Each `asset` is a zero-based integer index into `sources`. The source frame interval includes `start` and excludes `end`. Repeated ranges share a fingerprint. Every listed fingerprint must be referenced. If two distinct edited sources have identical evidence, portable save fails because merging their identities could change which captions intersect a cut.

Serialize the following ordered array with `JSON.stringify` without indentation or a trailing newline. Hash the UTF-8 encoding of that string with SHA-256 and write the digest as lowercase hexadecimal.

```js
[width, height, ledger.originUs, ledger.starts, ledger.end, hashes]
```

Dimensions are in pixels. The three clock fields are the first presentation timestamp, the array of frame starts relative to it, and the relative terminal endpoint, all in integer microseconds. The last array contains each decoded YUV 4:2:0 frame's lowercase SHA-256 hex digest in presentation order. The arrays cover the entire source and encode its frame count. This follows relink equality. Container bytes, original time base, raw ticks, names, paths, IDs, link state and proxy data do not enter the hash.

`POST /api/edit` takes the file as `edit` alongside the current workspace `revision`. The 256 KiB request limit still applies. Under the workspace write guard, each version 2 fingerprint must match exactly one stored source ledger, including unlinked sources. The server resolves all references to local IDs and runs the complete version 1 edit validator before publishing one atomic workspace revision. Version 1 files go directly to that validator. The stored edit, relink checks and render verification use the same local format as before.

## Sources

- [FFprobe frame evidence](https://ffmpeg.org/ffprobe.html) distinguishes decoded frames from container packets.
- [FFmpeg video sync](https://ffmpeg.org/ffmpeg.html#Advanced-Video-options) explains timestamp passthrough and timestamp rescaling.
- [FFmpeg setts](https://ffmpeg.org/ffmpeg-bitstream-filters.html#setts) exposes explicit packet timing and duration.
- [FFmpeg framehash](https://ffmpeg.org/ffmpeg-formats.html#framehash) hashes decoded frames by stream.
- [OpenTimelineIO timeline structure](https://opentimelineio.readthedocs.io/en/latest/tutorials/otio-timeline-structure.html) describes clip order and source ranges.
- [WebVTT](https://www.w3.org/TR/webvtt/) defines caption timestamp precision and cue order.
