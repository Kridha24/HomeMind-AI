import http from 'http';
import { Server as SocketIOServer } from 'socket.io';
import app from './app';
import { config } from './config';
import { verifyAccessToken } from './utils/jwt';
import { webrtcSignaling } from './services/webrtcSignalingService';
import { SecureMessagingService } from './modules/communication/secureMessagingService';
import { DeviceTokenService } from './modules/communication/deviceTokenService';
import { PushNotificationService } from './modules/communication/pushNotificationService';
import { prisma } from './repositories/db';
import { isOriginAllowed } from './utils/cors';


const server = http.createServer(app);

// Socket.IO: strict CORS allowlist shared with HTTP API
const io = new SocketIOServer(server, {
  cors: {
    origin: (origin, callback) => {
      if (isOriginAllowed(origin)) {
        return callback(null, true);
      }
      return callback(new Error('CORS origin rejected for Socket.IO'));
    },
    methods: ['GET', 'POST'],
    credentials: true
  }
});

// Socket.IO Authentication Middleware (verifies JWT AND active DB user/household state)
io.use(async (socket, next) => {
  try {
    const authHeader = socket.handshake.headers.authorization as string | undefined;
    const queryToken = socket.handshake.query?.token as string | undefined;
    const rawToken = authHeader?.startsWith('Bearer ')
      ? authHeader.slice(7)
      : queryToken;

    if (!rawToken) {
      return next(new Error('Authentication required: no token provided'));
    }

    const payload = verifyAccessToken(rawToken);
    const dbUser = await prisma.user.findFirst({
      where: { id: payload.userId, softDelete: false },
      select: { id: true, name: true, avatar: true, role: true, householdId: true, isActive: true },
    });

    if (!dbUser || !dbUser.isActive) {
      return next(new Error('Authentication required: account deactivated or invalid'));
    }

    socket.data.user = {
      ...payload,
      name: dbUser.name,
      avatar: dbUser.avatar,
      role: dbUser.role,
      householdId: dbUser.householdId,
    };
    next();
  } catch (err) {
    return next(new Error('Authentication required: invalid or expired token'));
  }
});

// Household active users map: householdId -> Map<userId, activeSocketCount>
const onlineHouseholdUsers: Record<string, Map<string, number>> = {};

function addOnlineUser(hId: string, uId: string): string[] {
  if (!onlineHouseholdUsers[hId]) {
    onlineHouseholdUsers[hId] = new Map();
  }
  onlineHouseholdUsers[hId].set(uId, (onlineHouseholdUsers[hId].get(uId) || 0) + 1);
  return Array.from(onlineHouseholdUsers[hId].keys());
}

function removeOnlineUser(hId: string, uId: string): string[] {
  const map = onlineHouseholdUsers[hId];
  if (!map) return [];
  const nextCount = (map.get(uId) || 1) - 1;
  if (nextCount <= 0) {
    map.delete(uId);
  } else {
    map.set(uId, nextCount);
  }
  if (map.size === 0) {
    delete onlineHouseholdUsers[hId];
    return [];
  }
  return Array.from(map.keys());
}

io.on('connection', (socket) => {
  const user = socket.data.user;
  const userId = user?.userId;
  let activeHouseholdId: string | undefined = user?.householdId;

  console.log(`[Socket.IO] Authenticated client connected: ${socket.id} (user: ${userId})`);

  if (userId) {
    // Unconditionally join personal user room for direct calls and messages
    socket.join(`user_${userId}`);
  }

  if (userId && activeHouseholdId) {
    socket.join(`household_${activeHouseholdId}`);
    const onlineIds = addOnlineUser(activeHouseholdId, userId);
    io.to(`household_${activeHouseholdId}`).emit('household_online_members', onlineIds);
  }

  // 1. Join Household: NEVER trust client-supplied householdId; always verify membership in DB
  socket.on('join_household', async () => {
    if (!userId) return;
    socket.join(`user_${userId}`);

    try {
      const dbUser = await prisma.user.findFirst({
        where: { id: userId, softDelete: false, isActive: true },
        select: { householdId: true, role: true, name: true, avatar: true },
      });
      const verifiedHouseholdId = dbUser?.householdId;
      if (!verifiedHouseholdId) return;

      if (activeHouseholdId && activeHouseholdId !== verifiedHouseholdId) {
        socket.leave(`household_${activeHouseholdId}`);
        const prevOnline = removeOnlineUser(activeHouseholdId, userId);
        io.to(`household_${activeHouseholdId}`).emit('household_online_members', prevOnline);
      }

      const wasAlreadyInRoom = activeHouseholdId === verifiedHouseholdId;
      activeHouseholdId = verifiedHouseholdId;
      if (socket.data.user) {
        socket.data.user.householdId = verifiedHouseholdId;
        socket.data.user.role = dbUser.role;
        socket.data.user.name = dbUser.name;
        socket.data.user.avatar = dbUser.avatar;
      }

      socket.join(`household_${verifiedHouseholdId}`);
      const onlineIds = wasAlreadyInRoom
        ? Array.from(onlineHouseholdUsers[verifiedHouseholdId]?.keys() || [userId])
        : addOnlineUser(verifiedHouseholdId, userId);

      io.to(`household_${verifiedHouseholdId}`).emit('household_online_members', onlineIds);
      console.log(`[Socket.IO] User ${userId} verified & active in household_${verifiedHouseholdId}`);
    } catch (err) {
      console.warn('[Socket.IO] Error verifying household membership on join_household:', err);
    }
  });

  // Conversation Room Handlers (for targeted conversation-level delivery)
  socket.on('join_conversation', async (data: { conversationId: string }) => {
    const currentHouseholdId = socket.data.user?.householdId || activeHouseholdId;
    if (!currentHouseholdId || !userId || !data?.conversationId) return;
    try {
      const isMember = await SecureMessagingService.isMemberOfConversation(
        data.conversationId,
        userId,
        currentHouseholdId
      );
      if (isMember) {
        socket.join(`conversation_${data.conversationId}`);
        console.log(`[Socket.IO] User ${userId} joined conversation_${data.conversationId}`);
      }
    } catch (err) {
      console.warn(`[Socket.IO] Error joining conversation_${data.conversationId}:`, err);
    }
  });

  socket.on('leave_conversation', (data: { conversationId: string }) => {
    if (data?.conversationId) {
      socket.leave(`conversation_${data.conversationId}`);
      console.log(`[Socket.IO] User ${userId} left conversation_${data.conversationId}`);
    }
  });

  // 2. Real-time Family Text Chat (Legacy compatibility — strictly tenant-verified)
  socket.on('family_send_message', async (payload: {
    text: string;
    senderName?: string;
    senderAvatar?: string;
    recipientId?: string;
    replyTo?: any;
  }) => {
    const currentHouseholdId = socket.data.user?.householdId || activeHouseholdId;
    if (!currentHouseholdId || !userId || !payload?.text || typeof payload.text !== 'string') return;

    const cleanText = payload.text.trim().slice(0, 4000);
    if (!cleanText) return;

    // Verify recipient belongs to the exact same household (prevents cross-tenant messaging)
    if (payload.recipientId) {
      const recipient = await prisma.user.findFirst({
        where: { id: payload.recipientId, householdId: currentHouseholdId, softDelete: false, isActive: true },
        select: { id: true },
      });
      if (!recipient) {
        socket.emit('message:error', { error: 'Recipient not found in your household' });
        return;
      }
    }

    const messageData = {
      id: 'msg_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
      senderId: userId,
      senderName: socket.data.user?.name || 'Family Member',
      senderAvatar: socket.data.user?.avatar || undefined,
      text: cleanText,
      recipientId: payload.recipientId || null,
      replyTo: payload.replyTo || null,
      createdAt: new Date().toISOString(),
    };

    if (payload.recipientId) {
      io.to(`user_${payload.recipientId}`).emit('family_new_message', messageData);
      socket.emit('family_new_message', messageData);
    } else {
      io.to(`household_${currentHouseholdId}`).emit('family_new_message', messageData);
    }
  });

  // 2b. End-to-End Encrypted Messaging (Ciphertext Only)
  socket.on('message:send', async (payload: {
    conversationId: string;
    clientMessageId: string;
    senderDeviceId: string;
    ciphertext: string;
    iv: string;
    ephemeralPublicKey: string;
    recipientWrappedKeys: Record<string, string>;
    aad: string;
    encryptionVersion?: string;
    attachmentMetadata?: string;
  }) => {
    const householdId = socket.data.user?.householdId || activeHouseholdId;
    if (!householdId || !userId) {
      return socket.emit('message:error', { error: 'Authentication required' });
    }

    try {
      const result = await SecureMessagingService.storeEncryptedMessage(
        userId,
        householdId,
        payload
      );

      if (!result.success || !result.message) {
        return socket.emit('message:error', {
          clientMessageId: payload.clientMessageId,
          error: result.error || 'Failed to store encrypted message',
        });
      }

      // 2. Fetch conversation metadata to distinguish DIRECT vs HOUSEHOLD
      const conv = await prisma.conversation.findUnique({
        where: { id: payload.conversationId },
        select: {
          id: true,
          type: true,
          members: {
            where: { leftAt: null },
            select: { userId: true },
          },
        },
      });

      const isDirect = conv?.type === 'DIRECT';
      const convMembers = conv?.members || [];

      const persisted = {
        ...result.message,
        recipientWrappedKeys: payload.recipientWrappedKeys,
        conversationType: conv?.type || 'HOUSEHOLD',
      };

      // 1. Confirm SENT to sender with server-assigned ID & timestamp
      socket.emit('message:sent', {
        clientMessageId: payload.clientMessageId,
        messageId: result.message.id,
        createdAt: result.message.createdAt,
      });

      // a) Broadcast to the dedicated conversation room (for users currently active in this conversation)
      io.to(`conversation_${payload.conversationId}`).emit('message:new', persisted);

      // b) For DIRECT conversations: strictly emit ONLY to authorized participants' personal user rooms.
      // NEVER broadcast direct-chat messages to the general household room!
      if (isDirect) {
        for (const m of convMembers) {
          io.to(`user_${m.userId}`).emit('message:new', persisted);
        }
        console.log(`[E2EE Socket] DIRECT message emitted strictly to authorized participants (conv=${payload.conversationId}, participants=${convMembers.length})`);
      } else {
        // c) For HOUSEHOLD group conversations: broadcast to household room and individual members
        io.to(`household_${householdId}`).emit('message:new', persisted);
        for (const m of convMembers) {
          io.to(`user_${m.userId}`).emit('message:new', persisted);
        }
        console.log(`[E2EE Socket] HOUSEHOLD group message emitted (household=${householdId}, conv=${payload.conversationId})`);
      }

      // 3. Privacy-Safe Push Notification (NO PLAINTEXT, NO SECRETS!)
      const recipientUserIds = convMembers.map((m) => m.userId).filter((id) => id !== userId);
      PushNotificationService.dispatchMessagePush({
        recipientUserIds,
        conversationId: payload.conversationId,
        conversationType: conv?.type === 'DIRECT' ? 'DIRECT' : 'HOUSEHOLD',
        senderId: userId,
        senderName: result.message.sender?.name || 'Family Member',
        messageId: result.message.id,
        createdAt: result.message.createdAt,
      }).catch((pushErr) => {
        console.warn('[E2EE Socket] Push notification dispatch error:', pushErr);
      });

    } catch (err: any) {
      console.error('[E2EE Socket] Error processing message:send:', err);
      socket.emit('message:error', {
        clientMessageId: payload.clientMessageId,
        error: 'Internal server error processing message',
      });
    }
  });

  // Delivery receipt acknowledgement
  socket.on('message:delivered', async (data: { messageId: string; deviceId: string; conversationId?: string }) => {
    const householdId = socket.data.user?.householdId || activeHouseholdId;
    if (!userId || !householdId || !data.messageId) return;
    try {
      await SecureMessagingService.recordDeliveryReceipt(data.messageId, userId, data.deviceId);
      const receiptPayload = {
        messageId: data.messageId,
        userId,
        deviceId: data.deviceId,
        deliveredAt: new Date().toISOString(),
      };

      const msg = await prisma.message.findUnique({
        where: { id: data.messageId },
        select: {
          senderId: true,
          conversationId: true,
          conversation: { select: { type: true } },
        },
      });

      if (msg) {
        io.to(`conversation_${msg.conversationId}`).emit('message:delivered_receipt', receiptPayload);
        io.to(`user_${msg.senderId}`).emit('message:delivered_receipt', receiptPayload);
        // Only broadcast to household if it is a group/household conversation
        if (msg.conversation?.type !== 'DIRECT') {
          io.to(`household_${householdId}`).emit('message:delivered_receipt', receiptPayload);
        }
      } else if (data.conversationId) {
        io.to(`conversation_${data.conversationId}`).emit('message:delivered_receipt', receiptPayload);
      }
    } catch (err) {
      console.warn('[E2EE Socket] Error recording delivery receipt:', err);
    }
  });

  // Read receipt acknowledgement
  socket.on('message:read', async (data: { messageId: string; deviceId: string; conversationId?: string }) => {
    const householdId = socket.data.user?.householdId || activeHouseholdId;
    if (!userId || !householdId || !data.messageId) return;
    try {
      await SecureMessagingService.recordReadReceipt(data.messageId, userId, data.deviceId);
      const receiptPayload = {
        messageId: data.messageId,
        userId,
        deviceId: data.deviceId,
        readAt: new Date().toISOString(),
      };

      const msg = await prisma.message.findUnique({
        where: { id: data.messageId },
        select: {
          senderId: true,
          conversationId: true,
          conversation: { select: { type: true } },
        },
      });

      if (msg) {
        io.to(`conversation_${msg.conversationId}`).emit('message:read_receipt', receiptPayload);
        io.to(`user_${msg.senderId}`).emit('message:read_receipt', receiptPayload);
        // Only broadcast to household if it is a group/household conversation
        if (msg.conversation?.type !== 'DIRECT') {
          io.to(`household_${householdId}`).emit('message:read_receipt', receiptPayload);
        }
      } else if (data.conversationId) {
        io.to(`conversation_${data.conversationId}`).emit('message:read_receipt', receiptPayload);
      }
    } catch (err) {
      console.warn('[E2EE Socket] Error recording read receipt:', err);
    }
  });

  // Transient Typing Indicators (membership-verified)
  socket.on('typing:start', async (data: { conversationId: string }) => {
    const currentHouseholdId = socket.data.user?.householdId || activeHouseholdId;
    if (!currentHouseholdId || !userId || !data?.conversationId) return;

    try {
      const isMember = await SecureMessagingService.isMemberOfConversation(
        data.conversationId,
        userId,
        currentHouseholdId
      );
      if (!isMember) return;

      const payload = {
        conversationId: data.conversationId,
        userId,
        userName: socket.data.user?.name || 'Family Member',
      };

      socket.to(`conversation_${data.conversationId}`).emit('typing:started', payload);

      const conv = await prisma.conversation.findUnique({
        where: { id: data.conversationId },
        select: { type: true },
      });
      if (conv?.type !== 'DIRECT') {
        socket.to(`household_${currentHouseholdId}`).emit('typing:started', payload);
      }
    } catch {}
  });

  socket.on('typing:stop', async (data: { conversationId: string }) => {
    const currentHouseholdId = socket.data.user?.householdId || activeHouseholdId;
    if (!currentHouseholdId || !userId || !data?.conversationId) return;

    try {
      const isMember = await SecureMessagingService.isMemberOfConversation(
        data.conversationId,
        userId,
        currentHouseholdId
      );
      if (!isMember) return;

      const payload = {
        conversationId: data.conversationId,
        userId,
      };

      socket.to(`conversation_${data.conversationId}`).emit('typing:stopped', payload);

      const conv = await prisma.conversation.findUnique({
        where: { id: data.conversationId },
        select: { type: true },
      });
      if (conv?.type !== 'DIRECT') {
        socket.to(`household_${currentHouseholdId}`).emit('typing:stopped', payload);
      }
    } catch {}
  });

  // 3. WebRTC End-to-End P2P Signaling (Encrypted Audio/Video Calls)
  
  // Call Initiation
  socket.on('webrtc_call_user', async (data: {
    callId?: string;
    targetUserId: string;
    signalData: any;
    callType: 'audio' | 'video';
    callerName: string;
    callerAvatar?: string;
  }) => {
    if (!userId) return;
    const currentHouseholdId = socket.data.user?.householdId || activeHouseholdId || '';
    await webrtcSignaling.handleCallUser(io, userId, currentHouseholdId, data);
  });

  // Call Answered
  socket.on('webrtc_answer_call', (data: {
    callId: string;
    targetUserId: string;
    signalData: any;
  }) => {
    if (!userId) return;
    webrtcSignaling.handleAnswerCall(io, userId, data);
  });

  // ICE Candidates Relay
  socket.on('webrtc_ice_candidate', (data: {
    callId?: string;
    targetUserId: string;
    candidate: any;
  }) => {
    if (!userId) return;
    webrtcSignaling.handleIceCandidate(io, userId, data);
  });

  // Call Ended
  socket.on('webrtc_end_call', (data: {
    callId?: string;
    targetUserId: string;
  }) => {
    if (!userId) return;
    webrtcSignaling.handleEndCall(io, userId, data);
  });

  // Call Rejected
  socket.on('webrtc_reject_call', (data: {
    callId?: string;
    targetUserId: string;
    reason?: string;
  }) => {
    if (!userId) return;
    webrtcSignaling.handleRejectCall(io, userId, data);
  });

  // Media state toggle (mic mute, camera off)
  socket.on('webrtc_toggle_media', (data: {
    callId?: string;
    targetUserId: string;
    isAudioMuted?: boolean;
    isVideoOff?: boolean;
  }) => {
    if (!userId) return;
    webrtcSignaling.handleToggleMedia(io, userId, data);
  });

  socket.on('disconnect', () => {
    console.log(`[Socket.IO] Client disconnected: ${socket.id}`);
    if (userId) {
      webrtcSignaling.handleDisconnect(io, userId);
    }
    const currentHouseholdId = socket.data.user?.householdId || activeHouseholdId;
    if (userId && currentHouseholdId && onlineHouseholdUsers[currentHouseholdId]) {
      const onlineIds = removeOnlineUser(currentHouseholdId, userId);
      io.to(`household_${currentHouseholdId}`).emit('household_online_members', onlineIds);
    }
  });
});

export const emitHouseholdAlert = (householdId: string, alert: any) => {
  io.to(`household_${householdId}`).emit('new_notification', alert);
};

// Realtime bridge for groceries, tasks, and household events
import { realtimeEmitter } from './services/realtimeGateway';
realtimeEmitter.on('grocery_updated', ({ householdId, payload }) => {
  io.to(`household_${householdId}`).emit('grocery_updated', payload);
});
realtimeEmitter.on('task_updated', ({ householdId, payload }) => {
  io.to(`household_${householdId}`).emit('task_updated', payload);
});
realtimeEmitter.on('household_updated', ({ householdId, payload }) => {
  io.to(`household_${householdId}`).emit('household_updated', payload);
});
realtimeEmitter.on('member_updated', ({ householdId, payload }) => {
  io.to(`household_${householdId}`).emit('member_updated', payload);
});



// Validate production secrets and environment hardening
import { validateProductionSecrets } from './infrastructure/security';
validateProductionSecrets();

server.listen(config.port, () => {
  console.log(`🚀 HomeMind AI Backend running on port ${config.port} [${config.nodeEnv}]`);
});

// ==========================================
// GRACEFUL SHUTDOWN (SIGTERM / SIGINT)
// ==========================================
const handleShutdown = async (signal: string) => {
  console.log(`\n[API] Received ${signal}. Starting graceful shutdown...`);

  // Close HTTP server to stop accepting new requests
  server.close(async () => {
    console.log('[API] HTTP server closed.');

    // Disconnect Socket.IO clients
    try {
      io.close();
      console.log('[API] Socket.IO server closed.');
    } catch (err) {
      console.error('[API] Error closing Socket.IO:', err);
    }

    // Disconnect Redis and BullMQ
    try {
      const { redis } = await import('./infrastructure/redis');
      await redis.shutdown();
      const { queueService } = await import('./infrastructure/queue/queueProducer');
      await queueService.shutdown();
      console.log('[API] Redis & Queue connections closed.');
    } catch (err) {
      console.error('[API] Error closing Redis/Queue:', err);
    }

    // Disconnect Prisma
    try {
      const { prisma } = await import('./repositories/db');
      await prisma.$disconnect();
      console.log('[API] Database connection closed.');
    } catch (err) {
      console.error('[API] Error disconnecting Prisma:', err);
    }

    console.log('[API] Graceful shutdown completed. Exiting cleanly.');
    process.exit(0);

  });

  // Force shutdown after 10s if connections refuse to close
  setTimeout(() => {
    console.error('[API] Graceful shutdown timed out. Forcing termination.');
    process.exit(1);
  }, 10000);
};

process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT', () => handleShutdown('SIGINT'));
