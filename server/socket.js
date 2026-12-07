import { Server } from "socket.io";
import jwt from "jsonwebtoken";
import * as cookie from "cookie";
import { isOriginAllowed } from "./config/cors.js";
import Admin from "./models/Admin.js";
import Conversation from "./models/Conversation.js";
import Message from "./models/Message.js";
import { pushNewMessageToCustomer } from "./services/push.service.js";

// --------------------------------------------------
// Rooms
// --------------------------------------------------
// customer:{userId}   — the customer's private room
// admin_room          — all connected admins join this
// riders_room         — all connected riders join this
// conv:{convId}       — both sides join when the conversation is open

// --------------------------------------------------
// Shared io instance + order update emitter
// --------------------------------------------------

let ioInstance = null;

export const getIo = () => ioInstance;

export const emitOrderUpdated = (order) => {
  try {
    if (!ioInstance || !order) return;
    const rawUser = order.user?._id ?? order.user;
    const userId = rawUser?.toString?.() ?? rawUser;
    const payload =
      typeof order.toJSON === "function" ? order.toJSON() : order;
    if (userId) {
      ioInstance.to(`customer:${userId}`).emit("order_updated", payload);
    }
    // Superadmins sit in the shared admin_room. Branch admins sit in their
    // own branch_room:<id> so live pushes stay scoped to their branch.
    ioInstance.to("admin_room").emit("order_updated", payload);
    const branchId = order.branch?._id ?? order.branch;
    if (branchId) {
      ioInstance.to(`branch_room:${branchId}`).emit("order_updated", payload);
    }
    ioInstance.to("riders_room").emit("order_updated", payload);
  } catch {
    // never break the request path on socket errors
  }
};

// True when the customer already has this conversation open — the socket is
// delivering the message live, so a push notification would only be noise.
const isCustomerViewingConversation = (conversationId, customerId) => {
  try {
    const room = ioInstance?.sockets?.adapter?.rooms?.get(
      `conv:${conversationId}`,
    );
    if (!room) return false;
    for (const sid of room) {
      const socket = ioInstance.sockets.sockets.get(sid);
      if (socket?.user?.userId === customerId) return true;
    }
  } catch {
    // adapter lookup failed — fall through and send the push anyway
  }
  return false;
};

export const initSocket = (httpServer) => {
  const io = new Server(httpServer, {
    cors: {
      // Same allowlist as the Express layer (see config/cors.js). Without
      // this, any website could open a socket with a stolen/guessed token.
      // Native mobile apps send no Origin header — those always pass.
      origin: (origin, cb) => cb(null, isOriginAllowed(origin)),
      credentials: true,
    },
  });

  // --------------------------------------------------
  // Auth middleware — verify JWT cookie before handshake
  // --------------------------------------------------
  io.use((socket, next) => {
    try {
      const raw =
        socket.handshake.headers.cookie ?? socket.handshake.auth.cookie ?? "";
      // cookie v1.x renamed `parse` → `parseCookie` (and parse no longer exists)
      const cookies = typeof cookie.parse === "function" ? cookie.parse(raw) : cookie.parseCookie(raw);
      const token = cookies.accessToken ?? socket.handshake.auth.token;

      if (!token) return next(new Error("Authentication required"));

      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      socket.user = decoded; // { userId, role, ... }
      next();
    } catch {
      next(new Error("Invalid or expired token"));
    }
  });

  // --------------------------------------------------
  // Connection
  // --------------------------------------------------
  io.on("connection", async (socket) => {
    const { userId, role } = socket.user;

    // Staff rooms. Regular admins join a BRANCH room so live order/chat
    // pushes stay scoped to their branch; superadmins keep the shared room
    // (they see everything).
    if (role === "admin") {
      try {
        const adminDoc = await Admin.findOne({ user: userId }).select("assignedBranch");
        if (adminDoc?.assignedBranch) {
          socket.adminBranchId = adminDoc.assignedBranch;
          socket.join(`branch_room:${adminDoc.assignedBranch}`);
        } else {
          socket.join("admin_room");
        }
      } catch {
        socket.join("admin_room");
      }
    }
    if (role === "superadmin") {
      socket.join("admin_room");
    }

    // Customers join their own private room so the server can push to them
    if (role === "customer") {
      socket.join(`customer:${userId}`);
    }

    // Riders share one room for new/cancelled delivery broadcasts.
    // Assignment-specific routing is done client-side via order.rider.
    if (role === "rider") {
      socket.join("riders_room");
      // Personal room so the server can push this rider's delivery chats
      // (conversation_updated) without broadcasting to every rider.
      socket.join(`rider:${userId}`);
    }

    // ── join_conversation ──────────────────────────
    // Client emits this when they open a conversation pane.
    // Both the customer and the admin join the same conv room.
    socket.on("join_conversation", async ({ conversationId }) => {
      if (!conversationId) return;

      const convo = await Conversation.findById(conversationId);
      if (!convo) return;

      // Customers can only join their own conversation
      if (role === "customer" && convo.customer.toString() !== userId) return;

      // Riders can only join their own delivery chats
      if (role === "rider") {
        if (!convo.rider || convo.rider.toString() !== userId) return;
      }

      // Branch admins can only join conversations for their branch.
      // convo.branch may be absent on legacy documents — allow those through
      // so old data doesn't permanently break; new conversations always have it.
      if (role === "admin" && socket.adminBranchId && convo.branch) {
        if (convo.branch.toString() !== socket.adminBranchId.toString()) return;
      }

      socket.join(`conv:${conversationId}`);

      // Reset unread counter and mark messages read for this side.
      // Order chats are customer<->rider; branch threads are customer<->admin.
      const otherRole =
        role === "rider" ? "customer" : convo.rider ? "rider" : "admin";
      await Message.updateMany(
        { conversation: conversationId, senderRole: otherRole, read: false },
        { $set: { read: true } },
      );

      if (role === "admin" || role === "superadmin") {
        await Conversation.findByIdAndUpdate(conversationId, { unreadAdmin: 0 });
        // Tell other admin tabs the count is cleared
        io.to("admin_room").emit("conversation_updated", { conversationId, unreadAdmin: 0 });
        if (socket.adminBranchId) {
          io.to(`branch_room:${socket.adminBranchId}`).emit("conversation_updated", {
            conversationId,
            unreadAdmin: 0,
          });
        }
      } else if (role === "rider") {
        await Conversation.findByIdAndUpdate(conversationId, { unreadRider: 0 });
        io.to(`rider:${userId}`).emit("conversation_updated", {
          conversationId,
          unreadRider: 0,
        });
      } else {
        await Conversation.findByIdAndUpdate(conversationId, { unreadCustomer: 0 });
        io.to(`customer:${userId}`).emit("conversation_updated", {
          conversationId,
          unreadCustomer: 0,
        });
      }
    });

    // ── leave_conversation ─────────────────────────
    socket.on("leave_conversation", ({ conversationId }) => {
      if (conversationId) socket.leave(`conv:${conversationId}`);
    });

    // ── send_message ───────────────────────────────
    socket.on("send_message", async ({ conversationId, text }, ack) => {
      try {
        if (!conversationId || !text?.trim()) {
          return ack?.({ success: false, message: "Missing fields" });
        }

        const convo = await Conversation.findById(conversationId);
        if (!convo) return ack?.({ success: false, message: "Conversation not found" });

        // Superadmin is read-only — they can view but not send messages
        if (role === "superadmin") {
          return ack?.({ success: false, message: "Superadmin cannot send messages. Only branch admins can reply." });
        }

        // Ownership guard
        if (role === "customer" && convo.customer.toString() !== userId) {
          return ack?.({ success: false, message: "Forbidden" });
        }

        // Riders can only message their own delivery chats
        if (role === "rider") {
          if (!convo.rider || convo.rider.toString() !== userId) {
            return ack?.({ success: false, message: "Forbidden" });
          }
        }

        // Branch admins can only message conversations belonging to their branch.
        // Legacy conversations without a branch field are allowed through.
        if (role === "admin" && socket.adminBranchId && convo.branch) {
          if (convo.branch.toString() !== socket.adminBranchId.toString()) {
            return ack?.({
              success: false,
              message: "You can only chat with customers of your branch.",
            });
          }
        }

        const senderRole = role === "rider" ? "rider" : role === "admin" || role === "superadmin" ? "admin" : "customer";

        // Persist
        const message = await Message.create({
          conversation: conversationId,
          sender: userId,
          senderRole,
          text: text.trim(),
        });

        const populated = await Message.findById(message._id).populate(
          "sender",
          "firstname lastname",
        );

        // Update conversation snapshot. Order chats notify the other two
        // sides; branch threads keep the original customer<->admin counters.
        const isOrderChat = !!convo.order;
        const unreadUpdate =
          senderRole === "customer"
            ? isOrderChat
              ? { $inc: { unreadAdmin: 1, unreadRider: 1 } }
              : { $inc: { unreadAdmin: 1 } }
            : senderRole === "rider"
              ? { $inc: { unreadAdmin: 1, unreadCustomer: 1 } }
              : isOrderChat
                ? { $inc: { unreadCustomer: 1, unreadRider: 1 } }
                : { $inc: { unreadCustomer: 1 } };

        await Conversation.findByIdAndUpdate(conversationId, {
          lastMessage: text.trim(),
          lastMessageAt: new Date(),
          ...unreadUpdate,
        });

        const updatedConvo = await Conversation.findById(conversationId).populate(
          "customer",
          "firstname lastname email",
        );

        // Broadcast the message to everyone in this conversation room
        io.to(`conv:${conversationId}`).emit("new_message", populated);

        // Notify the other sides' unread counters even if pane isn't open.
        const convBranchId = convo.branch?.toString();
        const convoRiderId = convo.rider?.toString();
        if (senderRole === "customer") {
          if (convBranchId) {
            io.to(`branch_room:${convBranchId}`).emit("conversation_updated", updatedConvo);
          }
          io.to("admin_room").emit("conversation_updated", updatedConvo);
          if (isOrderChat && convoRiderId) {
            io.to(`rider:${convoRiderId}`).emit("conversation_updated", updatedConvo);
          }
        } else if (senderRole === "rider") {
          io.to(`customer:${convo.customer.toString()}`).emit(
            "conversation_updated",
            updatedConvo,
          );
          if (convBranchId) {
            io.to(`branch_room:${convBranchId}`).emit("conversation_updated", updatedConvo);
          }
          io.to("admin_room").emit("conversation_updated", updatedConvo);
        } else {
          io.to(`customer:${convo.customer.toString()}`).emit(
            "conversation_updated",
            updatedConvo,
          );
          if (isOrderChat && convoRiderId) {
            io.to(`rider:${convoRiderId}`).emit("conversation_updated", updatedConvo);
          }
        }

        // Push notification to the customer when an admin/rider replies —
        // skipped when they're already reading this thread (non-blocking).
        if (senderRole !== "customer") {
          const customerId = convo.customer.toString();
          if (!isCustomerViewingConversation(conversationId, customerId)) {
            const sender = populated.sender;
            const senderName = sender
              ? `${sender.firstname ?? ""} ${sender.lastname ?? ""}`.trim()
              : "";
            pushNewMessageToCustomer({
              userId: customerId,
              orderId: convo.order?.toString() ?? null,
              senderName:
                senderName || (senderRole === "rider" ? "Your rider" : "7-Eleven staff"),
              text: text.trim(),
            });
          }
        }

        ack?.({ success: true, data: populated });
      } catch (err) {
        console.error("send_message error:", err.message);
        ack?.({ success: false, message: "Server error" });
      }
    });

    socket.on("disconnect", () => {
      // rooms are cleaned up automatically by socket.io
    });

    // ── rider_location ─────────────────────────────
    // Rider emits this every 5s while in_transit.
    // Server validates ownership then relays to the customer's room.
    socket.on("rider_location", async ({ orderId, latitude, longitude }) => {
      if (role !== "rider") return;
      if (!orderId || latitude == null || longitude == null) return;

      try {
        const Order = (await import("./models/Order.js")).default;
        const order = await Order.findById(orderId).select("user rider deliveryStatus");
        if (!order) return;
        if (order.rider?.toString() !== userId) return;
        if (!["assigned", "picked_up", "in_transit"].includes(order.deliveryStatus)) return;

        const customerId = order.user?.toString();
        if (customerId) {
          io.to(`customer:${customerId}`).emit("rider_location", {
            orderId,
            latitude,
            longitude,
            timestamp: Date.now(),
          });
        }
      } catch {
        // never break the socket connection on a location error
      }
    });
  });

  ioInstance = io;
  return io;
};
