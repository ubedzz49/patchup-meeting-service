# Patch Up meeting-service

Video sittings on self-hosted LiveKit. Creates a room per sitting and short-lived tokens, records **every sitting** as one audio file per speaker through track egress into the `patchup-recordings` bucket, and keeps presence from signed LiveKit webhooks.

Attendance is the overlap of "some expert in the room" and "some party in the room", rounded to the minute and capped at the planned length; someone counts as present after 30 seconds. When a sitting ends (an expert presses End, the room empties, or the sweeper fires) it finalises once, then tells case-service, which settles the money.

| Route | Who |
|---|---|
| `/internal/rooms/join`, `/internal/rooms/end` | case-service |
| `POST /webhooks/livekit` | LiveKit (signature checked) |

Recordings are listed for case-service as short-lived, inline-only URLs (`GET /internal/recordings?caseId=`) and deleted on its retention call (`POST /internal/recordings/purge`).

## Run

Part of the local stack (see `local-dev`). On its own:

```
npm ci
npm run build && npm test
DATABASE_URL=... DB_SCHEMA=meetings npm start
```

Migrations in `migrations/` run on start.
