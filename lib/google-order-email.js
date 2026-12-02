
import { createHmac } from "node:crypto";

export async function sendGoogleOrderEmail(record) {
  const url = process.env.GOOGLE_ORDER_WEBHOOK_URL;
  const secret = process.env.ORDER_WEBHOOK_SECRET;

  if (!url || !secret) {
    throw new Error("Google email is not configured");
  }

  if (
    record.payment_status !== "paid" ||
    !record.paypal_capture_id
  ) {
    throw new Error("Payment not confirmed");
  }

  const address = record.delivery_address || {};

  const order = {
    orderNumber: record.order_number,
    paymentStatus: "paid",
    captureId: record.paypal_capture_id,
    customerName: record.customer_name,
    customerEmail: record.customer_email,
    customerPhone: record.customer_phone,
    product: record.title,
    quantity: record.quantity,
    details: record.description,
    shippingAddress: [
      address.street,
      address.apartment,
      address.city,
      address.state,
      address.zip
    ].filter(Boolean).join(", "),
    subtotal: Number(record.subtotal),
    shipping: Number(record.shipping_amount),
    tax: Number(record.tax_amount),
    total: Number(record.amount),
    timestamp: Date.now()
  };

  const payload = JSON.stringify(order);

  const signature = createHmac("sha256", secret)
    .update(payload, "utf8")
    .digest("hex");

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      payload,
      signature
    }),
    redirect: "follow",
    signal: AbortSignal.timeout(25000)
  });

  if (!response.ok) {
    throw new Error("Google notification request failed");
  }

  const result = await response.json();

  if (!result.ok || !(result.sent || result.duplicate)) {
    throw new Error("Google notification rejected");
  }

  return result;
}
