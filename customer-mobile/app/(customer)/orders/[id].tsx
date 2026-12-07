import { useCallback, useEffect, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  Pressable,
  ScrollView,
  ActivityIndicator,
  Alert,
  Image,
} from "react-native";
import {
  ChevronLeft,
  MapPin,
  Store,
  PackageSearch,
  RotateCcw,
  Check,
  Circle,
  Truck,
  Bike,
  Phone,
  MessageCircle,
  Star,
  Pencil,
  Printer,
  Share2,
} from "lucide-react-native";
import QRCodeSVG from "react-native-qrcode-svg";
import MapView, { Marker, UrlTile } from "react-native-maps";
import {
  printReceipt,
  shareReceipt,
  type ReceiptOrder,
} from "@/utils/receipt";
import { router, useLocalSearchParams } from "expo-router";

import { useTheme } from "@/hooks/useTheme";
import ThemedView from "@/components/ThemedView";
import ReviewModal from "@/components/ReviewModal";
import api from "@/api/axios";
import { useSocket } from "@/context/SocketContext";
import { useCart } from "@/context/CartContext";

// --------------------------------------------------
// TYPES
// --------------------------------------------------

type ServerStatus = "pending" | "processing" | "completed" | "cancelled" | "refunded";

type ProofOfDelivery = {
  photoUrl?: string | null;
  scannedAt?: string | null;
  riderId?: string | { _id?: string } | null;
  qrToken?: string | null;
};

type OrderItem = {
  _id: string;
  quantity: number;
  unitPrice: number;
  subTotal: number;
  product?: { _id?: string; name?: string; price?: number; image?: string };
};

type RiderInfo = {
  _id: string;
  phone?: string;
  vehicleType?: string;
  vehiclePlateNumber?: string;
  user?: { firstname?: string; lastname?: string } | null;
};

type OrderDetail = {
  _id: string;
  status: ServerStatus;
  deliveryStatus?: "unassigned" | "assigned" | "picked_up" | "in_transit" | "delivered";
  rider?: RiderInfo | string | null;
  totalAmount: number;
  deliveryFee?: number;
  promoCode?: string;
  promoDiscount?: number;
  deliveryAddress?: string;
  createdAt: string;
  updatedAt?: string;
  user?: { firstname?: string; lastname?: string; email?: string } | null;
  branch?: { _id?: string; name?: string; branchCode?: string; location?: string };
  payment?: {
    paymentMethod: string;
    status: "pending" | "paid" | "failed" | "cancelled" | "refunded";
  } | null;
  orderItems: OrderItem[];
  proofOfDelivery?: ProofOfDelivery | null;
};

// --------------------------------------------------
// HELPERS
// --------------------------------------------------

const STATUS_LABEL: Record<ServerStatus, string> = {
  pending: "Pending",
  processing: "Processing",
  completed: "Completed",
  cancelled: "Cancelled",
  refunded: "Refunded",
};

const STATUS_COLOR: Record<ServerStatus, string> = {
  pending: "#FF6720",
  processing: "#FF6720",
  completed: "#007A53",
  cancelled: "#DA291C",
  refunded: "#888888",
};

const STATUS_BG: Record<ServerStatus, string> = {
  pending: "#FFF3E8",
  processing: "#FFF3E8",
  completed: "#E8F5EF",
  cancelled: "#FFF0F0",
  refunded: "#F0F0F0",
};

const DELIVERY_LABEL: Record<string, string> = {
  unassigned: "Waiting for rider",
  assigned: "Rider assigned",
  picked_up: "Picked up",
  in_transit: "On the way",
  delivered: "Delivered",
};

const PAYMENT_LABELS: Record<string, string> = {
  cash: "Cash on Delivery",
  card: "Card",
  gcash: "GCash",
  maya: "Maya",
  bank_transfer: "Bank Transfer",
  other: "Other",
};

const PAYMENT_STATUS_LABEL: Record<string, string> = {
  pending: "Pending",
  paid: "Paid",
  failed: "Failed",
  cancelled: "Cancelled",
  refunded: "Refunded",
};

const PAYMENT_STATUS_COLOR: Record<string, string> = {
  pending: "#FF6720",
  paid: "#007A53",
  failed: "#DA291C",
  cancelled: "#DA291C",
  refunded: "#888888",
};

const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString("en-PH", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

// Ordered timeline steps for active orders — the 6-stage pipeline shown
// live as the admin accepts and the rider progresses through delivery.
const TIMELINE_STEPS = [
  { key: "placed", label: "Order placed" },
  { key: "preparing", label: "Preparing your order" },
  { key: "assigned", label: "Rider assigned" },
  { key: "picked_up", label: "Picked up" },
  { key: "in_transit", label: "On the way" },
  { key: "completed", label: "Completed" },
] as const;

// Which pipeline step the order is currently on (-1 when terminal)
const activeStepIndex = (
  status: ServerStatus,
  deliveryStatus?: string
): number => {
  if (status === "completed") {
    // If delivered, show the final step; otherwise show the completed step
    return deliveryStatus === "delivered" ? 5 : 4;
  }
  if (status === "cancelled" || status === "refunded") return -1;
  if (status === "processing") {
    switch (deliveryStatus) {
      case "assigned":
        return 2;
      case "picked_up":
        return 3;
      case "in_transit":
        return 4;
      case "delivered":
        return 5;
      default:
        return 1; // preparing
    }
  }
  return 0; // pending = placed
};

// --------------------------------------------------
// SCREEN
// --------------------------------------------------

export default function OrderDetailScreen() {
  const { id: raw } = useLocalSearchParams<{ id: string | string[] }>();
  const id = Array.isArray(raw) ? raw[0] : raw;
  const { theme } = useTheme();
  const { colors } = theme;

  const { socket } = useSocket();
  const { addItem, clearCart } = useCart();

  const [order, setOrder] = useState<OrderDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [cancelling, setCancelling] = useState(false);
  const [qrCode, setQrCode] = useState<string | null>(null);
  const [qrLoading, setQrLoading] = useState(false);
  const [qrError, setQrError] = useState<string | null>(null);

  // Reviews — keyed by productId for the delivered order
  type EligibilityItem = {
    productId: string;
    productName?: string;
    myReview: { rating: number; comment: string } | null;
  };
  const [reviewable, setReviewable] = useState<Record<string, EligibilityItem["myReview"]>>({});
  const [reviewTarget, setReviewTarget] = useState<{
    productId: string;
    name: string;
    rating: number;
    comment: string;
  } | null>(null);

  const [receiptBusy, setReceiptBusy] = useState<"print" | "share" | null>(null);

  const fetchOrder = useCallback(async () => {
    if (!id) { setLoading(false); return; }
    try {
      setLoading(true);
      const res = await api.get(`/orders/${id}`);
      setOrder(res.data?.data ?? null);
    } catch (err: any) {
      if (err?.response?.status === 401) router.replace("/(auth)/login");
      else if (err?.response?.status === 404) setOrder(null);
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- data fetching on mount
    fetchOrder();
  }, [fetchOrder]);

  // Load review state once the order is completed + delivered
  const fetchReviewState = useCallback(async () => {
    if (!id) return;
    try {
      const res = await api.get(`/customer/reviews/eligible/${id}`);
      const data = res.data?.data;
      if (!data?.eligible) return;
      const map: Record<string, EligibilityItem["myReview"]> = {};
      for (const item of data.items ?? []) {
        map[item.productId] = item.myReview;
      }
      setReviewable(map);
    } catch {
      // Non-fatal — review buttons just won't show
    }
  }, [id]);

  // Live updates — server emits `order_updated` to customer:{userId}
  useEffect(() => {
    if (!socket || !id) return;
    const handler = (updated: OrderDetail) => {
      if (updated?._id === id) setOrder(updated);
    };
    socket.on("order_updated", handler);
    return () => {
      socket.off("order_updated", handler);
    };
  }, [socket, id]);

  // Live rider GPS — server relays `rider_location` from the rider's socket
  const [riderLocation, setRiderLocation] = useState<{ latitude: number; longitude: number } | null>(null);
  useEffect(() => {
    if (!socket || !id) return;
    const handler = (data: { orderId: string; latitude: number; longitude: number }) => {
      if (data?.orderId === id) {
        setRiderLocation({ latitude: data.latitude, longitude: data.longitude });
      }
    };
    socket.on("rider_location", handler);
    return () => { socket.off("rider_location", handler); };
  }, [socket, id]);

  // Clear rider location when delivery is no longer in_transit
  useEffect(() => {
    if (order?.deliveryStatus !== "in_transit") setRiderLocation(null);
  }, [order?.deliveryStatus]);

  // Which delivery verification flow the platform uses. "photo_only" means
  // the rider completes with a camera photo — the customer never shows a QR.
  // Non-blocking: defaults to QR flow until the setting loads.
  const [verificationMode, setVerificationMode] = useState<"qr_and_photo" | "photo_only" | null>(null);
  useEffect(() => {
    let mounted = true;
    api
      .get("/settings/delivery-verification")
      .then((res) => {
        const mode = res.data?.data?.mode;
        if (mounted && (mode === "qr_and_photo" || mode === "photo_only")) {
          setVerificationMode(mode);
        }
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, []);
  const qrEnabled = verificationMode !== "photo_only";

  // Fetch QR code for delivery verification (only for processing orders with rider assigned)
  useEffect(() => {
    if (!id || !order) return;
    // Only show QR for orders that are being delivered (processing with rider),
    // and only when the QR flow is enabled platform-wide.
    if (!qrEnabled || order.status !== "processing" || order.deliveryStatus === "unassigned") {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- sync QR state with order status
      setQrCode(null);
      setQrError(null);
      return;
    }
    const fetchQR = async () => {
      try {
        setQrLoading(true);
        setQrError(null);
        const res = await api.get(`/customer/orders/qr`, { params: { orderId: id } });
        const data = res.data?.data ?? {};
        
        // qrValue is the raw order ID string — feed it directly into
        // QRCodeSVG's value prop. The library renders the QR image itself.
        if (!data.qrValue) {
          setQrCode(null);
          setQrError("QR unavailable");
          return;
        }
        
        setQrCode(data.qrValue);
      } catch (err: any) {
        setQrError(err?.response?.data?.message ?? "Could not load QR code");
        setQrCode(null);
      } finally {
        setQrLoading(false);
      }
    };
    fetchQR();
  }, [id, order, qrEnabled]);

  // Reviews become available once the order is completed + delivered
  useEffect(() => {
    if (order?.status === "completed" && order?.deliveryStatus === "delivered") {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on eligibility
      fetchReviewState();
    }
  }, [order?.status, order?.deliveryStatus, fetchReviewState]);

  const handleCancel = () => {
    if (!order) return;
    Alert.alert("Cancel Order", "Are you sure you want to cancel this order?", [
      { text: "No", style: "cancel" },
      {
        text: "Yes, Cancel",
        style: "destructive",
        onPress: async () => {
          try {
            setCancelling(true);
            const res = await api.patch(`/orders/${order._id}/cancel`);
            if (res.data?.data) setOrder(res.data.data);
          } catch (err: any) {
            Alert.alert("Error", err?.response?.data?.message ?? "Failed to cancel order.");
          } finally {
            setCancelling(false);
          }
        },
      },
    ]);
  };

  const handleReviewSubmit = async (rating: number, comment: string) => {
    if (!reviewTarget || !order) return;
    try {
      await api.post("/customer/reviews", {
        orderId: order._id,
        productId: reviewTarget.productId,
        rating,
        comment,
      });
      setReviewable((prev) => ({
        ...prev,
        [reviewTarget.productId]: { rating, comment },
      }));
      Alert.alert("Thank you!", "Your review has been saved.");
    } catch (err: any) {
      Alert.alert("Error", err?.response?.data?.message ?? "Failed to save review.");
      throw err;
    }
  };

  const isDelivered = order?.status === "completed" && order?.deliveryStatus === "delivered";

  const buildReceiptOrder = (): ReceiptOrder | null => {
    if (!order) return null;
    return {
      ...order,
      customerName: order.user
        ? `${order.user.firstname} ${order.user.lastname}`
        : undefined,
    };
  };

  const handlePrintReceipt = async () => {
    const receipt = buildReceiptOrder();
    if (!receipt) return;
    setReceiptBusy("print");
    try {
      await printReceipt(receipt);
    } catch {
      Alert.alert("Error", "Could not open the print dialog.");
    } finally {
      setReceiptBusy(null);
    }
  };

  const handleShareReceipt = async () => {
    const receipt = buildReceiptOrder();
    if (!receipt) return;
    setReceiptBusy("share");
    try {
      await shareReceipt(receipt);
    } catch {
      Alert.alert("Error", "Could not generate the receipt.");
    } finally {
      setReceiptBusy(null);
    }
  };

  const handleReorder = () => {
    if (!order || order.orderItems.length === 0) return;
    clearCart();
    for (const item of order.orderItems) {
      const pid =
        typeof item.product === "object" ? item.product?._id : undefined;
      if (!pid) continue;
      addItem(
        {
          id: pid,
          name: item.product?.name ?? "Product",
          category: "Reorder",
          price: item.unitPrice ?? item.product?.price ?? 0,
          image: item.product?.image,
        },
        item.quantity,
      );
    }
    router.push("/(customer)/cart");
  };

  if (loading) {
    return (
      <ThemedView style={styles.centered}>
        <ActivityIndicator size="large" color="#007A53" />
        <Text style={[styles.loadingText, { color: colors.muted }]}>Loading order…</Text>
      </ThemedView>
    );
  }

  if (!order) {
    return (
      <ThemedView style={styles.centered}>
        <Text style={[styles.errorText, { color: colors.headline }]}>Order not found.</Text>
        <Pressable style={styles.retryButton} onPress={() => router.back()}>
          <Text style={styles.retryText}>Go Back</Text>
        </Pressable>
      </ThemedView>
    );
  }

  const statusColor = STATUS_COLOR[order.status] ?? "#888888";
  const statusBg = STATUS_BG[order.status] ?? "#F0F0F0";
  const canCancel = order.status === "pending" || order.status === "processing";
  const isTerminal = order.status === "cancelled" || order.status === "refunded";
  const currentStep = activeStepIndex(order.status, order.deliveryStatus);

  const subtotal = (order.orderItems ?? []).reduce((s, i) => s + (i.subTotal ?? 0), 0);

  return (
    <ThemedView style={styles.screen}>
      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={styles.content}>
        {/* Header */}
        <View style={styles.header}>
          <Pressable
            onPress={() => router.back()}
            style={[styles.backBtn, { backgroundColor: colors.surface, borderColor: colors.border }]}
          >
            <ChevronLeft size={22} color={colors.headline} />
          </Pressable>
          <View style={{ flex: 1 }}>
            <Text style={[styles.smallTitle, { color: colors.muted }]}>Order tracking</Text>
            <Text style={[styles.title, { color: colors.headline }]}>
              #{(order._id ?? "").slice(-6).toUpperCase() || "—"}
            </Text>
          </View>
          <View style={[styles.statusBadge, { backgroundColor: statusBg }]}>
            <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
            <Text style={[styles.statusText, { color: statusColor }]}>{STATUS_LABEL[order.status] ?? order.status ?? "Unknown"}</Text>
          </View>
        </View>

        <Text style={[styles.dateText, { color: colors.muted }]}>{formatDate(order.createdAt)}</Text>

        {/* Timeline + QR Code */}
        {!isTerminal ? (
          <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            {TIMELINE_STEPS.map((step, idx) => {
              const done = idx < currentStep;
              const current = idx === currentStep;
              return (
                <View key={step.key} style={styles.stepRow}>
                  <View style={styles.stepLeft}>
                    <View
                      style={[
                        styles.stepDot,
                        {
                          backgroundColor: done || current ? "#007A53" : colors.background,
                          borderColor: done || current ? "#007A53" : colors.border,
                        },
                      ]}
                    >
                      {done && <Check size={12} color="#fff" />}
                      {current && !done && <Circle size={10} color="#FFFFFF" fill="#FFFFFF" />}
                      {!done && !current && <Circle size={10} color={colors.muted} />}
                    </View>
                    {idx < TIMELINE_STEPS.length - 1 && (
                      <View
                        style={[
                          styles.stepLine,
                          { backgroundColor: done ? "#007A53" : colors.border },
                        ]}
                      />
                    )}
                  </View>
                  <View style={styles.stepTextWrap}>
                    <Text
                      style={[
                        styles.stepTitle,
                        { color: current ? "#007A53" : done ? colors.headline : colors.muted },
                      ]}
                    >
                      {step.label}
                    </Text>
                    {current && order.deliveryStatus && order.deliveryStatus !== "unassigned" && (
                      <View style={styles.deliveryRow}>
                        <Truck size={12} color={colors.muted} />
                        <Text style={[styles.deliveryText, { color: colors.muted }]}>
                          {DELIVERY_LABEL[order.deliveryStatus] ?? order.deliveryStatus}
                        </Text>
                      </View>
                    )}
                  </View>
                </View>
              );
            })}
          </View>
        ) : (
          <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <Text style={[styles.terminalText, { color: statusColor }]}>
              This order was {order.status}.
            </Text>
          </View>
        )}

        {/* Assigned rider */}
        {typeof order.rider === "object" && order.rider !== null ? (
          <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <Text style={[styles.sectionTitle, { color: colors.headline }]}>
              Your rider
            </Text>
            <View style={styles.riderRow}>
              <View style={styles.riderAvatar}>
                <Truck size={20} color="#007A53" />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={[styles.riderName, { color: colors.headline }]}>
                  {order.rider.user
                    ? `${order.rider.user.firstname ?? ""} ${order.rider.user.lastname ?? ""}`.trim() || "Rider"
                    : "Rider"}
                </Text>
                {(order.rider.vehicleType || order.rider.vehiclePlateNumber) && (
                  <View style={styles.riderSubRow}>
                    <Bike size={13} color={colors.muted} />
                    <Text style={[styles.riderSub, { color: colors.muted }]}>
                      {[order.rider.vehicleType, order.rider.vehiclePlateNumber].filter(Boolean).join(" • ")}
                    </Text>
                  </View>
                )}
                {order.rider.phone && (
                  <View style={styles.riderSubRow}>
                    <Phone size={13} color={colors.muted} />
                    <Text style={[styles.riderSub, { color: colors.muted }]}>
                      {order.rider.phone}
                    </Text>
                  </View>
                )}
              </View>
            </View>
            <Pressable
              onPress={() =>
                router.push({
                  pathname: "/(customer)/rider-chat",
                  params: { orderId: order._id },
                })
              }
              style={styles.chatRiderBtn}
            >
              <MessageCircle size={16} color="#FFFFFF" />
              <Text style={styles.chatRiderText}>Message rider</Text>
            </Pressable>
          </View>
        ) : (
          order.deliveryStatus === "unassigned" && !isTerminal && (
            <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
              <Text style={[styles.mutedText, { color: colors.muted }]}>
                Waiting for a rider to accept your order…
              </Text>
            </View>
          )
        )}

        {/* Live rider map — shown when rider is in_transit and location available */}
        {riderLocation && order.deliveryStatus === "in_transit" && (
          <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <View style={styles.sectionHeader}>
              <Truck size={16} color="#007A53" />
              <Text style={[styles.sectionTitle, { color: colors.headline }]}>
                Rider location · Live
              </Text>
              <View style={styles.livePulse} />
            </View>
            <View style={styles.liveMapFrame}>
              <MapView
                style={styles.liveMap}
                mapType="none"
                region={{
                  latitude: riderLocation.latitude,
                  longitude: riderLocation.longitude,
                  latitudeDelta: 0.01,
                  longitudeDelta: 0.01,
                }}
                scrollEnabled={false}
                zoomEnabled={false}
                rotateEnabled={false}
                pitchEnabled={false}
              >
                <UrlTile
                  urlTemplate="https://tile.openstreetmap.org/{z}/{x}/{y}.png"
                  maximumZ={19}
                  flipY={false}
                />
                <Marker
                  coordinate={riderLocation}
                  title="Your rider"
                >
                  <View style={styles.riderPin}>
                    <Truck size={18} color="#fff" />
                  </View>
                </Marker>
              </MapView>
            </View>
            <Text style={[styles.liveMapHint, { color: colors.muted }]}>
              Updates every 5 seconds
            </Text>
          </View>
        )}

        {/* QR Code for Delivery Verification — hidden in photo_only mode */}
        {qrEnabled && order.status === "processing" && (          <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <Text style={[styles.sectionTitle, { color: colors.headline }]}>
              Delivery Verification
            </Text>
            <Text style={[styles.sectionSubtitle, { color: colors.muted }]}>
              Show this QR code to your rider to confirm delivery
            </Text>
            {qrLoading ? (
              <View style={styles.centered}>
                <ActivityIndicator size="large" color="#007A53" />
                <Text style={[styles.loadingText, { color: colors.muted }]}>
                  Loading QR code...
                </Text>
              </View>
            ) : qrError ? (
              <View style={styles.centered}>
                <Text style={[styles.errorText, { color: "#DA291C" }]}>
                  {qrError}
                </Text>
              </View>
            ) : qrCode ? (
              <View style={styles.qrContainer}>
                <QRCodeSVG
                  value={qrCode}
                  size={200}
                  backgroundColor="#FFFFFF"
                  color="#000000"
                />
                <Text style={[styles.qrLabel, { color: colors.muted }]}>
                  Show this to your rider to confirm delivery
                </Text>
              </View>
            ) : (
              <Text style={[styles.mutedText, { color: colors.muted }]}>
                QR code not available
              </Text>
            )}
          </View>
        )}

        {/* Proof of Delivery (when completed) */}
        {order.proofOfDelivery?.photoUrl && (
          <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <Text style={[styles.sectionTitle, { color: colors.headline }]}>
              Proof of Delivery
            </Text>
            <Image
              source={{ uri: order.proofOfDelivery?.photoUrl }}
              style={styles.proofImage}
              resizeMode="cover"
            />
            {order.proofOfDelivery?.scannedAt && (
              <Text style={[styles.proofDate, { color: colors.muted }]}>
                Delivered at: {new Date(order.proofOfDelivery.scannedAt).toLocaleString("en-PH")}
              </Text>
            )}
          </View>
        )}

        {/* Branch + address */}
        <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
          <View style={styles.metaRow}>
            <Store size={16} color="#007A53" />
            <View style={{ flex: 1 }}>
              <Text style={[styles.metaTitle, { color: colors.headline }]}>
                {order.branch?.name ?? "Branch"}
                {order.branch?.branchCode ? `  #${order.branch.branchCode}` : ""}
              </Text>
              {(order.branch as any)?.location && (
                <Text style={[styles.metaSub, { color: colors.muted }]}>{(order.branch as any).location}</Text>
              )}
            </View>
          </View>
          <View style={[styles.divider, { backgroundColor: colors.border }]} />
          <View style={styles.metaRow}>
            <MapPin size={16} color="#007A53" />
            <View style={{ flex: 1 }}>
              <Text style={[styles.metaTitle, { color: colors.headline }]}>Delivery address</Text>
              <Text style={[styles.metaSub, { color: colors.muted }]}>
                {order.deliveryAddress || "—"}
              </Text>
            </View>
          </View>
        </View>

        {/* Items */}
        <Text style={[styles.sectionTitle, { color: colors.headline }]}>Items</Text>
        <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
          {order.orderItems.map((item, idx) => {
            const pid = typeof item.product === "object" ? item.product?._id : undefined;
            const myReview = pid ? reviewable[pid] : undefined;
            return (
              <View key={item._id}>
                <View style={styles.itemRow}>
                  <View style={[styles.thumb, { backgroundColor: colors.background }]}>
                    {item.product?.image ? (
                      <Image source={{ uri: item.product.image }} style={styles.thumbImg} resizeMode="cover" />
                    ) : (
                      <PackageSearch size={20} color={colors.muted} />
                    )}
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.itemName, { color: colors.headline }]} numberOfLines={1}>
                      {item.product?.name ?? "Product"}
                    </Text>
                    <Text style={[styles.itemQty, { color: colors.muted }]}>Qty: {item.quantity}</Text>
                  </View>
                  <Text style={styles.itemPrice}>₱{(item.subTotal ?? 0).toFixed(2)}</Text>
                </View>

                {/* Rate / edit review — delivered orders only */}
                {pid && myReview !== undefined && (
                  <Pressable
                    style={[styles.reviewBtn, { borderColor: colors.border }]}
                    onPress={() =>
                      setReviewTarget({
                        productId: pid,
                        name: item.product?.name ?? "Product",
                        rating: myReview?.rating ?? 0,
                        comment: myReview?.comment ?? "",
                      })
                    }
                  >
                    {myReview ? (
                      <>
                        {[1, 2, 3, 4, 5].map((v) => (
                          <Star
                            key={v}
                            size={13}
                            color={v <= (myReview.rating ?? 0) ? "#FF6720" : colors.border}
                            fill={v <= (myReview.rating ?? 0) ? "#FF6720" : "transparent"}
                          />
                        ))}
                        <Text style={[styles.reviewBtnText, { color: colors.muted }]}>Edit review</Text>
                        <Pencil size={12} color={colors.muted} />
                      </>
                    ) : (
                      <>
                        <Star size={13} color="#FF6720" fill="#FF6720" />
                        <Text style={[styles.reviewBtnText, { color: colors.headline }]}>Rate this product</Text>
                      </>
                    )}
                  </Pressable>
                )}

                {idx < order.orderItems.length - 1 && (
                  <View style={[styles.divider, { backgroundColor: colors.border }]} />
                )}
              </View>
            );
          })}
        </View>

        {/* Totals */}
        <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
          {order.payment && (
            <>
              <View style={styles.totalRow}>
                <Text style={[styles.totalLabel, { color: colors.muted }]}>Payment</Text>
                <Text style={[styles.totalValue, { color: colors.headline }]}>
                  {PAYMENT_LABELS[order.payment.paymentMethod] ?? order.payment.paymentMethod}
                </Text>
              </View>
              <View style={styles.totalRow}>
                <Text style={[styles.totalLabel, { color: colors.muted }]}>Payment Status</Text>
                <Text
                  style={[
                    styles.totalValue,
                    { color: PAYMENT_STATUS_COLOR[order.payment.status] ?? colors.headline, fontWeight: "700" },
                  ]}
                >
                  {PAYMENT_STATUS_LABEL[order.payment.status] ?? order.payment.status}
                </Text>
              </View>
              <View style={[styles.divider, { backgroundColor: colors.border }]} />
            </>
          )}
          <View style={styles.totalRow}>
            <Text style={[styles.totalLabel, { color: colors.muted }]}>Subtotal</Text>
            <Text style={[styles.totalValue, { color: colors.headline }]}>₱{subtotal.toFixed(2)}</Text>
          </View>
          <View style={styles.totalRow}>
            <Text style={[styles.totalLabel, { color: colors.muted }]}>Delivery Fee</Text>
            <Text style={[styles.totalValue, { color: colors.headline }]}>
              ₱{(order.deliveryFee ?? 0).toFixed(2)}
            </Text>
          </View>
          {(order.promoDiscount ?? 0) > 0 && (
            <View style={styles.totalRow}>
              <Text style={[styles.totalLabel, { color: "#007A53" }]}>
                Promo{order.promoCode ? ` (${order.promoCode})` : " Discount"}
              </Text>
              <Text style={[styles.totalValue, { color: "#007A53" }]}>
                -₱{(order.promoDiscount ?? 0).toFixed(2)}
              </Text>
            </View>
          )}
          <View style={[styles.divider, { backgroundColor: colors.border }]} />
          <View style={styles.totalRow}>
            <Text style={[styles.grandLabel, { color: colors.headline }]}>Total</Text>
            <Text style={styles.grandValue}>₱{(order.totalAmount ?? 0).toFixed(2)}</Text>
          </View>
        </View>

        {/* Actions */}
        {canCancel && (
          <Pressable
            onPress={handleCancel}
            disabled={cancelling}
            style={[styles.cancelBtn, { opacity: cancelling ? 0.6 : 1 }]}
          >
            {cancelling ? (
              <ActivityIndicator size="small" color="#DA291C" />
            ) : (
              <Text style={styles.cancelText}>Cancel Order</Text>
            )}
          </Pressable>
        )}
        {/* Receipt actions — delivered orders only, hidden once terminal */}
        {isDelivered && (
          <View style={styles.receiptRow}>
            <Pressable
              onPress={handlePrintReceipt}
              disabled={receiptBusy !== null}
              style={[styles.receiptBtn, { borderColor: colors.border, opacity: receiptBusy ? 0.6 : 1 }]}
            >
              {receiptBusy === "print" ? (
                <ActivityIndicator size="small" color={colors.headline} />
              ) : (
                <>
                  <Printer size={16} color={colors.headline} />
                  <Text style={[styles.receiptText, { color: colors.headline }]}>Print</Text>
                </>
              )}
            </Pressable>

            <Pressable
              onPress={handleShareReceipt}
              disabled={receiptBusy !== null}
              style={[styles.receiptBtn, styles.receiptBtnPrimary, { opacity: receiptBusy ? 0.6 : 1 }]}
            >
              {receiptBusy === "share" ? (
                <ActivityIndicator size="small" color="#FFFFFF" />
              ) : (
                <>
                  <Share2 size={16} color="#FFFFFF" />
                  <Text style={[styles.receiptText, { color: "#FFFFFF" }]}>Save PDF / Share</Text>
                </>
              )}
            </Pressable>
          </View>
        )}

        {(order.status === "completed" || isTerminal) && order.orderItems.length > 0 && (
          <Pressable onPress={handleReorder} style={styles.reorderBtn}>
            <RotateCcw size={18} color="#fff" />
            <Text style={styles.reorderText}>Reorder</Text>
          </Pressable>
        )}
      </ScrollView>

      {/* Review modal */}
      <ReviewModal
        visible={reviewTarget !== null}
        productName={reviewTarget?.name ?? ""}
        initialRating={reviewTarget?.rating ?? 0}
        initialComment={reviewTarget?.comment ?? ""}
        onClose={() => setReviewTarget(null)}
        onSubmit={handleReviewSubmit}
      />
    </ThemedView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  centered: { flex: 1, alignItems: "center", justifyContent: "center", padding: 20 },
  loadingText: { marginTop: 12, fontSize: 14 },
  errorText: { fontSize: 15, fontWeight: "600", marginBottom: 16 },
  retryButton: {
    height: 44,
    paddingHorizontal: 24,
    borderRadius: 12,
    backgroundColor: "#007A53",
    alignItems: "center",
    justifyContent: "center",
  },
  retryText: { color: "#fff", fontWeight: "700", fontSize: 14 },
  content: { padding: 20, paddingBottom: 40 },
  header: { flexDirection: "row", alignItems: "center", gap: 12 },
  backBtn: {
    width: 44,
    height: 44,
    borderRadius: 13,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  smallTitle: { fontSize: 13 },
  title: { fontSize: 24, fontWeight: "800" },
  statusBadge: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 20,
    gap: 6,
  },
  statusDot: { width: 6, height: 6, borderRadius: 3 },
  statusText: { fontSize: 11, fontWeight: "700" },
  dateText: { fontSize: 12, marginTop: 6, marginBottom: 16 },
  card: { borderRadius: 16, borderWidth: 1, padding: 14, marginBottom: 14 },
  stepRow: { flexDirection: "row", gap: 12 },
  stepLeft: { alignItems: "center" },
  stepDot: {
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  stepLine: { width: 2, flex: 1, minHeight: 22, marginVertical: 4 },
  stepTextWrap: { flex: 1, paddingBottom: 18 },
  stepTitle: { fontSize: 14, fontWeight: "700" },
  deliveryRow: { flexDirection: "row", alignItems: "center", gap: 5, marginTop: 5 },
  deliveryText: { fontSize: 12 },
  terminalText: { fontSize: 14, fontWeight: "700", textAlign: "center" },
  metaRow: { flexDirection: "row", gap: 10, alignItems: "flex-start" },
  metaTitle: { fontSize: 13, fontWeight: "700" },
  metaSub: { fontSize: 12, marginTop: 3, lineHeight: 17 },
  divider: { height: 1, marginVertical: 12 },
  sectionTitle: { fontSize: 17, fontWeight: "800", marginBottom: 10 },
  riderRow: { flexDirection: "row", gap: 12, alignItems: "center" },
  riderAvatar: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: "#E8F5EF",
    alignItems: "center",
    justifyContent: "center",
  },
  riderName: { fontSize: 15, fontWeight: "800" },
  riderSubRow: { flexDirection: "row", alignItems: "center", gap: 6, marginTop: 4 },
  riderSub: { fontSize: 12 },
  chatRiderBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    height: 46,
    borderRadius: 13,
    backgroundColor: "#007A53",
    marginTop: 12,
  },
  chatRiderText: { color: "#FFFFFF", fontSize: 14, fontWeight: "700" },
  itemRow: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 8 },
  thumb: { width: 46, height: 46, borderRadius: 12, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  thumbImg: { width: "100%", height: "100%" },
  itemName: { fontSize: 13, fontWeight: "700" },
  itemQty: { fontSize: 11, marginTop: 3 },
  itemPrice: { fontSize: 14, fontWeight: "800", color: "#007A53" },
  totalRow: { flexDirection: "row", justifyContent: "space-between", marginBottom: 8 },
  totalLabel: { fontSize: 13 },
  totalValue: { fontSize: 13, fontWeight: "600" },
  grandLabel: { fontSize: 16, fontWeight: "800" },
  grandValue: { fontSize: 20, fontWeight: "900", color: "#007A53" },
  cancelBtn: {
    height: 52,
    borderRadius: 15,
    borderWidth: 1,
    borderColor: "#DA291C",
    alignItems: "center",
    justifyContent: "center",
    marginTop: 6,
  },
  cancelText: { color: "#DA291C", fontSize: 14, fontWeight: "700" },
  reorderBtn: {
    height: 56,
    borderRadius: 16,
    backgroundColor: "#007A53",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    marginTop: 10,
  },
  reorderText: { color: "#fff", fontSize: 16, fontWeight: "700" },
  receiptRow: {
    flexDirection: "row",
    gap: 10,
    marginTop: 10,
  },
  receiptBtn: {
    flex: 1,
    height: 50,
    borderRadius: 14,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  receiptBtnPrimary: {
    backgroundColor: "#007A53",
    borderWidth: 0,
  },
  receiptText: { fontSize: 13, fontWeight: "700" },
  reviewBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 10,
    paddingVertical: 6,
    paddingHorizontal: 10,
    alignSelf: "flex-start",
    marginTop: 2,
  },
  reviewBtnText: { fontSize: 11, fontWeight: "700", marginLeft: 3 },
  mutedText: { fontSize: 12, textAlign: "center", marginTop: 8 },
  qrContainer: {
    alignItems: "center",
    padding: 20,
    backgroundColor: "#FFFFFF",
    borderRadius: 16,
    marginTop: 12,
  },
  qrLabel: { fontSize: 12, color: "#777", marginTop: 12, textAlign: "center" },
  sectionSubtitle: { fontSize: 12, marginTop: 4, marginBottom: 12 },
  proofImage: {
    width: "100%",
    height: 200,
    borderRadius: 12,
    marginTop: 12,
  },  proofDate: { fontSize: 12, textAlign: "center", marginTop: 8 },

  // Live rider map
  sectionHeader: { flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 12 },
  livePulse: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: "#007A53",
    marginLeft: "auto",
  },
  liveMapFrame: {
    height: 180,
    borderRadius: 12,
    overflow: "hidden",
  },
  liveMap: { width: "100%", height: "100%" },
  riderPin: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: "#007A53",
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 2,
    borderColor: "#fff",
  },
  liveMapHint: { fontSize: 11, marginTop: 8, textAlign: "center" },
});
