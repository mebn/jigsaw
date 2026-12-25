-- Passphrases are gone: every browser now keeps a random login token (sessions.token). Browsers
-- logged in with a passphrase still hold it, and must stay logged in, so each passphrase's hash
-- (made the same way as a token's) becomes a login token. A browser swaps it for a random one the
-- next time it opens the page (see the login action in server/players.ts). created = 0 marks
-- these rows; every other one has the time it was made. players.secret is no longer used.
INSERT OR IGNORE INTO sessions (token, player_id, created)
SELECT secret, id, 0 FROM players WHERE secret IS NOT NULL;
UPDATE players SET secret = NULL WHERE secret IS NOT NULL;
