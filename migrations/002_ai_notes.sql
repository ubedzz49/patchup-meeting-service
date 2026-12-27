-- v5: an AI transcript and summary per sitting, private to the panel. Built from the per-speaker
-- recordings and deleted with them (3 days after the last meeting unless a report is open)
CREATE TABLE ai_notes (
  room_id UUID PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
  sitting_id UUID NOT NULL,
  case_id UUID NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('working','done','empty','failed')),
  transcript TEXT,
  summary TEXT,
  model TEXT,
  attempts INT NOT NULL DEFAULT 0,
  error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ai_notes_case_idx ON ai_notes (case_id);
