# WesTube Server — v1.0.0

Zero-dependency Node.js server for the **WesTube** web app (SnapTube-style
video/audio downloader). It shells out to `yt-dlp` (and `ffmpeg`, used by
yt-dlp for merging / MP3 extraction) — no npm packages are required.

## Run

```bash
# from this folder
PORT=8078 YTDLP_BIN=/path/to/yt-dlp node server.js
# or
npm start
```

Then open <http://localhost:8078/> — the server serves the app from
`../app/index.html` and the API on the same origin.

## Environment

| Var         | Default  | Meaning                              |
|-------------|----------|--------------------------------------|
| `PORT`      | `8078`   | Listen port                          |
| `YTDLP_BIN` | `yt-dlp` | Path/name of the yt-dlp executable   |

Prerequisites on PATH (or via `YTDLP_BIN`): `yt-dlp` and `ffmpeg`.
yt-dlp is invoked with `--js-runtimes node`, so Node must be available
under the name `node` for sites that need a JS runtime (e.g. YouTube).

## API

### `GET /api/info?url=<urlencoded>`

Returns JSON:

```json
{
  "title": "…",
  "thumbnail": "https://…",
  "duration": 214,
  "uploader": "…",
  "platform": "Youtube",
  "webpage_url": "https://…",
  "formats": [
    { "id": "137+251", "kind": "av",    "label": "1080p",       "ext": "mp4", "height": 1080, "filesize": 12345678 },
    { "id": "136",     "kind": "video", "label": "720p",        "ext": "mp4", "height": 720,  "filesize": null },
    { "id": "251",     "kind": "audio", "label": "صوت WEBM 160k", "ext": "webm", "height": null, "filesize": 3456789 }
  ]
}
```

`kind` is `av` (audio+video combined), `video` (video-only) or `audio`.
Storyboard formats are excluded. Video formats are sorted by height
(desc), audio formats by bitrate (desc). `filesize` is bytes or `null`
when the site does not publish one.

### `GET /api/download?url=<urlencoded>&format=<id|mp3>`

Streams the media to the browser with `Content-Disposition: attachment`,
so the browser saves it natively (into the device's Downloads folder)
with the video title as the file name.

- `format=<av or audio format id>` — streams that format as-is.
- `format=<video-only id>` — downloads `<id>+bestaudio` and merges to MP4
  (requires ffmpeg; the file is prepared in a temp dir, then streamed).
- `format=mp3` — extracts audio and converts to MP3 (requires ffmpeg;
  same temp-file flow).

If the client disconnects mid-download, the yt-dlp child process is
killed. Only `http://` / `https://` URLs are accepted.

### `GET /healthz`

`{ "ok": true, "app": "westube", "version": "1.0.0" }`
