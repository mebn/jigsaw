-- Only the seams still joined, so a long absence can outlast the short replay.
CREATE TABLE piece_connections (
  room_id TEXT NOT NULL,
  a INTEGER NOT NULL,
  b INTEGER NOT NULL,
  t INTEGER NOT NULL,
  player TEXT NOT NULL,
  PRIMARY KEY (room_id, a, b)
) WITHOUT ROWID;
CREATE INDEX connections_since ON piece_connections(room_id, t);
