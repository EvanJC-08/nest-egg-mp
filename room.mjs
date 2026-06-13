// Authoritative multiplayer room logic — the single source of truth for a
// shared game. Transport-agnostic and dependency-free: the same code runs in
// the Cloudflare Durable Object (the live authority), in the browser (for
// local same-machine testing), and in the headless JXA test harness.
//
// The world itself is NOT stored here — it's deterministic from (seed + day),
// so every client recomputes it locally. The room owns only what must be
// shared: the clock, the players, their reported net worth, pending deals,
// chat, and the end condition.
export const MPRoom = {
  // ---- lifecycle ----
  create({ seed, hostId, hostName, tickSeconds = 20, window = null, end = null }) {
    const room = {
      version: 1,
      seed: String(seed),
      hostId,
      status: 'lobby', // lobby | running | paused | ended
      // clock: world day = floor(accumSec / tickSeconds); only accumulates
      // while running AND inside the active window.
      clock: { tickSeconds, accumSec: 0, lastMs: null, lastInWindow: false, maxStepSec: 90 },
      // active window in UTC hours [startHour, endHour); null = always on
      window: window, // e.g. { startHour: 19, endHour: 22 }
      end: end,       // e.g. { type: 'simday', value: 7300 } | { type: 'manual' }
      players: {},    // id -> { name, online, joinedDay, netWorth, lastDay }
      deals: [],      // proposed player-to-player transactions
      chat: [],
      nextDealId: 1,
      winner: null,
    };
    this.join(room, hostId, hostName);
    return room;
  },

  join(room, id, name) {
    if (!room.players[id]) {
      room.players[id] = {
        name: String(name || 'Player').slice(0, 24),
        online: true, joinedDay: this.currentDay(room), netWorth: 0, lastDay: this.currentDay(room),
      };
    } else {
      room.players[id].online = true;
      room.players[id].name = String(name || room.players[id].name).slice(0, 24);
    }
    return room.players[id];
  },

  setOnline(room, id, online) { if (room.players[id]) room.players[id].online = !!online; },

  // ---- clock ----
  // UTC-hour window check. A window like {19,22} is active 19:00–21:59 UTC.
  // A window that wraps midnight (start > end) is handled too.
  inWindow(room, nowMs) {
    if (!room.window) return true;
    const h = new Date(nowMs).getUTCHours() + new Date(nowMs).getUTCMinutes() / 60;
    const { startHour: s, endHour: e } = room.window;
    return s <= e ? (h >= s && h < e) : (h >= s || h < e);
  },

  // Call periodically (DO alarm / host loop). Accumulates active time so the
  // day only advances while running. Time is credited only when *both* this
  // tick and the previous one fell inside the active window, so crossing a
  // window boundary never credits out-of-window time. The delta is clamped
  // so a long hibernation gap can't dump hours of credit at once.
  tickClock(room, nowMs) {
    const here = this.inWindow(room, nowMs);
    if (room.status === 'running' && room.clock.lastMs != null && here && room.clock.lastInWindow) {
      const dt = Math.min(Math.max(0, (nowMs - room.clock.lastMs) / 1000), room.clock.maxStepSec);
      room.clock.accumSec += dt;
    }
    room.clock.lastMs = nowMs;
    room.clock.lastInWindow = room.status === 'running' && here;
  },

  currentDay(room) {
    return Math.floor(room.clock.accumSec / room.clock.tickSeconds);
  },

  start(room, nowMs) { room.status = 'running'; room.clock.lastMs = nowMs; room.clock.lastInWindow = this.inWindow(room, nowMs); },
  pause(room, nowMs) { this.tickClock(room, nowMs); room.status = 'paused'; room.clock.lastInWindow = false; },
  resume(room, nowMs) { room.status = 'running'; room.clock.lastMs = nowMs; room.clock.lastInWindow = this.inWindow(room, nowMs); },

  // ---- leaderboard (the win condition) ----
  // Clients report their locally computed net worth; the room ranks them.
  // (Trust model for a friends game; server-side validation is a later pass.)
  reportNetWorth(room, id, nw, day) {
    const p = room.players[id];
    if (!p) return;
    p.netWorth = Math.round(nw);
    if (day != null) p.lastDay = day;
  },

  leaderboard(room) {
    return Object.entries(room.players)
      .map(([id, p]) => ({ id, name: p.name, netWorth: p.netWorth, online: p.online }))
      .sort((a, b) => b.netWorth - a.netWorth);
  },

  // ---- player-to-player deals (the heart of phase 3) ----
  // kind: 'invest' (fund another player's business/project for equity),
  //       'syndicate' (join their RE deal as an LP),
  //       'sell' (transfer an asset for cash), 'loan' (lend cash at a rate).
  // terms is an opaque payload the engine adapter interprets on each side.
  proposeDeal(room, { from, to, kind, terms, expiresDay }) {
    if (!room.players[from] || !room.players[to]) return { ok: false, msg: 'Unknown player.' };
    const deal = {
      id: room.nextDealId++, from, to, kind, terms: terms || {},
      status: 'pending', proposedDay: this.currentDay(room),
      expiresDay: expiresDay != null ? expiresDay : this.currentDay(room) + 60,
    };
    room.deals.push(deal);
    return { ok: true, deal };
  },

  respondDeal(room, dealId, accept, byId) {
    const d = room.deals.find((x) => x.id === dealId);
    if (!d) return { ok: false, msg: 'Deal not found.' };
    if (d.to !== byId) return { ok: false, msg: 'Only the recipient can respond.' };
    if (d.status !== 'pending') return { ok: false, msg: 'Deal is no longer open.' };
    d.status = accept ? 'accepted' : 'declined';
    return { ok: true, deal: d };
  },

  cancelDeal(room, dealId, byId) {
    const d = room.deals.find((x) => x.id === dealId);
    if (d && d.from === byId && d.status === 'pending') { d.status = 'cancelled'; return { ok: true }; }
    return { ok: false };
  },

  expireDeals(room) {
    const day = this.currentDay(room);
    for (const d of room.deals) if (d.status === 'pending' && day >= d.expiresDay) d.status = 'expired';
    // keep the log bounded
    if (room.deals.length > 400) room.deals = room.deals.slice(-300);
  },

  pendingDealsFor(room, id) {
    return room.deals.filter((d) => d.status === 'pending' && (d.to === id || d.from === id));
  },

  // ---- chat ----
  postChat(room, id, text) {
    const p = room.players[id];
    if (!p || !text) return;
    room.chat.push({ day: this.currentDay(room), from: p.name, text: String(text).slice(0, 280) });
    if (room.chat.length > 300) room.chat.shift();
  },

  // ---- end condition ----
  checkEnd(room) {
    if (room.status === 'ended' || !room.end) return false;
    const day = this.currentDay(room);
    let done = false;
    if (room.end.type === 'simday') done = day >= room.end.value;
    if (done) {
      room.status = 'ended';
      room.winner = this.leaderboard(room)[0] || null;
    }
    return done;
  },

  endNow(room) {
    room.status = 'ended';
    room.winner = this.leaderboard(room)[0] || null;
  },
};

// Make it usable from a classic <script> too (browser local-test transport).
if (typeof globalThis !== 'undefined') {
  globalThis.WB = globalThis.WB || {};
  globalThis.WB.MPRoom = MPRoom;
}
