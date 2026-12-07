import express from "express";
import {
  getProfile,
  updateProfile,
  updateAvailability,
  getAvailableDeliveries,
  getMyDeliveries,
  getDeliveryHistory,
  acceptDelivery,
  updateDeliveryStatus,
  getStats,
  registerPushToken,
  unregisterPushToken,
} from "../../controllers/rider/rider.controller.js";

const router = express.Router();

// Profile
router.get("/profile/me", getProfile);
router.patch("/profile/me", updateProfile);

// Availability
router.patch("/availability", updateAvailability);

// Stats
router.get("/stats", getStats);

// Push notification token registration
router.post("/notifications/register", registerPushToken);
router.post("/notifications/unregister", unregisterPushToken);

// Deliveries
router.get("/deliveries/available", getAvailableDeliveries);
router.get("/deliveries/mine", getMyDeliveries);
router.get("/deliveries/history", getDeliveryHistory);
router.patch("/deliveries/:id/accept", acceptDelivery);
router.patch("/deliveries/:id/status", updateDeliveryStatus);

export default router;
