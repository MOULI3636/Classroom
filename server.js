const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const cors = require('cors');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

app.use(cors());
app.use(express.static('public'));

// Store classroom state
const classrooms = {};

// Generate unique class codes
function generateClassCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 6; i++) {
        code += chars[Math.floor(Math.random() * chars.length)];
    }
    return code;
}

// Get or create classroom
function getOrCreateClassroom(classCode) {
    if (!classrooms[classCode]) {
        classrooms[classCode] = {
            code: classCode,
            participants: [],
            messages: [],
            whiteboard: { pages: [[]], currentPage: 0 },
            polls: [],
            breakoutRooms: { active: false, rooms: [] },
            createdAt: Date.now()
        };
    }
    return classrooms[classCode];
}

// Socket.IO connection handling
io.on('connection', (socket) => {
    console.log('New client connected:', socket.id);
    let currentClass = null;
    let currentUser = null;

    // User joins a classroom
    socket.on('join-classroom', ({ classCode, user }) => {
        const classroom = getOrCreateClassroom(classCode);
        currentClass = classCode;
        currentUser = user;
        
        user.id = socket.id;
        user.isOnline = true;
        user.isSpeaking = false;
        user.isMuted = false;
        user.isVideoOff = false;
        user.handRaised = false;
        user.socketId = socket.id;

        // Add user to participants
        const existingUser = classroom.participants.find(p => p.id === user.id);
        if (!existingUser) {
            classroom.participants.push(user);
        } else {
            Object.assign(existingUser, user);
        }

        // Join room
        socket.join(classCode);

        // Send current state to new user
        socket.emit('classroom-state', {
            participants: classroom.participants,
            messages: classroom.messages,
            whiteboard: classroom.whiteboard,
            polls: classroom.polls,
            breakoutRooms: classroom.breakoutRooms
        });

        // Broadcast updated participants to everyone
        io.to(classCode).emit('participants-update', classroom.participants);

        // Send system message
        const systemMsg = {
            id: 'sys-' + Date.now(),
            userId: 'system',
            userName: 'System',
            userRole: 'system',
            text: `${user.name} joined the classroom`,
            timestamp: Date.now(),
            type: 'message'
        };
        classroom.messages.push(systemMsg);
        io.to(classCode).emit('new-message', systemMsg);

        console.log(`${user.name} joined classroom ${classCode}`);
    });

    // Handle chat messages
    socket.on('send-message', ({ classCode, message }) => {
        const classroom = getOrCreateClassroom(classCode);
        classroom.messages.push(message);
        io.to(classCode).emit('new-message', message);
    });

    // Handle file sharing
    socket.on('share-file', ({ classCode, fileData }) => {
        const classroom = getOrCreateClassroom(classCode);
        const message = {
            id: 'file-' + Date.now(),
            ...fileData,
            timestamp: Date.now()
        };
        classroom.messages.push(message);
        io.to(classCode).emit('new-message', message);
    });

    // Handle whiteboard updates
    socket.on('whiteboard-update', ({ classCode, objects, page }) => {
        const classroom = getOrCreateClassroom(classCode);
        classroom.whiteboard.pages[page] = objects;
        socket.to(classCode).emit('whiteboard-sync', { objects, page });
    });

    socket.on('whiteboard-page-change', ({ classCode, page }) => {
        const classroom = getOrCreateClassroom(classCode);
        classroom.whiteboard.currentPage = page;
        socket.to(classCode).emit('whiteboard-page-sync', { page });
    });

    socket.on('whiteboard-add-page', ({ classCode }) => {
        const classroom = getOrCreateClassroom(classCode);
        classroom.whiteboard.pages.push([]);
        classroom.whiteboard.currentPage = classroom.whiteboard.pages.length - 1;
        io.to(classCode).emit('whiteboard-page-sync', { 
            page: classroom.whiteboard.currentPage,
            totalPages: classroom.whiteboard.pages.length 
        });
    });

    // Handle user actions (mute, video, hand raise)
    socket.on('user-action', ({ classCode, userId, action, value }) => {
        const classroom = getOrCreateClassroom(classCode);
        const user = classroom.participants.find(p => p.id === userId);
        if (user) {
            user[action] = value;
            io.to(classCode).emit('participants-update', classroom.participants);
        }
    });

    // Handle reactions
    socket.on('send-reaction', ({ classCode, reaction }) => {
        io.to(classCode).emit('reaction-received', reaction);
    });

    // Handle breakout rooms
    socket.on('breakout-setup', ({ classCode, rooms }) => {
        const classroom = getOrCreateClassroom(classCode);
        classroom.breakoutRooms.rooms = rooms;
        classroom.breakoutRooms.active = false;
        io.to(classCode).emit('breakout-update', classroom.breakoutRooms);
    });

    socket.on('breakout-start', ({ classCode }) => {
        const classroom = getOrCreateClassroom(classCode);
        classroom.breakoutRooms.active = true;
        io.to(classCode).emit('breakout-update', classroom.breakoutRooms);
    });

    socket.on('breakout-close', ({ classCode }) => {
        const classroom = getOrCreateClassroom(classCode);
        classroom.breakoutRooms.active = false;
        classroom.breakoutRooms.rooms = [];
        io.to(classCode).emit('breakout-update', classroom.breakoutRooms);
    });

    // Handle polls
    socket.on('create-poll', ({ classCode, poll }) => {
        const classroom = getOrCreateClassroom(classCode);
        classroom.polls.push(poll);
        io.to(classCode).emit('poll-created', poll);
    });

    socket.on('vote-poll', ({ classCode, pollId, optionIndex }) => {
        const classroom = getOrCreateClassroom(classCode);
        const poll = classroom.polls.find(p => p.id === pollId);
        if (poll) {
            poll.votes[optionIndex] = (poll.votes[optionIndex] || 0) + 1;
            io.to(classCode).emit('poll-updated', poll);
        }
    });

    // Handle WebRTC signaling
    socket.on('webrtc-offer', ({ classCode, targetId, offer }) => {
        socket.to(targetId).emit('webrtc-offer', { from: socket.id, offer });
    });

    socket.on('webrtc-answer', ({ classCode, targetId, answer }) => {
        socket.to(targetId).emit('webrtc-answer', { from: socket.id, answer });
    });

    socket.on('webrtc-ice-candidate', ({ classCode, targetId, candidate }) => {
        socket.to(targetId).emit('webrtc-ice-candidate', { from: socket.id, candidate });
    });

    // Handle disconnection
    socket.on('disconnect', () => {
        if (currentClass && currentUser) {
            const classroom = getOrCreateClassroom(currentClass);
            classroom.participants = classroom.participants.filter(p => p.id !== currentUser.id);
            
            const leaveMsg = {
                id: 'sys-' + Date.now(),
                userId: 'system',
                userName: 'System',
                userRole: 'system',
                text: `${currentUser.name} left the classroom`,
                timestamp: Date.now(),
                type: 'message'
            };
            classroom.messages.push(leaveMsg);
            
            io.to(currentClass).emit('participants-update', classroom.participants);
            io.to(currentClass).emit('new-message', leaveMsg);
            console.log(`${currentUser.name} disconnected from ${currentClass}`);
        }
    });
});

// Serve the main page
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`🚀 Server running on http://localhost:${PORT}`);
});