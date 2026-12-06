---
name: cogsend
description: Draft, validate, share for review, schedule, and publish social posts across Mastodon, Bluesky, Telegram, LinkedIn, Threads, Instagram, Facebook, YouTube, and X using a self-hosted CogSend instance via its MCP server or REST API.
---

# CogSend

Use this skill when working with a user's self-hosted CogSend instance to inspect connected accounts, draft or edit posts and threads, attach existing media, create preview links, schedule or publish posts, and review delivery insights.

## Connection

CogSend authenticates agents with a personal API key created in **Settings → API & MCP**, sent only in the `Authorization: Bearer <key>` header (never in query strings).

- **Preferred (MCP):** Streamable HTTP endpoint at `<APP_URL>/api/mcp` (`POST` JSON).
- **Fallback (REST):** `<APP_URL>/api/...` with `Authorization: Bearer $COGSEND_API_KEY`.

Check key scope first: Read-only keys (`read`) can list connections, drafts, queue, media, preview links, insights, and validate text; Read + write keys (`read`, `write`) can mutate drafts, attach media, manage preview links, schedule, and publish.

## Safety rules

- **Ask before publishing or going public:** Always confirm content, target accounts, and timing with the user before calling `publish_draft`, `retry_delivery`, `schedule_draft`, `create_draft_share`, or `delete_draft`.
- **Prefer draft + preview link for review:** When the user asks you to write a post, create or update a draft (`create_draft` / `update_draft`) and optionally offer a read-only preview link (`create_draft_share`) before scheduling or publishing.
- **Never leak secrets:** Keep `COGSEND_API_KEY` in environment variables; never print or commit it.

## Core workflows (MCP)

1. **Discover accounts:** Call `list_connections`.
   - Connection `status` values are `active`, `expired`, or `disconnected`. Only `active` connections can be scheduled or published to.
2. **Validate text before saving:** Call `validate_post` with `text` (and optional `platform` / `maxCharacters`).
   - Separate thread cards in `baseBody` with `\n---\n`.
   - LinkedIn, Instagram, Facebook, YouTube, and Telegram flatten threads into a single post; Instagram requires at least one image or video, and YouTube requires a single video.
3. **Create or edit a draft:** Call `create_draft` or `update_draft` with `title`, `baseBody`, and `selectedConnectionIds`.
   - Use `set_draft_variant` for per-platform text overrides or options (`visibility`, `spoilerText`, `langs`, `poll`, `threadSegments`, `topicTag` for Threads, `youtubeTitle` / `youtubePrivacy` for YouTube).
   - Use `delete_draft_variant` to reset a platform back to the global text.
4. **Reuse existing media:** Call `list_media` to find previously uploaded R2 files, then `reuse_media` with `draftId`, `storageKey`, optional `segmentIndex` (0-based card index), and optional `altText`.
5. **Share a draft for feedback:** Call `create_draft_share` (default 14 days, max 30) to generate a read-only preview URL (`/p/<token>`). Use `get_draft_share` to check an existing link and `revoke_draft_share` to disable it. Preview links cannot be created after a post has already published.
6. **Schedule or publish:**
   - Schedule: `schedule_draft` with `draftId`, `connectionIds` (1–10), and ISO-8601 `runAt` in the future.
   - Publish now: `publish_draft` with `draftId` and `connectionIds` (1–10). Check `results` per account and `stopped` (true if a Worker subrequest budget cap stopped a large batch early).
7. **Manage the queue & insights:**
   - `list_queue` lists waiting and recent delivery targets.
   - `reschedule_delivery`, `cancel_delivery`, and `retry_delivery` operate on a `targetId`.
   - `get_insights` returns published/failed counts, trend series, and grouped failure reasons over `7`, `30`, or `90` days.

## REST API fallback

If MCP is unavailable, the same operations are available over HTTPS using `COGSEND_URL` and `COGSEND_API_KEY`:

- `GET /api/connections` — connected accounts
- `POST /api/validate` — validate text limits
- `GET|POST /api/drafts`, `GET|PATCH|DELETE /api/drafts/:id` — drafts
- `PUT|DELETE /api/drafts/:id/variants` — per-platform variants
- `GET /api/media`, `POST /api/drafts/:id/media/reuse` — media library and reuse
- `GET|POST|DELETE /api/drafts/:id/share` — draft preview links
- `POST /api/drafts/:id/schedule`, `POST /api/drafts/:id/publish` — schedule/publish
- `GET /api/queue`, `POST /api/targets/:id/reschedule|cancel|retry` — queue management
- `GET /api/insights?days=30` — delivery insights
