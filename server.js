const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);

// ------------------------------------------
// MYSQL DATABASE CONNECTION
// ------------------------------------------

const mysql = require("mysql2/promise");

const db = mysql.createPool({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    port: Number(process.env.DB_PORT || 3306),
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
});

db.getConnection()
    .then(connection => {
        console.log("MYSQL DATABASE CONNECTED");
        connection.release();
    })
    .catch(error => {
        console.error("MYSQL CONNECTION FAILED:", error.message);
    });

db.query(
    "SELECT COUNT(*) AS total FROM site_conversation_participants WHERE is_active = 1"
)
.then(([rows]) => {
    console.log("ACTIVE CHAT PARTICIPANTS:", rows[0].total);
})
.catch(error => {
    console.error("PARTICIPANT TEST FAILED:", error.message);
});

const io = new Server(server, {
cors: {
origin: "*"
}
});

const users = {};

io.on("connection", (socket) => {
socket.onAny((eventName, ...args) => { console.log("EVENT RECEIVED:", eventName, args); });

socket.on("register", (data) => {

    const userId = String(data.userId);
    const userType = String(data.userType);

    if (!["administrator", "customer", "customizer"].includes(userType)) {
        console.log("INVALID USER TYPE:", userType);
        return;
    }

    if (!users[userId]) {
        users[userId] = new Set();
    }

    users[userId].add(socket.id);

    // Store identity for this individual connection
    socket.userId = userId;
    socket.userType = userType;

    console.log("REGISTER:", userId, userType);

    io.emit("online_users", Object.keys(users));

});

// ------------------------------------------
// CUSTOMIZER ASSIGNMENT UPDATES
// ------------------------------------------

socket.on("assignment_updated", (data) => {

    console.log("ASSIGNMENT EVENT RECEIVED:", data);

    const recipients = data.to || [];

    recipients.forEach(userId => {

        const targetSockets = users[String(userId)];
       
        if (!targetSockets) {
            console.log("CUSTOMIZER NOT CONNECTED:", userId);
            return;
        }

        targetSockets.forEach(socketId => {

            io.to(socketId).emit("assignment_updated", {
                submission_id: data.submission_id
            });

        });

    });

    console.log("ASSIGNMENT UPDATE SENT:", data.submission_id);

});

// --------------------------------------------------
// PROJECT GROUP CHAT: JOIN CONVERSATION
// --------------------------------------------------

socket.on("join_project_conversation", async (data) => {

    try {

        const conversationId = Number(data.conversationId);

        if (!Number.isInteger(conversationId) || conversationId <= 0) {
            console.log("INVALID CONVERSATION ID");
            return;
        }

        if (!socket.userId || !socket.userType) {
            console.log("UNREGISTERED SOCKET CANNOT JOIN PROJECT CHAT");
            return;
        }

        const [rows] = await db.query(
            `SELECT id
             FROM site_conversation_participants
             WHERE conversation_id = ?
             AND user_id = ?
             AND user_role = ?
             AND is_active = 1
             LIMIT 1`,
            [conversationId, socket.userId, socket.userType]
        );

        if (rows.length === 0) {
            console.log(
                "PROJECT CHAT ACCESS DENIED:",
                socket.userId,
                socket.userType,
                conversationId
            );
            return;
        }

        const roomName = "project_conversation_" + conversationId;

        await socket.join(roomName);

        socket.projectConversationRoom = roomName;

        socket.emit("project_conversation_joined", {
            conversationId: conversationId
        });

        console.log(
            "PROJECT CHAT JOINED:",
            socket.userId,
            socket.userType,
            conversationId
        );

    } catch (error) {

        console.error("PROJECT CHAT JOIN ERROR:", error.message);

    }

});

socket.on("send_project_message", async (data) => {

    try {

        const conversationId = Number(data.conversationId);
        const message = String(data.message || "").trim();

        if (
            !Number.isInteger(conversationId) ||
            conversationId <= 0 ||
            !message
        ) {
            socket.emit("project_message_error", {
                message: "Invalid conversation or empty message."
            });
            return;
        }

        if (message.length > 10000) {
            socket.emit("project_message_error", {
                message: "Message is too long."
            });
            return;
        }

        if (!socket.userId || !socket.userType) {
            socket.emit("project_message_error", {
                message: "You must be logged in to send messages."
            });
            return;
        }

        // VERIFY ACTIVE PROJECT PARTICIPATION

        const [participants] = await db.query(
            `SELECT id
             FROM site_conversation_participants
             WHERE conversation_id = ?
               AND user_id = ?
               AND user_role = ?
               AND is_active = 1
             LIMIT 1`,
            [
                conversationId,
                socket.userId,
                socket.userType
            ]
        );

        if (participants.length === 0) {
            socket.emit("project_message_error", {
                message: "You do not have access to this project."
            });
            return;
        }

        // SAVE MESSAGE

        const [result] = await db.query(
            `INSERT INTO site_conversation_messages
                (
                    conversation_id,
                    sender_id,
                    sender_role,
                    message,
                    message_type
                )
             VALUES (?, ?, ?, ?, 'text')`,
            [
                conversationId,
                socket.userId,
                socket.userType,
                message
            ]
        );

        // GET SENDER DISPLAY NAME

        let senderName = "Project Team";

        if (socket.userType === "customer") {

            const [rows] = await db.query(
                `SELECT full_name AS name
                 FROM site_intake_details
                 WHERE id = ?
                 LIMIT 1`,
                [socket.userId]
            );

            if (rows.length) {
                senderName = rows[0].name || senderName;
            }

        } else {

            const [rows] = await db.query(
                `SELECT name
                 FROM user
                 WHERE id = ?
                 LIMIT 1`,
                [socket.userId]
            );

            if (rows.length) {
                senderName = rows[0].name || senderName;
            }

        }

        // BROADCAST TO PROJECT ROOM WITH ROLE-BASED PRIVACY

        const roomName = "project_conversation_" + conversationId;

        const roomSocketIds =
            io.sockets.adapter.rooms.get(roomName) || new Set();

        for (const socketId of roomSocketIds) {

            const targetSocket =
                io.sockets.sockets.get(socketId);

            if (!targetSocket) {
                continue;
            }

            let displayName = senderName;

            // Customers must not see customizer identities.
            if (
                targetSocket.userType === "customer" &&
                socket.userType === "customizer"
            ) {
                displayName = "Project Team";
            }

            // Customizers must not see customer identities.
            if (
                targetSocket.userType === "customizer" &&
                socket.userType === "customer"
            ) {
                displayName = "Customer";
            }

            targetSocket.emit("receive_project_message", {
                id: result.insertId,
                conversation_id: conversationId,
                sender_id: Number(socket.userId),
                sender_role: socket.userType,
                sender_name: displayName,
                message: message,
                message_type: "text",
                created_at: new Date().toISOString()
            });

        }

        console.log(
            "PROJECT MESSAGE SENT:",
            socket.userId,
            socket.userType,
            conversationId,
            result.insertId
        );

    } catch (error) {

        console.error("PROJECT MESSAGE SEND ERROR:", error.message);

        socket.emit("project_message_error", {
            message: "Unable to send project message."
        });

    }

});

// --------------------------------------------------
// PROJECT GROUP CHAT: SEND MESSAGE
// --------------------------------------------------

socket.on("send_project_message", async (data) => {

    try {

        const conversationId = Number(data.conversationId);
        const message = String(data.message || "").trim();

        if (!Number.isInteger(conversationId) || conversationId <= 0) {
            console.log("INVALID PROJECT CONVERSATION ID");
            return;
        }

        if (!socket.userId || !socket.userType) {
            console.log("UNREGISTERED SOCKET CANNOT SEND PROJECT MESSAGE");
            return;
        }

        if (!message) {
            console.log("EMPTY PROJECT MESSAGE");
            return;
        }

        // VERIFY ACTIVE PARTICIPANT

        const [participants] = await db.query(
            `SELECT id
             FROM site_conversation_participants
             WHERE conversation_id = ?
             AND user_id = ?
             AND user_role = ?
             AND is_active = 1
             LIMIT 1`,
            [conversationId, socket.userId, socket.userType]
        );

        if (participants.length === 0) {
            console.log("PROJECT MESSAGE ACCESS DENIED");
            return;
        }

        // SAVE MESSAGE

        const [result] = await db.query(
            `INSERT INTO site_conversation_messages
             (conversation_id, sender_id, sender_role, message, message_type)
             VALUES (?, ?, ?, ?, 'text')`,
            [
                conversationId,
                socket.userId,
                socket.userType,
                message
            ]
        );

        // GET SAVED MESSAGE

        const [savedMessages] = await db.query(
            `SELECT *
             FROM site_conversation_messages
             WHERE id = ?
             LIMIT 1`,
            [result.insertId]
        );

        const savedMessage = savedMessages[0];

        // BROADCAST TO PROJECT CHAT ROOM

        const roomName = "project_conversation_" + conversationId;

        io.to(roomName).emit("receive_project_message", savedMessage);

        console.log(
            "PROJECT MESSAGE SENT:",
            result.insertId,
            conversationId
        );

    } catch (error) {

        console.error("PROJECT MESSAGE ERROR:", error.message);

    }

});
    
socket.on("typing", (data) => {
      
    const targetSockets = users[String(data.to)];

    if (!targetSockets) return;

    targetSockets.forEach(socketId => {

        io.to(socketId).emit("typing", {
            from: String(data.from)
        });

    });

});

socket.on("stop_typing", (data) => {

    const targetSockets = users[String(data.to)];

    if (!targetSockets) return;

    targetSockets.forEach(socketId => {

        io.to(socketId).emit("stop_typing", {
            from: String(data.from)
        });

    });

});

socket.on("send_message", (data) => {

    const msg = data;

    const targetSockets = users[String(msg.to)];

    console.log("SEND FILE MESSAGE:", msg);

    if (targetSockets) {
        targetSockets.forEach(socketId => {
            io.to(socketId).emit("receive_message", msg);
        });
    }

    socket.emit("receive_message", msg);

});


socket.on("mark_seen", (data) => {

    const from = String(data.from);
    const to = String(data.to);

    console.log("MARK SEEN:");
    console.log("FROM =", from);
    console.log("TO   =", to);

    if (users[from]) {

        users[from].forEach(socketId => {

            io.to(socketId).emit("messages_seen", {
                from: from,
                to: to
            });

        });

    }

});

socket.on("disconnect", () => {

    for (const userId in users) {

        users[userId].delete(socket.id);

        if (users[userId].size === 0) {
            delete users[userId];
        }

    }

    io.emit("online_users", Object.keys(users));

});

});

const PORT = process.env.PORT || 3000;

server.listen(PORT, () => {

console.log("Server running on", PORT);

});
