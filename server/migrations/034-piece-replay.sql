-- Recent drops, in reverse: one set of previous piece positions per move.
-- end_cell counts changed cells so large grid sorts also consume the history budget.
CREATE TABLE piece_replay (
  room_id TEXT NOT NULL,
  end_cell INTEGER NOT NULL,
  t INTEGER NOT NULL,
  player TEXT NOT NULL,
  joins INTEGER NOT NULL,
  poses TEXT NOT NULL,
  PRIMARY KEY (room_id, end_cell)
) WITHOUT ROWID;
