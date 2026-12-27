import Fastify from "fastify";
import type pg from "pg";
import { AccessToken, DirectFileOutput, EgressClient, RoomServiceClient, TrackType, WebhookReceiver } from "livekit-server-sdk";
import { errorHandler, HttpError, requireInternal } from "./http/auth.js";
import { internalCall } from "./http/internal-client.js";
import { deleteObject, playUrl } from "./s3.js";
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

export function buildApp(db: pg.Pool, lk: LiveKit) {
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
    return { deleted: rows.length };
  });

  return app;
}
