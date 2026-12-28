/**
 * خادم اللعب الجماعي للعبة "سباق العقرب الصحراوي"
 * Express + Socket.io على المنفذ 3000
 * الخادم مرجعي (Authoritative) للترتيب، اللفات، خط النهاية، ووضع ملك التلة فقط.
 * الفيزياء تعمل محلياً على العميل (Client-side Physics) مع بثّ الحالة بمعدل 20Hz.
 */
'use strict';

const express = require('express');
const http = require('http');
const path = require('path');
const cors = require('cors');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 8;
const LAP_LENGTH = 700;
const TOTAL_LAPS = 3;
const KOTH_TARGET_SECONDS = 60;
const BROADCAST_INTERVAL_MS = 50; // 20Hz

const PLAYER_COLORS = [
  '#e03131', // أحمر ناري
  '#1971c2', // أزرق ملكي
  '#2f9e44', // أخضر زمردي
  '#f08c00', // برتقالي صحراوي
  '#7048e8', // بنفسجي
  '#0c8599', // تركوازي
  '#e64980', // وردي داكن
  '#f2c94c'  // ذهبي
];

const app = express();
app.use(cors());
app.use(express.static(path.join(__dirname)));

app.get('/health', (_req, res) => {
  res.json({ ok: true, rooms: rooms.size });
});

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

/** @type {Map<string, object>} */
const rooms = new Map();

/** توليد رمز غرفة من 6 أحرف وأرقام واضحة */
function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return rooms.has(code) ? generateRoomCode() : code;
}

/** إنشاء حالة لاعب افتراضية */
function createPlayerState(id, name, color, orderIndex) {
  const laneX = ((orderIndex % 4) - 1.5) * 4.5;
  return {
    id,
    name: String(name || `متسابق ${orderIndex + 1}`).slice(0, 18),
    color,
    x: laneX,
    y: 0,
    z: -Math.floor(orderIndex / 4) * 6,
    vx: 0,
    vy: 0,
    vz: 0,
    yaw: 0,
    speed: 0,
    distance: 0,
    lap: 1,
    rank: orderIndex + 1,
    score: 0,
    kothTime: 0,
    bestLap: null,
    lapStartTime: 0,
    finished: false,
    finishTime: null,
    joinedAt: Date.now(),
    lastUpdate: Date.now()
  };
}

/** قائمة اللاعبين المختصرة للبث */
function serializeRoom(room) {
  const list = Object.values(room.players).map((p) => ({
    id: p.id,
    name: p.name,
    color: p.color,
    rank: p.rank,
    lap: p.lap,
    score: p.score,
    kothTime: Math.round(p.kothTime * 10) / 10,
    finished: p.finished,
    finishTime: p.finishTime,
    bestLap: p.bestLap
  }));
  list.sort((a, b) => a.rank - b.rank);
  return {
    code: room.code,
    hostId: room.hostId,
    mode: room.mode,
    state: room.state,
    totalLaps: TOTAL_LAPS,
    lapLength: LAP_LENGTH,
    players: list
  };
}

/** تحديث الترتيب المرجعي داخل الغرفة */
function recomputeRanks(room) {
  const arr = Object.values(room.players);
  if (room.mode === 'koth') {
    arr.sort((a, b) => (b.kothTime - a.kothTime) || (b.distance - a.distance));
  } else {
    arr.sort((a, b) => {
      if (a.finished && b.finished) return (a.finishTime || 0) - (b.finishTime || 0);
      if (a.finished) return -1;
      if (b.finished) return 1;
      return b.distance - a.distance;
    });
  }
  arr.forEach((p, idx) => { p.rank = idx + 1; });
}

/** إنهاء السباق وإرسال النتائج النهائية للغرفة */
function finalizeRace(room, winnerId) {
  if (room.state === 'finished') return;
  room.state = 'finished';
  recomputeRanks(room);
  const nowSec = room.startTime ? (Date.now() - room.startTime) / 1000 : 0;
  const results = Object.values(room.players)
    .sort((a, b) => a.rank - b.rank)
    .map((p) => ({
      id: p.id,
      name: p.name,
      color: p.color,
      rank: p.rank,
      time: p.finishTime !== null ? p.finishTime : Math.round(nowSec * 10) / 10,
      bestLap: p.bestLap,
      score: p.score,
      kothTime: Math.round(p.kothTime * 10) / 10,
      lap: p.lap
    }));

  io.to(room.code).emit('race-finish', {
    winnerId,
    mode: room.mode,
    results
  });
}

/** بدء العدّاد التنازلي 3-2-1-GO ثم إطلاق السباق */
function startRoomCountdown(room) {
  if (room.countdownTimer) clearInterval(room.countdownTimer);
  room.state = 'countdown';
  room.startTime = null;
  const ids = Object.keys(room.players);
  ids.forEach((id, idx) => {
    const p = room.players[id];
    const laneX = ((idx % 4) - 1.5) * 4.5;
    p.x = laneX;
    p.y = 0;
    p.z = -Math.floor(idx / 4) * 6;
    p.vx = 0; p.vy = 0; p.vz = 0; p.yaw = 0;
    p.speed = 0;
    p.distance = 0;
    p.lap = 1;
    p.rank = idx + 1;
    p.score = 0;
    p.kothTime = 0;
    p.bestLap = null;
    p.lapStartTime = 0;
    p.finished = false;
    p.finishTime = null;
  });

  let count = 3;
  io.to(room.code).emit('race-start', { count, mode: room.mode, totalLaps: TOTAL_LAPS, lapLength: LAP_LENGTH });
  io.to(room.code).emit('room-update', serializeRoom(room));

  room.countdownTimer = setInterval(() => {
    count -= 1;
    if (count > 0) {
      io.to(room.code).emit('race-countdown', { count });
    } else {
      clearInterval(room.countdownTimer);
      room.countdownTimer = null;
      room.state = 'racing';
      room.startTime = Date.now();
      Object.values(room.players).forEach((p) => { p.lapStartTime = room.startTime; });
      io.to(room.code).emit('race-go', { startTime: room.startTime });
      io.to(room.code).emit('room-update', serializeRoom(room));
    }
  }, 1000);
}

/** مغادرة لاعب للغرفة مع نقل الاستضافة لأقدم لاعب */
function removePlayerFromRoom(socket) {
  const code = socket.data.roomCode;
  if (!code || !rooms.has(code)) return;
  const room = rooms.get(code);
  const removed = room.players[socket.id];
  delete room.players[socket.id];
  socket.leave(code);
  socket.data.roomCode = null;

  const remaining = Object.values(room.players).sort((a, b) => a.joinedAt - b.joinedAt);
  if (remaining.length === 0) {
    if (room.countdownTimer) clearInterval(room.countdownTimer);
    if (room.broadcastTimer) clearInterval(room.broadcastTimer);
    rooms.delete(code);
    return;
  }

  if (room.hostId === socket.id) {
    room.hostId = remaining[0].id;
    io.to(code).emit('host-changed', { hostId: room.hostId, hostName: remaining[0].name });
  }
  recomputeRanks(room);
  io.to(code).emit('player-left', { id: socket.id, name: removed ? removed.name : '' });
  io.to(code).emit('room-update', serializeRoom(room));
}

/** حلقة بثّ المواقع بمعدل 20Hz + تحديث مؤقت ملك التلة */
function ensureRoomBroadcast(room) {
  if (room.broadcastTimer) return;
  room.lastTick = Date.now();
  room.broadcastTimer = setInterval(() => {
    const now = Date.now();
    const dt = Math.min(0.2, (now - room.lastTick) / 1000);
    room.lastTick = now;

    if (room.state === 'racing') {
      recomputeRanks(room);
      if (room.mode === 'koth') {
        // منح الوقت لصاحب المركز الأول على المسار (أكبر مسافة حالية)
        const leader = Object.values(room.players).sort((a, b) => b.distance - a.distance)[0];
        if (leader) {
          leader.kothTime += dt;
          if (leader.kothTime >= KOTH_TARGET_SECONDS) {
            finalizeRace(room, leader.id);
          }
        }
      }
    }

    // إرسال حزمة مختصرة ومضغوطة (JSON بحقول قصيرة لتقليل حجم البيانات)
    const snapshot = [];
    for (const p of Object.values(room.players)) {
      snapshot.push({
        id: p.id,
        x: Math.round(p.x * 100) / 100,
        y: Math.round(p.y * 100) / 100,
        z: Math.round(p.z * 100) / 100,
        vx: Math.round(p.vx * 10) / 10,
        s: Math.round(p.speed * 10) / 10,
        d: Math.round(p.distance * 10) / 10,
        l: p.lap,
        r: p.rank,
        yw: Math.round(p.yaw * 1000) / 1000,
        sc: p.score,
        kt: Math.round(p.kothTime * 10) / 10
      });
    }
    io.to(room.code).emit('room-state', { t: now, st: room.state, p: snapshot });
  }, BROADCAST_INTERVAL_MS);
}

io.on('connection', (socket) => {
  socket.data.roomCode = null;

  /** إنشاء غرفة جديدة */
  socket.on('create-room', ({ name, mode } = {}, ack) => {
    removePlayerFromRoom(socket);
    const code = generateRoomCode();
    const room = {
      code,
      hostId: socket.id,
      mode: mode === 'koth' ? 'koth' : 'race',
      state: 'waiting',
      startTime: null,
      players: {},
      countdownTimer: null,
      broadcastTimer: null,
      lastTick: Date.now()
    };
    const p = createPlayerState(socket.id, name, PLAYER_COLORS[0], 0);
    room.players[socket.id] = p;
    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    ensureRoomBroadcast(room);

    const payload = { ok: true, code, playerId: socket.id, room: serializeRoom(room) };
    if (typeof ack === 'function') ack(payload);
    socket.emit('room-joined', payload);
  });

  /** الانضمام لغرفة موجودة */
  socket.on('join-room', ({ code, name } = {}, ack) => {
    const clean = String(code || '').trim().toUpperCase();
    const room = rooms.get(clean);
    if (!room) {
      const err = { ok: false, error: 'الغرفة غير موجودة!' };
      if (typeof ack === 'function') ack(err);
      return;
    }
    if (Object.keys(room.players).length >= MAX_PLAYERS) {
      const err = { ok: false, error: 'الغرفة ممتلئة (الحد الأقصى 8 لاعبين).' };
      if (typeof ack === 'function') ack(err);
      return;
    }
    removePlayerFromRoom(socket);
    const usedColors = new Set(Object.values(room.players).map((pl) => pl.color));
    const color = PLAYER_COLORS.find((c) => !usedColors.has(c)) || PLAYER_COLORS[0];
    const idx = Object.keys(room.players).length;
    const p = createPlayerState(socket.id, name, color, idx);
    room.players[socket.id] = p;
    socket.join(clean);
    socket.data.roomCode = clean;

    const payload = { ok: true, code: clean, playerId: socket.id, room: serializeRoom(room) };
    if (typeof ack === 'function') ack(payload);
    socket.emit('room-joined', payload);
    io.to(clean).emit('room-update', serializeRoom(room));
  });

  /** تغيير نمط السباق من المضيف */
  socket.on('set-mode', ({ mode } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id || room.state === 'racing') return;
    room.mode = mode === 'koth' ? 'koth' : 'race';
    io.to(room.code).emit('room-update', serializeRoom(room));
  });

  /** مغادرة الغرفة */
  socket.on('leave-room', () => removePlayerFromRoom(socket));

  /** بدء السباق للجميع في الغرفة */
  socket.on('race-start', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id) return;
    startRoomCountdown(room);
  });

  /** إعادة السباق للجميع في نفس الغرفة */
  socket.on('race-restart', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    startRoomCountdown(room);
  });

  /** استقبال حركة اللاعب (حقول مختصرة أو كاملة) */
  socket.on('player-move', (data) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || !data) return;
    const p = room.players[socket.id];
    if (!p) return;

    const x = Number(data.x ?? p.x);
    const y = Number(data.y ?? p.y);
    const z = Number(data.z ?? p.z);
    const vx = Number(data.vx ?? p.vx);
    const vy = Number(data.vy ?? p.vy);
    const vz = Number(data.vz ?? p.vz);
    const speed = Number(data.s ?? data.speed ?? p.speed);
    const distance = Number(data.d ?? data.distance ?? p.distance);
    const yaw = Number(data.yw ?? data.yaw ?? p.yaw);
    const score = Number(data.sc ?? data.score ?? p.score);

    // تحقق بسيط من الحدود لمنع الغش
    p.x = Math.max(-22, Math.min(22, Number.isFinite(x) ? x : p.x));
    p.y = Math.max(-2, Math.min(35, Number.isFinite(y) ? y : p.y));
    p.z = Number.isFinite(z) ? z : p.z;
    p.vx = Number.isFinite(vx) ? vx : 0;
    p.vy = Math.max(-28, Math.min(28, Number.isFinite(vy) ? vy : 0));
    p.vz = Number.isFinite(vz) ? vz : 0;
    p.speed = Math.max(0, Math.min(180, Number.isFinite(speed) ? speed : 0));
    p.yaw = Number.isFinite(yaw) ? yaw : 0;
    p.score = Number.isFinite(score) ? Math.max(p.score, score) : p.score;
    p.lastUpdate = Date.now();

    if (room.state === 'racing' && Number.isFinite(distance)) {
      p.distance = Math.max(p.distance, distance);
      const calcLap = Math.min(TOTAL_LAPS, Math.floor(p.distance / LAP_LENGTH) + 1);
      if (calcLap > p.lap) {
        const now = Date.now();
        const lapDur = p.lapStartTime ? Math.round(((now - p.lapStartTime) / 1000) * 10) / 10 : null;
        if (lapDur !== null && (p.bestLap === null || lapDur < p.bestLap)) p.bestLap = lapDur;
        p.lapStartTime = now;
        p.lap = calcLap;
      }
      if (room.mode === 'race' && !p.finished && p.distance >= LAP_LENGTH * TOTAL_LAPS) {
        const now = Date.now();
        const lapDur = p.lapStartTime ? Math.round(((now - p.lapStartTime) / 1000) * 10) / 10 : null;
        if (lapDur !== null && (p.bestLap === null || lapDur < p.bestLap)) p.bestLap = lapDur;
        p.finished = true;
        p.finishTime = room.startTime ? Math.round(((now - room.startTime) / 1000) * 10) / 10 : 0;
        recomputeRanks(room);
        // عند وصول أول لاعب، سجّل ترتيب الجميع وأرسل النتائج النهائية
        finalizeRace(room, p.id);
      }
    }
  });

  /** إرسال حدث طرطشة الماء فقط بدون جسيمات ثقيلة */
  socket.on('splash-event', (ev) => {
    const code = socket.data.roomCode;
    if (!code || !ev) return;
    socket.to(code).emit('splash-event', {
      id: socket.id,
      x: Number(ev.x) || 0,
      z: Number(ev.z) || 0
    });
  });

  /** دردشة سريعة (فقاعة فوق السيارة لمدة ثانيتين) */
  socket.on('quick-chat', ({ msg } = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const p = room.players[socket.id];
    const allowed = ['استعد!', 'أحسنت!', 'تباً!', 'أسرع!'];
    if (!p || !allowed.includes(msg)) return;
    io.to(room.code).emit('quick-chat', { id: socket.id, name: p.name, msg });
  });

  socket.on('disconnect', () => removePlayerFromRoom(socket));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`🏁 خادم سباق العقرب الصحراوي يعمل على: http://localhost:${PORT}`);
});
