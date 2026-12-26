CREATE TABLE rooms (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sitting_id UUID NOT NULL UNIQUE,
  case_id UUID NOT NULL,
  name TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  planned_minutes INT NOT NULL,
  expected_experts UUID[] NOT NULL,
  expected_parties UUID[] NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at TIMESTAMPTZ,
  billable_minutes INT
);
CREATE INDEX rooms_open_idx ON rooms (started_at) WHERE ended_at IS NULL;

CREATE TABLE presence (
  id BIGSERIAL PRIMARY KEY,
  room_id UUID NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  identity TEXT NOT NULL,
  joined_at TIMESTAMPTZ NOT NULL,
  left_at TIMESTAMPTZ
);
CREATE INDEX presence_room_idx ON presence (room_id, identity);

CREATE TABLE recordings (
  id BIGSERIAL PRIMARY KEY,
  room_id UUID NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  identity TEXT NOT NULL,
  track_sid TEXT NOT NULL UNIQUE,
  object_key TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ
);
CREATE INDEX recordings_room_idx ON recordings (room_id);
