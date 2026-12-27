import Fastify from "fastify";
import type pg from "pg";
import { AccessToken, DirectFileOutput, EgressClient, RoomServiceClient, TrackType, WebhookReceiver } from "livekit-server-sdk";
import { errorHandler, HttpError, requireInternal } from "./http/auth.js";
import { internalCall } from "./http/internal-client.js";
import { deleteObject, playUrl, readObject } from "./s3.js";
import { buildNotes } from "./ai/notes.js";
import type { AiChains } from "./ai/providers.js";
import { computeAttendance } from "./domain/attendance.js";

const CASE_URL = process.env.CASE_SERVICE_URL ?? "http://case-service:4001";
// how long an empty room waits before LiveKit closes it (a dropped person can rejoin meanwhile)
const EMPTY_TIMEOUT_S = Number(process.env.ROOM_EMPTY_TIMEOUT_S ?? 300);

export interface LiveKit {
  rooms: Pick<RoomServiceClient, "createRoom" | "deleteRoom">;
  egress: Pick<EgressClient, "startTrackEgress"> | null;
  webhooks: Pick<WebhookReceiver, "receive">;
  token(identity: string, name: string, room: string, ttlS: number): Promise<string>;
  publicUrl: string;
}

export function liveKitFromEnv(): LiveKit {
  const { LIVEKIT_API_KEY: key, LIVEKIT_API_SECRET: secret, LIVEKIT_URL: url, LIVEKIT_PUBLIC_URL: publicUrl } = process.env;
  if (!key || !secret || !url || !publicUrl) throw new Error("LIVEKIT_API_KEY, LIVEKIT_API_SECRET, LIVEKIT_URL, LIVEKIT_PUBLIC_URL must be set");
  return {
    rooms: new RoomServiceClient(url, key, secret),
    egress: process.env.RECORD_SITTINGS === "true" ? new EgressClient(url, key, secret) : null,
    webhooks: new WebhookReceiver(key, secret),
    async token(identity, name, room, ttlS) {
      const t = new AccessToken(key, secret, { identity, name, ttl: ttlS });
      t.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true });
      return t.toJwt();
    },
    publicUrl,
  };
}

export function buildApp(db: pg.Pool, lk: LiveKit, ai: AiChains | null = null) {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" } });
  app.setErrorHandler(errorHandler);
  // livekit signs the raw body, so keep it as text
  app.addContentTypeParser("application/webhook+json", { parseAs: "string" }, (_req, body, done) => done(null, body));
  app.get("/healthz", async () => ({ ok: true }));

  // case-service has already checked who may join and when; this only makes the room and a token
  app.post<{ Body: { sittingId: string; caseId: string; identity: string; name: string; kind: string; plannedMinutes: number; expectedExperts: string[]; expectedParties: string[]; label: string } }>(
    "/internal/rooms/join",
    async (req) => {
      requireInternal(req);
      const b = req.body;
      const name = `sitting-${b.sittingId}`;
      const { rows } = await db.query(
        `INSERT INTO rooms (sitting_id, case_id, name, label, planned_minutes, expected_experts, expected_parties) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (sitting_id) DO UPDATE SET sitting_id = EXCLUDED.sitting_id RETURNING *`,
        [b.sittingId, b.caseId, name, b.label, b.plannedMinutes, b.expectedExperts, b.expectedParties],
      );
      if (rows[0].ended_at) throw new HttpError(409, "sitting_ended", "This sitting has ended");
      await lk.rooms.createRoom({ name, emptyTimeout: EMPTY_TIMEOUT_S, metadata: JSON.stringify({ label: b.label }) });
      const token = await lk.token(b.identity, b.name, name, (b.plannedMinutes + 90) * 60);
      return { serverUrl: lk.publicUrl, token, room: name, label: b.label, plannedMinutes: b.plannedMinutes, startedAt: rows[0].started_at };
    },
  );

  // the admin's 5-minute call with a new expert: not a sitting, so no billing, no presence rows and
  // no recording (the webhook only handles "sitting-" rooms). identity-service decides who may join
  app.post<{ Body: { callId: string; identity: string; name: string; minutes: number; startedAt: string } }>("/internal/verify-rooms/join", async (req) => {
    requireInternal(req);
    const b = req.body;
    const name = `verify-${b.callId}`;
    await lk.rooms.createRoom({ name, emptyTimeout: EMPTY_TIMEOUT_S, metadata: JSON.stringify({ label: "Verification call" }) });
    const token = await lk.token(b.identity, b.name, name, (b.minutes + 30) * 60);
    return { serverUrl: lk.publicUrl, token, room: name, label: "Verification call with the Patch Up team", plannedMinutes: b.minutes, startedAt: b.startedAt };
  });

  // ends the room and settles attendance; returns noRoom when nobody ever opened it
  app.post<{ Body: { sittingId: string } }>("/internal/rooms/end", async (req) => {
    requireInternal(req);
    const { rows } = await db.query("SELECT name FROM rooms WHERE sitting_id = $1", [req.body.sittingId]);
    if (!rows[0]) return { noRoom: true };
    // settle first, then close the room: deleting it makes LiveKit send room_finished, and if that
    // webhook won the finalize race this call would return before the sitting was settled
    await finalize(rows[0].name);
    await lk.rooms.deleteRoom(rows[0].name).catch((err) => {
      if (!/not found/i.test(String(err?.message))) throw err;
    });
    return { ok: true };
  });

  async function finalize(roomName: string) {
    // the conditional update makes webhook + End + sweep safe to all run
    const { rows } = await db.query("UPDATE rooms SET ended_at = now() WHERE name = $1 AND ended_at IS NULL RETURNING *", [roomName]);
    const room = rows[0];
    if (!room) return;
    await db.query("UPDATE presence SET left_at = now() WHERE room_id = $1 AND left_at IS NULL", [room.id]);
    const p = await db.query("SELECT identity, joined_at, left_at FROM presence WHERE room_id = $1", [room.id]);
    const att = computeAttendance(
      p.rows.map((r) => ({ identity: r.identity, from: new Date(r.joined_at).getTime(), to: new Date(r.left_at).getTime() })),
      room.planned_minutes,
    );
    await db.query("UPDATE rooms SET billable_minutes = $2 WHERE id = $1", [room.id, att.billableMinutes]);
    await internalCall(CASE_URL, `/internal/sittings/${room.sitting_id}/complete`, { body: att });
    app.log.info({ room: roomName, ...att }, "sitting finalized");
  }

  app.post("/webhooks/livekit", async (req, reply) => {
    let event;
    try {
      event = await lk.webhooks.receive(req.body as string, req.headers.authorization);
    } catch {
      return reply.code(401).send({ error: "bad_signature" });
    }
    const roomName = event.room?.name;
    if (!roomName?.startsWith("sitting-")) return { ok: true };
    const r = await db.query("SELECT id, ended_at FROM rooms WHERE name = $1", [roomName]);
    const room = r.rows[0];
    if (!room) return { ok: true };
    const identity = event.participant?.identity;
    const at = new Date(event.createdAt ? Number(event.createdAt) * 1000 : Date.now());
    if (event.event === "participant_joined" && identity && !room.ended_at) {
      await db.query("INSERT INTO presence (room_id, identity, joined_at) VALUES ($1,$2,$3)", [room.id, identity, at]);
    } else if (event.event === "participant_left" && identity) {
      await db.query("UPDATE presence SET left_at = $3 WHERE id = (SELECT id FROM presence WHERE room_id = $1 AND identity = $2 AND left_at IS NULL ORDER BY joined_at DESC LIMIT 1)", [room.id, identity, at]);
    } else if (event.event === "track_published" && identity && event.track?.type === TrackType.AUDIO && event.track.sid && lk.egress) {
      // every sitting is recorded: one audio file per speaker, copied as it arrives (no re-encode)
      const key = `recordings/${roomName}/${at.getTime()}-${identity.replace(":", "_")}-${event.track.sid}.ogg`;
      try {
        await lk.egress.startTrackEgress(roomName, new DirectFileOutput({ filepath: key, disableManifest: true }), event.track.sid);
        await db.query("INSERT INTO recordings (room_id, identity, track_sid, object_key) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [room.id, identity, event.track.sid, key]);
      } catch (err) {
        req.log.error({ err, roomName }, "could not start recording");
      }
    } else if (event.event === "room_finished") {
      await finalize(roomName);
    }
    return { ok: true };
  });

  // recordings of a case for case-service (which decides who may listen); one file per speaker
  app.get<{ Querystring: { caseId: string } }>("/internal/recordings", async (req) => {
    requireInternal(req);
    const { rows } = await db.query(
      `SELECT r.id, r.identity, r.object_key, r.started_at, m.sitting_id, m.label FROM recordings r JOIN rooms m ON m.id = r.room_id
       WHERE m.case_id = $1 AND r.deleted_at IS NULL ORDER BY r.started_at`,
      [req.query.caseId],
    );
    const recordings = await Promise.all(rows.map(async (r) => ({ id: String(r.id), sittingId: r.sitting_id, label: r.label, identity: r.identity, startedAt: r.started_at, url: await playUrl(r.object_key) })));
    return { recordings };
  });

  // retention: delete every file of a case (case-service checks the 3-day rule and open reports)
  app.post<{ Body: { caseId: string } }>("/internal/recordings/purge", async (req) => {
    requireInternal(req);
    const { rows } = await db.query("SELECT r.id, r.object_key FROM recordings r JOIN rooms m ON m.id = r.room_id WHERE m.case_id = $1 AND r.deleted_at IS NULL", [req.body.caseId]);
    for (const r of rows) {
      await deleteObject(r.object_key);
      await db.query("UPDATE recordings SET deleted_at = now() WHERE id = $1", [r.id]);
    }
    // the AI transcript and summary come from the recordings, so they go with them
    await db.query("DELETE FROM ai_notes WHERE case_id = $1", [req.body.caseId]);
    return { deleted: rows.length };
  });

  // ---- v5 AI notes: transcript + summary per finished sitting, for the panel only
  // rooms that ended a little while ago (egress needs a moment to close the files), have
  // recordings, and have no notes yet or failed fewer than 3 times (retried after 10 minutes)
  async function dueRooms(sittingId?: string) {
    const { rows } = await db.query(
      `SELECT m.* FROM rooms m LEFT JOIN ai_notes n ON n.room_id = m.id
       WHERE m.ended_at IS NOT NULL AND ($1::uuid IS NOT NULL OR m.ended_at < now() - interval '30 seconds')
         AND ($1::uuid IS NULL OR m.sitting_id = $1)
         AND EXISTS (SELECT 1 FROM recordings r WHERE r.room_id = m.id AND r.deleted_at IS NULL)
         AND (n.room_id IS NULL OR (n.status = 'failed' AND n.attempts < 3 AND ($1::uuid IS NOT NULL OR n.updated_at < now() - interval '10 minutes'))
              OR (n.status = 'working' AND n.updated_at < now() - interval '30 minutes'))
       ORDER BY m.ended_at LIMIT 5`,
      [sittingId ?? null],
    );
    return rows;
  }

  async function notesFor(room: Record<string, any>) {
    if (!ai) return "off";
    // claim the room so two runs never transcribe the same sitting
    const claim = await db.query(
      `INSERT INTO ai_notes (room_id, sitting_id, case_id, status, attempts) VALUES ($1,$2,$3,'working',1)
       ON CONFLICT (room_id) DO UPDATE SET status = 'working', attempts = ai_notes.attempts + 1, updated_at = now()
         WHERE ai_notes.status IN ('failed','working') RETURNING attempts`,
      [room.id, room.sitting_id, room.case_id],
    );
    if (!claim.rows[0]) return "skipped";
    try {
      const [recs, who] = await Promise.all([
        db.query("SELECT identity, object_key, started_at FROM recordings WHERE room_id = $1 AND deleted_at IS NULL ORDER BY started_at", [room.id]),
        internalCall<{ names: Record<string, string> }>(CASE_URL, `/internal/sittings/${room.sitting_id}/speakers`),
      ]);
      const tracks = recs.rows.map((r) => ({ identity: r.identity, startedAtMs: new Date(r.started_at).getTime(), audio: () => readObject(r.object_key) }));
      const n = await buildNotes(ai, tracks, who.names, room.label);
      await db.query("UPDATE ai_notes SET status = $2, transcript = $3, summary = $4, model = $5, error = NULL, updated_at = now() WHERE room_id = $1", [room.id, n.status, n.transcript, n.summary, n.model]);
      return n.status;
    } catch (err) {
      const msg = String((err as Error)?.message ?? err).slice(0, 300);
      await db.query("UPDATE ai_notes SET status = 'failed', error = $2, updated_at = now() WHERE room_id = $1", [room.id, msg]);
      app.log.warn({ room: room.name, err: msg }, "ai notes failed");
      return "failed";
    }
  }

  // the sweep calls this; tests call it with a sitting id to run one at once
  app.post<{ Body: { sittingId?: string } }>("/internal/ai-notes/run", async (req) => {
    requireInternal(req);
    const out: Record<string, string> = {};
    for (const room of await dueRooms(req.body?.sittingId)) out[room.sitting_id] = await notesFor(room);
    return { ran: out, enabled: !!ai };
  });

  app.get<{ Querystring: { caseId: string } }>("/internal/ai-notes", async (req) => {
    requireInternal(req);
    const { rows } = await db.query("SELECT sitting_id, status, transcript, summary, model, updated_at FROM ai_notes WHERE case_id = $1 ORDER BY updated_at", [req.query.caseId]);
    return { enabled: !!ai, notes: rows.map((r) => ({ sittingId: r.sitting_id, status: r.status === "failed" ? "working" : r.status, transcript: r.transcript, summary: r.summary, model: r.model, updatedAt: r.updated_at })) };
  });

  return app;
}
