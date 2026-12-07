import mongoose from "mongoose";
import Rider from "../../models/Rider.js";
import Order from "../../models/Order.js";
import Payment from "../../models/Payment.js";
import AuditLog from "../../models/AuditLog.js";
import { notifyDeliveryAssigned, notifyDeliveryCompleted } from "../../services/email.service.js";
import { pushOrderUpdate, pushNewDeliveryToRider } from "../../services/push.service.js";
import { emitOrderUpdated } from "../../socket.js";
import {
  MAX_ACTIVE_DELIVERIES_PER_RIDER,
  countActiveDeliveries,
  getMaxActiveDeliveries,
} from "../../utils/riderLoad.js";

/* -------------------------------------------------------------------------- */
/* GET RIDER PROFILE                                                          */
/* -------------------------------------------------------------------------- */

export const getProfile = async (req, res) => {
  try {
    const rider = await Rider.findOne({ user: req.user.userId })
      .populate("user", "-password")
      .populate("assignedBranch");

    if (!rider) {
      return res.status(404).json({
        success: false,
        message: "Rider profile not found",
      });
    }

    return res.status(200).json({
      success: true,
      data: rider,
    });
  } catch (err) {
    console.error("Get rider profile error:", err.message);
    return res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

/* -------------------------------------------------------------------------- */
/* UPDATE RIDER PROFILE                                                       */
/* -------------------------------------------------------------------------- */

export const updateProfile = async (req, res) => {
  try {
    const { phone, address, vehicleType, vehiclePlateNumber } = req.body;

    const rider = await Rider.findOne({ user: req.user.userId });

    if (!rider) {
      return res.status(404).json({
        success: false,
        message: "Rider profile not found",
      });
    }

    if (phone !== undefined) rider.phone = phone.trim();
    if (address !== undefined) rider.address = address.trim();
    if (vehicleType !== undefined) rider.vehicleType = vehicleType.trim();

    if (vehiclePlateNumber !== undefined) {
      const normalizedPlate = vehiclePlateNumber.trim().toUpperCase();
      const existing = await Rider.findOne({
        vehiclePlateNumber: normalizedPlate,
        _id: { $ne: rider._id },
      });
      if (existing) {
        return res.status(409).json({
          success: false,
          message: "Vehicle plate number is already registered",
        });
      }
      rider.vehiclePlateNumber = normalizedPlate;
    }

    await rider.save();

    const updated = await Rider.findById(rider._id)
      .populate("user", "-password")
      .populate("assignedBranch");

    return res.status(200).json({
      success: true,
      message: "Profile updated successfully",
      data: updated,
    });
  } catch (err) {
    console.error("Update rider profile error:", err.message);
    return res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

/* -------------------------------------------------------------------------- */
/* CHANGE AVAILABILITY STATUS                                                 */
/* -------------------------------------------------------------------------- */

export const updateAvailability = async (req, res) => {
  try {
    const { status } = req.body;

    if (!["available", "offline"].includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Status must be 'available' or 'offline'",
      });
    }

    const rider = await Rider.findOne({ user: req.user.userId });

    if (!rider) {
      return res.status(404).json({
        success: false,
        message: "Rider profile not found",
      });
    }

    // Can't go offline while delivering
    if (status === "offline" && rider.availabilityStatus === "delivering") {
      return res.status(400).json({
        success: false,
        message: "Cannot go offline while delivering an order",
      });
    }

    rider.availabilityStatus = status;
    await rider.save();

    return res.status(200).json({
      success: true,
      message: `Status updated to ${status}`,
      data: { availabilityStatus: rider.availabilityStatus },
    });
  } catch (err) {
    console.error("Update availability error:", err.message);
    return res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

/* -------------------------------------------------------------------------- */
/* GET AVAILABLE DELIVERIES (unassigned orders pending/processing)             */
/* -------------------------------------------------------------------------- */

export const getAvailableDeliveries = async (req, res) => {
  try {
    const rider = await Rider.findOne({ user: req.user.userId });

    if (!rider) {
      return res.status(404).json({ success: false, message: "Rider not found" });
    }

    const orders = await Order.find({
      deliveryStatus: "unassigned",
      status: { $in: ["pending", "processing"] },
      branch: rider.assignedBranch,
    })
      .populate("user", "firstname lastname email")
      .populate("branch", "name branchCode location")
      .populate({
        path: "orderItems",
        populate: { path: "product", select: "name price image" },
      })
      .sort({ createdAt: -1 });

    return res.status(200).json({
      success: true,
      deliveries: orders,
    });
  } catch (err) {
    console.error("Get available deliveries error:", err.message);
    return res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

/* -------------------------------------------------------------------------- */
/* GET MY DELIVERIES (assigned to this rider)                                 */
/* -------------------------------------------------------------------------- */

export const getMyDeliveries = async (req, res) => {
  try {
    const rider = await Rider.findOne({ user: req.user.userId });

    if (!rider) {
      return res.status(404).json({ success: false, message: "Rider not found" });
    }

    const orders = await Order.find({
      rider: rider._id,
      deliveryStatus: { $in: ["assigned", "picked_up", "in_transit"] },
      // Belt-and-braces: a cancelled/refunded order must never show as an
      // active delivery even if its deliveryStatus was left stale.
      status: { $in: ["pending", "processing"] },
    })
      .populate("user", "firstname lastname email")
      .populate("branch", "name branchCode location address")
      .populate({
        path: "orderItems",
        populate: { path: "product", select: "name price image" },
      })
      .sort({ createdAt: -1 });

    return res.status(200).json({
      success: true,
      deliveries: orders,
    });
  } catch (err) {
    console.error("Get my deliveries error:", err.message);
    return res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

/* -------------------------------------------------------------------------- */
/* GET DELIVERY HISTORY (completed/cancelled)                                  */
/* -------------------------------------------------------------------------- */

export const getDeliveryHistory = async (req, res) => {
  try {
    const rider = await Rider.findOne({ user: req.user.userId });

    if (!rider) {
      return res.status(404).json({ success: false, message: "Rider not found" });
    }

    const orders = await Order.find({
      rider: rider._id,
      deliveryStatus: "delivered",
    })
      .populate("user", "firstname lastname email")
      .populate("branch", "name branchCode")
      .populate({
        path: "orderItems",
        populate: { path: "product", select: "name price" },
      })
      .sort({ updatedAt: -1 });

    return res.status(200).json({
      success: true,
      deliveries: orders,
    });
  } catch (err) {
    console.error("Get delivery history error:", err.message);
    return res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

/* -------------------------------------------------------------------------- */
/* ACCEPT DELIVERY                                                            */
/* -------------------------------------------------------------------------- */

export const acceptDelivery = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid order ID" });
    }

    const rider = await Rider.findOne({ user: req.user.userId });

    if (!rider) {
      return res.status(404).json({ success: false, message: "Rider not found" });
    }

    if (rider.availabilityStatus === "offline") {
      return res.status(400).json({
        success: false,
        message: "You must be available to accept deliveries",
      });
    }

    // Capacity cap — small branches (1-2 riders) overload fast, so a rider
    // already carrying the superadmin-configured max can't stack more.
    // Admin can still force-assign past the cap if needed.
    // Checked BEFORE the atomic claim so overload never races the assignment.
    const activeCount = await countActiveDeliveries(rider._id);
    const liveCap = await getMaxActiveDeliveries();
    if (activeCount >= liveCap) {
      return res.status(400).json({
        success: false,
        message: `You are at capacity (${activeCount}/${liveCap} active deliveries). Finish one before accepting more.`,
      });
    }

    // Atomic claim — read-check-then-save loses races when two riders tap
    // accept at once, so the guard lives in the query itself. Null means the
    // order was taken, cancelled/refunded, or belongs to another branch.
    const order = await Order.findOneAndUpdate(
      {
        _id: id,
        deliveryStatus: "unassigned",
        status: { $in: ["pending", "processing"] },
        branch: rider.assignedBranch,
      },
      { $set: { rider: rider._id, deliveryStatus: "assigned", status: "processing" } },
      { new: true },
    );

    if (!order) {
      const exists = await Order.findById(id).select("_id");
      if (!exists) {
        return res.status(404).json({ success: false, message: "Order not found" });
      }
      return res.status(400).json({
        success: false,
        message: "This delivery is no longer available",
      });
    }

    rider.availabilityStatus = "delivering";
    await rider.save();

    // Audit log
    await AuditLog.create({
      user: req.user.userId,
      action: "accepted_delivery",
      target: "Order",
      targetId: order._id,
      details: `Rider accepted delivery for order #${order._id.toString().slice(-6).toUpperCase()}`,
    });

    const updated = await Order.findById(order._id)
      .populate("user", "firstname lastname email")
      .populate("branch", "name branchCode location address")
      .populate({
        path: "orderItems",
        populate: { path: "product", select: "name price image" },
      })
      .populate({
        path: "rider",
        select: "phone vehicleType vehiclePlateNumber",
        populate: { path: "user", select: "firstname lastname" },
      });

    /* Email notification to rider (non-blocking) */
    const riderUser = await (await import("../../models/User.js")).default.findById(rider.user);
    if (riderUser?.email) {
      notifyDeliveryAssigned({
        _id: rider._id,
        name: `${riderUser.firstname} ${riderUser.lastname}`,
        email: riderUser.email,
        order: {
          orderId: order._id.toString(),
          customerName: updated.user ? `${updated.user.firstname} ${updated.user.lastname}` : "Customer",
          branchName: updated.branch?.name || "Unknown",
          branchAddress: updated.branch?.address?.street || updated.branch?.location || "",
          totalAmount: updated.totalAmount,
        },
      }).catch(() => {});
    }

    emitOrderUpdated(updated);

    /* Push notification to the customer's devices (non-blocking) */
    pushOrderUpdate(updated, {
      title: `Order #${order._id.toString().slice(-6).toUpperCase()} — rider assigned`,
      body: "Your rider has accepted the delivery and will pick it up soon.",
    });

    return res.status(200).json({
      success: true,
      message: "Delivery accepted",
      data: updated,
    });
  } catch (err) {
    console.error("Accept delivery error:", err.message);
    return res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

/* -------------------------------------------------------------------------- */
/* UPDATE DELIVERY STATUS                                                     */
/* -------------------------------------------------------------------------- */

export const updateDeliveryStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { deliveryStatus } = req.body;

    const validTransitions = {
      assigned: ["picked_up"],
      picked_up: ["in_transit"],
      in_transit: ["delivered"],
    };

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid order ID" });
    }

    const rider = await Rider.findOne({ user: req.user.userId });

    if (!rider) {
      return res.status(404).json({ success: false, message: "Rider not found" });
    }

    const order = await Order.findById(id);

    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    if (order.rider?.toString() !== rider._id.toString()) {
      return res.status(403).json({
        success: false,
        message: "This delivery is not assigned to you",
      });
    }

    // A cancelled/refunded order is dead — the rider must not progress it.
    if (["cancelled", "refunded"].includes(order.status)) {
      return res.status(400).json({
        success: false,
        message: `Order was ${order.status} — delivery is closed.`,
      });
    }

    const allowed = validTransitions[order.deliveryStatus] || [];
    if (!allowed.includes(deliveryStatus)) {
      return res.status(400).json({
        success: false,
        message: `Cannot transition from '${order.deliveryStatus}' to '${deliveryStatus}'`,
      });
    }

    order.deliveryStatus = deliveryStatus;

    if (deliveryStatus === "delivered") {
      order.status = "completed";
    }

    await order.save();

    // Credit loyalty points once the order is delivered (idempotent — the
    // service ignores orders that already earned points).
    if (deliveryStatus === "delivered") {
      const { awardOrderPoints } = await import("../../services/loyalty.service.js");
      awardOrderPoints(order).catch(() => {});
    }

    // Recompute availability from actual load: still carrying other active
    // orders -> stay "delivering", otherwise back to "available".
    // (Never touches "offline" — refreshRiderAvailability guards that.)
    const { refreshRiderAvailability } = await import("../../utils/riderLoad.js");
    const freshRider = await Rider.findById(rider._id);
    if (freshRider) {
      if (deliveryStatus !== "delivered" && freshRider.availabilityStatus !== "offline") {
        freshRider.availabilityStatus = "delivering";
        await freshRider.save();
      } else {
        await refreshRiderAvailability(freshRider);
      }
    }

    // Delivery completed — settle the payment. COD-style methods are paid
    // in person at the door; prepaid gateways would already be "paid".
    if (deliveryStatus === "delivered" && order.payment) {
      await Payment.findByIdAndUpdate(order.payment, {
        status: "paid",
        paidAt: new Date(),
      });
    }

    // Audit log
    await AuditLog.create({
      user: req.user.userId,
      action: `delivery_${deliveryStatus}`,
      target: "Order",
      targetId: order._id,
      details: `Rider updated delivery status to ${deliveryStatus} for order #${order._id.toString().slice(-6).toUpperCase()}`,
    });

    const updated = await Order.findById(order._id)
      .populate("user", "firstname lastname email")
      .populate("branch", "name branchCode location address")
      .populate({
        path: "orderItems",
        populate: { path: "product", select: "name price image" },
      })
      .populate({
        path: "rider",
        select: "phone vehicleType vehiclePlateNumber",
        populate: { path: "user", select: "firstname lastname" },
      });

    /* Email notification on delivery completed (non-blocking) */
    if (deliveryStatus === "delivered" && updated?.user?.email) {
      notifyDeliveryCompleted({
        _id: updated._id,
        customerName: `${updated.user.firstname} ${updated.user.lastname}`,
        customerEmail: updated.user.email,
        totalAmount: updated.totalAmount,
      }).catch(() => {});
    }

    emitOrderUpdated(updated);

    /* Push notification to the customer's devices (non-blocking) —
       picked_up / in_transit / delivered messages are derived from the order. */
    pushOrderUpdate(updated);

    return res.status(200).json({
      success: true,
      message: `Delivery status updated to ${deliveryStatus}`,
      data: updated,
    });
  } catch (err) {
    console.error("Update delivery status error:", err.message);
    return res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

/* -------------------------------------------------------------------------- */
/* GET RIDER STATS                                                            */
/* -------------------------------------------------------------------------- */

export const getStats = async (req, res) => {
  try {
    const rider = await Rider.findOne({ user: req.user.userId });

    if (!rider) {
      return res.status(404).json({ success: false, message: "Rider not found" });
    }

    const [activeDeliveries, completedDeliveries, totalEarnings] = await Promise.all([
      Order.countDocuments({
        rider: rider._id,
        deliveryStatus: { $in: ["assigned", "picked_up", "in_transit"] },
      }),
      Order.countDocuments({
        rider: rider._id,
        deliveryStatus: "delivered",
      }),
      Order.aggregate([
        {
          $match: {
            rider: rider._id,
            deliveryStatus: "delivered",
          },
        },
        {
          $group: {
            _id: null,
            total: { $sum: "$totalAmount" },
          },
        },
      ]),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        activeDeliveries,
        completedDeliveries,
        totalEarnings: totalEarnings[0]?.total || 0,
        availabilityStatus: rider.availabilityStatus,
      },
    });
  } catch (err) {
    console.error("Get rider stats error:", err.message);
    return res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

/* -------------------------------------------------------------------------- */
/* PUSH TOKEN REGISTRATION (rider app)                                        */
/* -------------------------------------------------------------------------- */

export const registerPushToken = async (req, res) => {
  try {
    const { token } = req.body ?? {};
    if (!token || typeof token !== "string") {
      return res.status(400).json({ success: false, message: "token is required" });
    }
    const rider = await Rider.findOne({ user: req.user.userId });
    if (!rider) return res.status(404).json({ success: false, message: "Rider not found" });
    const already = rider.pushTokens.some((t) => t.token === token);
    if (!already) { rider.pushTokens.push({ token }); await rider.save(); }
    return res.status(200).json({ success: true, message: "Push token registered" });
  } catch (err) {
    console.error("registerPushToken error:", err.message);
    return res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

export const unregisterPushToken = async (req, res) => {
  try {
    const { token } = req.body ?? {};
    if (!token || typeof token !== "string") {
      return res.status(400).json({ success: false, message: "token is required" });
    }
    await Rider.findOneAndUpdate({ user: req.user.userId }, { $pull: { pushTokens: { token } } });
    return res.status(200).json({ success: true, message: "Push token unregistered" });
  } catch (err) {
    console.error("unregisterPushToken error:", err.message);
    return res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};
