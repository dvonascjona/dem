# video-fetcher

`video-fetcher` is a Playwright-based service that opens Douyin web pages, observes the page's own metadata and media requests, and downloads the resolved video asset with `ffmpeg` or `curl`.

This public repo contains the core fetcher service and implementation notes. Private deployment scripts, cookies, downloaded media, and internal workflow files are intentionally excluded.

## What It Does

- Downloads a single Douyin video from a share link or canonical video URL
- Expands one video into its author page and enumerates visible `aweme_id` values
- Tracks already downloaded `aweme_id` values to avoid re-downloading
- Extracts a WAV file from the downloaded video for downstream audio processing
- Accepts Douyin cookies via API when pagination or anti-bot checks require a logged-in session

## How It Works

The fetcher does not rely on a standalone signature-cracking script. It launches a real browser context, lets the Douyin web app perform its own requests, and captures:

- metadata responses such as `/aweme/v1/web/aweme/detail` and `/aweme/v1/web/feed`
- media candidates such as `douyinvod`, `video/tos`, `.mp4`, and `.m3u8` URLs

The full implementation walkthrough is in [docs/implementation.md](docs/implementation.md).

## Endpoints

- `POST /fetch`: legacy single-video entrypoint
- `POST /user-page`: resolve an author page from one video and create a batch download job
- `POST /set-cookies`: save Douyin cookies in Playwright storage format
- `GET /cookies`: report whether cookies are loaded
- `GET /health`: basic liveness and active download count

Some additional endpoints remain in `server.js` for batch jobs and watched author-page updates.

## Runtime Requirements

- Node.js 18+
- `ffmpeg`
- `ffprobe`
- Chromium available to Playwright

If your environment uses a custom Chromium binary, set `CHROME_PATH`.

## Quick Start

```bash
npm install
node server.js
```

Default listen address is `0.0.0.0:8787`. Override behavior with environment variables from `.env.example`.

## Notes On Public Release

- This repo excludes downloaded media, temporary files, cookies, and private automation scripts.
- Some original local scripts were tied to a private n8n instance and SSH deployment target; those are intentionally not part of the public repo.
- Douyin behavior changes over time. Cookie requirements, anti-bot responses, and playable URL shapes can all drift.
