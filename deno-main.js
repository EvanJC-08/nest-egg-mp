// Nest Egg multiplayer — Deno Deploy server.
// The live authority for a shared game: WebSocket fan-out + the active-window
// clock + persistence in Deno KV (so a room survives everyone disconnecting).
//
// ⚠️ Can't be tested in this repo (no Node/Deno here). The room logic in
// room.mjs IS tested headlessly; this is the networking shell around it.
//
// Deploy: point Deno Deploy at this file as the entry point (see DEPLOY.md).
import { MPRoom } from './room.mjs';

const kv = await Deno.openKv();

// Per-isolate live state. Deno KV is the source of truth; this is just the
// sockets currently attached to this isolate plus a cached room object.
const local = new Map(); // code -> { sockets:Set, room, timer, watching }

const roomKey = (code) => ['room', code];
const getRoom = async (code) => (await kv.get(roomKey(code))).value || null;
const putRoom = async (code, room) => { await kv.set(roomKey(code), room); };

function ensureLocal(code) {
  let e = local.get(code);
  if (e) return e;
  e = { sockets: new Set(), room: null, timer: null, watching: false };
  local.set(code, e);
  // Watch the KV key so changes made by *other* isolates are pushed to the
  // sockets connected here too (cross-isolate sync for a shared room).
  (async () => {
    e.watching = true;
    for await (const [entry] of kv.watch([roomKey(code)])) {
      if (entry.value) { e.room = entry.value; broadcast(code); }
    }
  })();
  return e;
}

function broadcast(code) {
  const e = local.get(code);
  if (!e || !e.room) return;
  const r = e.room;
  const payload = JSON.stringify({
    t: 'state',
    status: r.status, seed: r.seed, hostId: r.hostId,
    day: MPRoom.currentDay(r), window: r.window,
    leaderboard: MPRoom.leaderboard(r),
    deals: r.deals.filter((d) => d.status === 'pending'),
    chat: r.chat.slice(-50),
    winner: r.winner,
  });
  for (const ws of e.sockets) { try { ws.send(payload); } catch { /* dropped */ } }
}

// While anyone is connected, tick the clock on a short cadence. (Between
// sessions, with nobody connected, the world is frozen — which is exactly
// what the active-window model wants.)
function startTimer(code) {
  const e = local.get(code);
  if (e.timer) return;
  e.timer = setInterval(async () => {
    if (e.sockets.size === 0) { clearInterval(e.timer); e.timer = null; return; }
    e.room = (await getRoom(code)) || e.room;
    if (!e.room) return;
    MPRoom.tickClock(e.room, Date.now());
    MPRoom.expireDeals(e.room);
    MPRoom.checkEnd(e.room);
    await putRoom(code, e.room);
    broadcast(code);
  }, 5000);
}

async function onMessage(code, ws, raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }
  const e = ensureLocal(code);
  e.room = (await getRoom(code)) || e.room;

  switch (msg.t) {
    case 'create':
      if (!e.room) {
        e.room = MPRoom.create({
          seed: msg.seed, hostId: msg.playerId, hostName: msg.name,
          tickSeconds: msg.tickSeconds || 20, window: msg.window || null, end: msg.end || null,
        });
      }
      ws.pid = msg.playerId;
      MPRoom.join(e.room, msg.playerId, msg.name);
      break;
    case 'join':
      if (!e.room) return ws.send(JSON.stringify({ t: 'error', msg: 'No such room yet.' }));
      ws.pid = msg.playerId;
      MPRoom.join(e.room, msg.playerId, msg.name);
      break;
    case 'nw': if (e.room) MPRoom.reportNetWorth(e.room, ws.pid, msg.netWorth, msg.day); break;
    case 'start': if (e.room && ws.pid === e.room.hostId) MPRoom.start(e.room, Date.now()); break;
    case 'pause': if (e.room && ws.pid === e.room.hostId) MPRoom.pause(e.room, Date.now()); break;
    case 'resume': if (e.room && ws.pid === e.room.hostId) MPRoom.resume(e.room, Date.now()); break;
    case 'deal': if (e.room) MPRoom.proposeDeal(e.room, { ...msg.deal, from: ws.pid }); break;
    case 'dealResp': if (e.room) MPRoom.respondDeal(e.room, msg.dealId, msg.accept, ws.pid); break;
    case 'chat': if (e.room) MPRoom.postChat(e.room, ws.pid, msg.text); break;
    default: break;
  }
  if (e.room) { await putRoom(code, e.room); broadcast(code); }
}

function onClose(code, ws) {
  const e = local.get(code);
  if (!e) return;
  e.sockets.delete(ws);
  if (e.room && ws.pid && e.room.players[ws.pid]) {
    MPRoom.setOnline(e.room, ws.pid, false);
    putRoom(code, e.room).then(() => broadcast(code));
  }
}

Deno.serve((req) => {
  const url = new URL(req.url);
  const parts = url.pathname.split('/').filter(Boolean); // ["room", "<code>"]
  if (parts[0] !== 'room' || !parts[1]) {
    return new Response('Nest Egg multiplayer is running. Connect a client to /room/<code>.', { status: 200 });
  }
  if (req.headers.get('upgrade') !== 'websocket') {
    return new Response('expected a websocket connection', { status: 426 });
  }
  const code = parts[1].toUpperCase();
  const { socket, response } = Deno.upgradeWebSocket(req);
  const e = ensureLocal(code);
  socket.pid = null;
  socket.addEventListener('open', () => { e.sockets.add(socket); startTimer(code); });
  socket.addEventListener('message', (ev) => onMessage(code, socket, ev.data));
  socket.addEventListener('close', () => onClose(code, socket));
  socket.addEventListener('error', () => onClose(code, socket));
  return response;
});
