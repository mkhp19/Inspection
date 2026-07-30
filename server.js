'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');

const PORT = process.env.PORT || 3000;

// ---------------------------------------------------------------------------
// Static file serving (single page client)
// ---------------------------------------------------------------------------

const PUBLIC_DIR = path.join(__dirname, 'public');
const INDEX_HTML = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'));

const server = http.createServer((req, res) => {
  // Everything is served from the one page; the client does its own routing
  // based on the ?room= query string, so any GET just returns index.html.
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(INDEX_HTML);
});

const wss = new WebSocket.Server({ server });

// ---------------------------------------------------------------------------
// Game constants
// ---------------------------------------------------------------------------

const ROLES = ['mizazaru', 'kikazaru', 'iwazaru']; // 見ざる, 聞かざる, 言わざる — assigned in join order
const ROLE_LABEL = {
  mizazaru: '見ざる',
  kikazaru: '聞かざる',
  iwazaru: '言わざる',
  spectator: '観戦',
};
const WIRE_COLOR_POOL = ['red', 'blue', 'yellow', 'green', 'white', 'purple'];
const WIRE_COUNT = 4;
const MAX_MISSES = 3;
const GAME_DURATION_SEC = 240;
const MANUAL_TEXT =
  'シリアル番号の各桁の合計が奇数なら → 黄色いワイヤーを切れ。黄色が無ければ一番左のワイヤーを切れ。\n' +
  '合計が偶数なら → 青いワイヤーを切れ。青が無ければ一番右のワイヤーを切れ。';

const ALLOWED_SIGNALS = new Set([
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
  '🔴', '🔵', '🟡', '🟢', '⚪', '🟣',
  '👍', '👎', '❓', '❗', '⬅️', '➡️', '✅', '❌',
]);

const CHAT_MAX_LEN = 300;
const ROOM_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const ROOM_STALE_MS = 30 * 60 * 1000;

// ---------------------------------------------------------------------------
// Room state
// ---------------------------------------------------------------------------

/** @type {Map<string, Room>} */
const rooms = new Map();

function makeId(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}

function pickWires() {
  const shuffled = [...WIRE_COLOR_POOL].sort(() => Math.random() - 0.5);
  return shuffled.slice(0, WIRE_COUNT);
}

function pickSerial() {
  let serial = '';
  for (let i = 0; i < 6; i++) serial += String(Math.floor(Math.random() * 10));
  return serial;
}

function computeCorrectIndex(wires, serial) {
  const digitSum = serial.split('').reduce((sum, d) => sum + Number(d), 0);
  const isOdd = digitSum % 2 === 1;
  const targetColor = isOdd ? 'yellow' : 'blue';
  const idx = wires.indexOf(targetColor);
  if (idx !== -1) return idx;
  return isOdd ? 0 : wires.length - 1;
}

function newBomb() {
  const wires = pickWires();
  const serial = pickSerial();
  const correctIndex = computeCorrectIndex(wires, serial);
  return { wires, serial, correctIndex, cutWires: [] };
}

class Room {
  constructor(id) {
    this.id = id;
    this.players = []; // { id, name, role, ws, connected, restartReady }
    this.status = 'waiting'; // waiting | playing | won | lost
    this.misses = 0;
    this.bomb = newBomb();
    this.chat = [];
    this.signals = [];
    this.timeRemaining = GAME_DURATION_SEC;
    this.timer = null;
    this.endReason = null;
    this.lastActivity = Date.now();
  }

  touch() {
    this.lastActivity = Date.now();
  }

  assignedPlayers() {
    return this.players.filter((p) => p.role !== 'spectator');
  }

  findPlayer(id) {
    return this.players.find((p) => p.id === id);
  }

  startGame() {
    this.status = 'playing';
    this.misses = 0;
    this.bomb = newBomb();
    this.chat = [];
    this.signals = [];
    this.timeRemaining = GAME_DURATION_SEC;
    this.endReason = null;
    this.players.forEach((p) => (p.restartReady = false));
    this.clearTimer();
    this.timer = setInterval(() => this.tick(), 1000);
  }

  clearTimer() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  tick() {
    if (this.status !== 'playing') {
      this.clearTimer();
      return;
    }
    this.timeRemaining -= 1;
    if (this.timeRemaining <= 0) {
      this.timeRemaining = 0;
      this.status = 'lost';
      this.endReason = 'timeout';
      this.clearTimer();
    }
    broadcastRoom(this);
  }

  cutWire(player, index) {
    if (this.status !== 'playing') return;
    if (player.role !== 'kikazaru' && player.role !== 'iwazaru') return;
    if (!Number.isInteger(index) || index < 0 || index >= this.bomb.wires.length) return;
    if (this.bomb.cutWires.includes(index)) return;

    this.bomb.cutWires.push(index);

    if (index === this.bomb.correctIndex) {
      this.status = 'won';
      this.endReason = 'defused';
      this.clearTimer();
    } else {
      this.misses += 1;
      if (this.misses >= MAX_MISSES) {
        this.status = 'lost';
        this.endReason = 'exploded';
        this.clearTimer();
      }
    }
    this.touch();
    broadcastRoom(this);
  }

  sendChat(player, text) {
    if (player.role === 'iwazaru') return; // server-side enforced, not just UI
    if (player.role === 'spectator') return;
    if (typeof text !== 'string') return;
    const trimmed = text.trim().slice(0, CHAT_MAX_LEN);
    if (!trimmed) return;
    this.chat.push({
      id: makeId(6),
      from: player.id,
      fromName: player.name,
      fromRole: player.role,
      text: trimmed,
      ts: Date.now(),
    });
    this.touch();
    broadcastRoom(this);
  }

  sendSignal(player, value) {
    if (player.role === 'spectator') return;
    if (!ALLOWED_SIGNALS.has(value)) return;
    this.signals.push({
      id: makeId(6),
      from: player.id,
      fromName: player.name,
      fromRole: player.role,
      value,
      ts: Date.now(),
    });
    this.touch();
    broadcastRoom(this);
  }

  toggleRestartReady(player) {
    if (this.status !== 'won' && this.status !== 'lost') return;
    if (player.role === 'spectator') return;
    player.restartReady = !player.restartReady;
    this.touch();

    const connectedAssigned = this.assignedPlayers().filter((p) => p.connected);
    const allReady =
      connectedAssigned.length >= 1 &&
      connectedAssigned.length === this.assignedPlayers().length &&
      connectedAssigned.every((p) => p.restartReady);

    if (allReady) {
      this.startGame();
    } else {
      broadcastRoom(this);
    }
  }
}

function getOrCreateRoom(roomId) {
  let room = rooms.get(roomId);
  if (!room) {
    room = new Room(roomId);
    rooms.set(roomId, room);
  }
  return room;
}

// ---------------------------------------------------------------------------
// State serialization (per-viewer masking happens here)
// ---------------------------------------------------------------------------

function publicPlayerList(room) {
  return room.players.map((p) => ({
    id: p.id,
    name: p.name,
    role: p.role,
    connected: p.connected,
    restartReady: !!p.restartReady,
  }));
}

function buildBombView(room, viewer) {
  const ended = room.status === 'won' || room.status === 'lost';
  const base = {
    cutWires: room.bomb.cutWires,
    wires: null,
    serial: null,
    manual: null,
  };

  if (ended) {
    // Full reveal for everyone once the game is decided.
    base.wires = room.bomb.wires;
    base.serial = room.bomb.serial;
    base.manual = MANUAL_TEXT;
    base.correctIndex = room.bomb.correctIndex;
    return base;
  }

  if (viewer.role === 'mizazaru') {
    base.manual = MANUAL_TEXT;
  } else if (viewer.role === 'kikazaru' || viewer.role === 'iwazaru' || viewer.role === 'spectator') {
    base.wires = room.bomb.wires;
    base.serial = room.bomb.serial;
  }
  return base;
}

function buildChatView(room, viewer) {
  return room.chat.map((m) => {
    if (viewer.role === 'kikazaru' && m.from !== viewer.id) {
      return { id: m.id, from: null, fromName: '???', fromRole: '???', text: '(受信できません)', ts: m.ts, masked: true };
    }
    return { id: m.id, from: m.from, fromName: m.fromName, fromRole: m.fromRole, text: m.text, ts: m.ts, masked: false };
  });
}

function buildStateFor(room, viewer) {
  return {
    type: 'state',
    room: room.id,
    you: {
      id: viewer.id,
      name: viewer.name,
      role: viewer.role,
      connected: viewer.connected,
      canCutWire: viewer.role === 'kikazaru' || viewer.role === 'iwazaru',
      canChat: viewer.role === 'mizazaru' || viewer.role === 'kikazaru',
      restartReady: !!viewer.restartReady,
    },
    players: publicPlayerList(room),
    status: room.status,
    misses: room.misses,
    maxMisses: MAX_MISSES,
    timeRemaining: room.timeRemaining,
    duration: GAME_DURATION_SEC,
    bomb: buildBombView(room, viewer),
    chat: buildChatView(room, viewer),
    signals: room.signals,
    endReason: room.endReason,
  };
}

function sendTo(player, obj) {
  if (player.ws && player.ws.readyState === WebSocket.OPEN) {
    player.ws.send(JSON.stringify(obj));
  }
}

function broadcastRoom(room) {
  room.players.forEach((p) => sendTo(p, buildStateFor(room, p)));
}

// ---------------------------------------------------------------------------
// WebSocket connection handling
// ---------------------------------------------------------------------------

wss.on('connection', (ws) => {
  let boundPlayer = null;
  let boundRoom = null;

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch (e) {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'join') {
      handleJoin(ws, msg, (player, room) => {
        boundPlayer = player;
        boundRoom = room;
      });
      return;
    }

    // All other actions require a bound player/room from a prior join.
    if (!boundPlayer || !boundRoom) return;

    switch (msg.type) {
      case 'cutWire':
        boundRoom.cutWire(boundPlayer, msg.index);
        break;
      case 'sendChat':
        boundRoom.sendChat(boundPlayer, msg.text);
        break;
      case 'sendSignal':
        boundRoom.sendSignal(boundPlayer, msg.value);
        break;
      case 'restartReady':
        boundRoom.toggleRestartReady(boundPlayer);
        break;
      default:
        break;
    }
  });

  ws.on('close', () => {
    if (boundPlayer && boundRoom) {
      // Only mark disconnected if this socket is still the active one for
      // the player (an old socket closing after a reconnect must not undo it).
      if (boundPlayer.ws === ws) {
        boundPlayer.connected = false;
        boundRoom.touch();
        broadcastRoom(boundRoom);
      }
    }
  });

  function handleJoin(ws, msg, bind) {
    const roomId = String(msg.room || '').trim().slice(0, 64);
    if (!roomId) {
      ws.send(JSON.stringify({ type: 'error', message: 'ルームIDが不正です' }));
      return;
    }
    const room = getOrCreateRoom(roomId);
    room.touch();

    let player = null;

    if (msg.playerId) {
      player = room.findPlayer(String(msg.playerId));
    }

    if (player) {
      // Reconnect: rebind socket, keep role/history.
      player.ws = ws;
      player.connected = true;
      if (msg.name) player.name = String(msg.name).slice(0, 24);
    } else {
      const assignedCount = room.assignedPlayers().length;
      const name = (msg.name && String(msg.name).slice(0, 24)) || null;
      let role = 'spectator';
      if (assignedCount < ROLES.length) {
        role = ROLES[assignedCount];
      }
      player = {
        id: makeId(8),
        name: name || ROLE_LABEL[role] + (role === 'spectator' ? assignedCount : ''),
        role,
        ws,
        connected: true,
        restartReady: false,
      };
      room.players.push(player);

      if (room.status === 'waiting' && room.assignedPlayers().length === ROLES.length) {
        room.startGame();
      }
    }

    bind(player, room);
    sendTo(player, { type: 'joined', playerId: player.id, room: room.id, role: player.role });
    broadcastRoom(room);
  }
});

// ---------------------------------------------------------------------------
// Periodic cleanup of long-dead rooms
// ---------------------------------------------------------------------------

setInterval(() => {
  const now = Date.now();
  for (const [id, room] of rooms) {
    const anyConnected = room.players.some((p) => p.connected);
    if (!anyConnected && now - room.lastActivity > ROOM_STALE_MS) {
      room.clearTimer();
      rooms.delete(id);
    }
  }
}, ROOM_CLEANUP_INTERVAL_MS);

server.listen(PORT, () => {
  console.log(`見ざる聞かざる言わざる 爆弾解除ゲーム サーバー起動: http://localhost:${PORT}`);
});
