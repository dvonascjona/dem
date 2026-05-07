# Implementation Notes

## Core Approach

This project fetches Douyin videos by reusing the browser's real execution context instead of trying to compute every web signature parameter offline.

The service opens a Douyin page in Playwright, waits for the page's own network traffic, and extracts two categories of data:

1. Metadata responses, mainly `/aweme/v1/web/aweme/detail` and `/aweme/v1/web/feed`
2. Media responses, mainly `douyinvod`, `video/tos`, `.mp4`, and `.m3u8` candidates

That yields a workflow which is usually more robust than hardcoding one reverse-engineered request format.

## Single-Video Flow

The single-video path lives in `downloadVideo()` in `server.js`.

1. Normalize the incoming share text or URL into a supported Douyin URL.
2. Start a Playwright browser context with a stable user agent, locale, timezone, and optional stored cookies.
3. Listen for metadata responses to capture title, author fields, and bitrate variants.
4. Listen for media responses to collect candidate playable URLs.
5. Rank the candidates and pick the best one, preferring real VOD assets over static assets or weaker fallbacks.
6. Download with `ffmpeg` first and `curl` as fallback.
7. Probe the saved file with `ffprobe` to confirm an audio stream exists.
8. Extract WAV audio with `ffmpeg`.

## Why Cookies Matter

Douyin can allow the first page load but limit later pagination or return weaker data for anonymous sessions. This service therefore accepts stored cookies and injects them into the Playwright context.

Cookies are especially important for:

- user-page pagination
- reducing anti-bot friction
- improving consistency of metadata responses

## User-Page Enumeration

The author-page flow starts from one video URL and works outward:

1. Open the video page.
2. Resolve the author's `sec_uid` or canonical `/user/...` URL from network responses or DOM links.
3. Open the author page and intercept `/aweme/v1/web/aweme/post/`.
4. Parse `aweme_list` and accumulate `aweme_id` values.
5. Trigger later pages by replaying the observed page API shape inside the browser session.
6. Compare discovered `aweme_id` values with local history and only download new items.

This design avoids depending on filename heuristics for deduplication. The durable key is the Douyin `aweme_id`.

## Candidate Selection Strategy

The fetcher does not trust the first media URL it sees. It collects many candidates and prefers:

- `douyinvod` URLs
- `video/tos` URLs
- direct `.mp4` assets
- video content-types
- `.m3u8` as a later fallback

For optional lower-bitrate downloads, it inspects `bit_rate` entries from the metadata response and picks a variant closest to roughly 480p.

## What This Repo Does Not Include

The original working directory also contained:

- downloaded media and extracted WAV archives
- temporary files
- private n8n workflow deployment scripts
- internal operational notes
- environment-specific server credentials

Those are intentionally excluded from the public repository. The public version focuses on the reusable fetcher implementation.

## Practical Limits

- Anti-bot behavior can change without warning.
- Cookie-less pagination is less reliable than logged-in sessions.
- Video URLs may expire or vary by region and session state.
- Browser automation selectors are less important here than network interception, but the surrounding web app can still drift.
