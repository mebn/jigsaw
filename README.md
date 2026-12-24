# Jigsaw

A multiplayer jigsaw puzzle app, written in TypeScript. The frontend is React, built with Vite. The backend is a small JSON and WebSocket API backed by SQLite, which runs as a Vite plugin (`server/api.ts`), so there is no separate backend process to start.

https://github.com/user-attachments/assets/e7aee30f-cdcd-469a-b9dd-854b7db83120


## Requirements

- Node.js 22.13 or newer (the server uses the built-in `node:sqlite` module)
- npm

## Running the server

Install dependencies first:

```sh
npm install
```

### Development

```sh
npm run dev
```

Starts the Vite dev server with hot reload at http://localhost:5173. The `--host` flag is set, so it is also reachable from other devices on your network.

### Production

```sh
npm run start
```

Builds the app into `dist/` and serves it with `vite preview` at http://localhost:4173, also listening on all network interfaces.

To use a different port, pass it after `--`, for example `npm run dev -- --port 3000`.

### Type checking

```sh
npm run typecheck
```

Vite only strips the types when it builds or serves the app, so type errors don't stop it. Run this to check them.

## Data

- The SQLite database lives at `data/puzzle.db` and is created automatically on first start. The `data/` directory is git ignored.
- The API is served under `/api`, with the WebSocket endpoint at `/api/ws`, whose messages are protobuf (see `shared/wire.ts`).
- Schema migrations in `server/migrations/` run automatically, in order, each time the server starts. See `AGENTS.md` for the rules on adding migrations.

## Email

Players stay logged in on the browser they picked a name in, and can add an email and password to log in anywhere else. No email is ever sent.

## Behind a proxy

The server limits wrong logins, new players and new jigsaws per address. Behind a reverse proxy or CDN every request comes from the proxy's address, so set `CLIENT_IP_HEADER` to the header the proxy puts the player's own address in, such as `CF-Connecting-IP` behind Cloudflare. Only set it when the server can't be reached around the proxy, since anyone who can reach it directly could write the header themselves.
