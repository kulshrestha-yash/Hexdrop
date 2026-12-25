# HexDrop

HexDrop is a real-time multiplayer arena game built with Node.js, Express, Socket.IO, and Canvas. Players share a hex-tile arena; tiles collapse after being stepped on. Collect glowing orbs for an overdrive boost or a charged forward tile splash.

## Run locally

1. Install Node.js 18 or newer.
2. In the project directory, run `npm ci`.
3. Run `npm start`.
4. Open [http://localhost:3000](http://localhost:3000) in a browser.

Invite another player with the room code or the Copy link button. A round begins when at least two players are in the lobby.

## Deploy to Render

### Blueprint deploy (recommended)

1. Push this project to a GitHub repository, including `package-lock.json` and `render.yaml`. Do not commit `node_modules`.
2. In the Render Dashboard, choose **New → Blueprint** and connect the repository.
3. Review the `hexdrop` web service from `render.yaml`, then create/deploy it.
4. When the deploy finishes, open the `onrender.com` URL shown in the service dashboard and share a room invite.

The Blueprint installs locked dependencies with `npm ci`, starts the app with `npm start`, and checks `/healthz` for service health. Render supplies the `PORT` environment variable; the server listens on that port and on `0.0.0.0`.

### Manual web-service setup

If you are not using the Blueprint, create a **Web Service** from the repository and configure:

| Setting | Value |
| --- | --- |
| Runtime | Node |
| Build command | `npm ci` |
| Start command | `npm start` |
| Health check path | `/healthz` |

No environment variables are required.

## Hosting notes

- Keep this app on a single Render instance: active rooms and player state are held in memory and are not shared between instances.
- Rooms are ephemeral. Deploys, restarts, or instance sleep clear active matches; players can rejoin using a new room.
- Socket.IO uses WebSocket connections for real-time play. Use a Render **Web Service**, not a static-site service.

## Controls

- Move: **WASD** or **arrow keys** (mobile: joystick)
- Dash: **Space** (mobile: Dash button)
- Activate a collected tile-splash charge: **E** (mobile: Splash button)
