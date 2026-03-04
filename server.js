const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const crypto = require('crypto');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// Serve static files from "public" folder
app.use(express.static(path.join(__dirname, 'public')));

// Store active game rooms
// Each room: { players: [socketId1, socketId2], names: {socketId: name}, choices: {socketId: choice}, scores: {socketId: number}, targetScore: number }
const rooms = {};

function generateRoomCode() {
  return crypto.randomBytes(3).toString('hex'); // 6-char code like "a3f2b1"
}

function determineWinner(choice1, choice2) {
  if (choice1 === choice2) return 'draw';
  const wins = { rock: 'scissors', paper: 'rock', scissors: 'paper' };
  return wins[choice1] === choice2 ? 'player1' : 'player2';
}

io.on('connection', (socket) => {
  console.log(`Player connected: ${socket.id}`);

  // Create a new room
  socket.on('create-room', ({ name, targetScore }) => {
    const roomCode = generateRoomCode();
    rooms[roomCode] = {
      players: [socket.id],
      names: { [socket.id]: name },
      choices: {},
      scores: { [socket.id]: 0 },
      targetScore: targetScore || 5,
    };
    socket.join(roomCode);
    socket.roomCode = roomCode;
    socket.emit('room-created', { roomCode });
    console.log(`Room ${roomCode} created by ${name}`);
  });

  // Join an existing room
  socket.on('join-room', ({ roomCode, name }) => {
    const room = rooms[roomCode];
    if (!room) {
      socket.emit('error-msg', 'Room not found. Check the code and try again.');
      return;
    }
    if (room.players.length >= 2) {
      socket.emit('error-msg', 'Room is full.');
      return;
    }

    room.players.push(socket.id);
    room.names[socket.id] = name;
    room.scores[socket.id] = 0;
    socket.join(roomCode);
    socket.roomCode = roomCode;

    // Tell both players the game is starting
    const [p1, p2] = room.players;
    io.to(roomCode).emit('game-start', {
      opponent: { [p1]: room.names[p2], [p2]: room.names[p1] },
      scores: { [room.names[p1]]: 0, [room.names[p2]]: 0 },
      targetScore: room.targetScore,
    });
    console.log(`${name} joined room ${roomCode}`);
  });

  // Player submits their choice (locks in turn)
  socket.on('submit-choice', ({ choice }) => {
    const roomCode = socket.roomCode;
    const room = rooms[roomCode];
    if (!room) return;

    room.choices[socket.id] = choice;
    // Tell the OTHER player that this player has locked in
    socket.to(roomCode).emit('opponent-locked');

    // If both players have chosen, resolve the round
    if (Object.keys(room.choices).length === 2) {
      const [p1, p2] = room.players;
      const result = determineWinner(room.choices[p1], room.choices[p2]);

      if (result === 'player1') room.scores[p1]++;
      else if (result === 'player2') room.scores[p2]++;

      const roundResult = {
        choices: { [room.names[p1]]: room.choices[p1], [room.names[p2]]: room.choices[p2] },
        winner: result === 'draw' ? 'draw' : room.names[result === 'player1' ? p1 : p2],
        scores: { [room.names[p1]]: room.scores[p1], [room.names[p2]]: room.scores[p2] },
      };

      // Check if someone won the match
      const gameOver = room.scores[p1] >= room.targetScore || room.scores[p2] >= room.targetScore;
      if (gameOver) {
        const matchWinner = room.scores[p1] >= room.targetScore ? room.names[p1] : room.names[p2];
        roundResult.gameOver = true;
        roundResult.matchWinner = matchWinner;
      }

      io.to(roomCode).emit('round-result', roundResult);

      // Reset choices for next round
      room.choices = {};
    }
  });

  // Rematch - reset scores
  socket.on('rematch', () => {
    const roomCode = socket.roomCode;
    const room = rooms[roomCode];
    if (!room) return;

    // Reset scores
    room.players.forEach((pid) => (room.scores[pid] = 0));
    room.choices = {};

    const [p1, p2] = room.players;
    io.to(roomCode).emit('game-start', {
      opponent: { [p1]: room.names[p2], [p2]: room.names[p1] },
      scores: { [room.names[p1]]: 0, [room.names[p2]]: 0 },
      targetScore: room.targetScore,
    });
  });

  // Handle disconnect
  socket.on('disconnect', () => {
    const roomCode = socket.roomCode;
    if (roomCode && rooms[roomCode]) {
      socket.to(roomCode).emit('opponent-left');
      delete rooms[roomCode];
      console.log(`Room ${roomCode} closed (player disconnected)`);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
