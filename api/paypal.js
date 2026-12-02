import { requireLiveTax } from "../lib/tax-engine.js";
import { estimateExistingRate } from "../lib/shipping-engine.js";
import { createHash } from "node:crypto";
import {
  buildReturnUrl,
  clean,
  hasPayPalConfig,
  paypalFetch,
  sanitizeCheckoutInput,
  verifyPayPalWebhook,
} from "../lib/paypal.js";
import {
  ensureUsdRequest,
  isCapturedOrder,
  moneyToPayPal,
  validatePayPalCapture,
  validatePayPalCreate,
} from "../lib/paypal-order-validation.js";
import { sendGoogleOrderEmail } from "../lib/google-order-email.js";
import { normalizeSupabaseSecret, normalizeSupabaseUrl } from "../lib/supabase-url.js";

const TABLE = "business_records";
const SUPPORT_EMAIL = "nextprintny@gmail.com";
const DEFAULT_FROM_EMAIL = "Next Print NY <onboarding@resend.dev>";

export default async function handler(req, res) {
  const action = paypalAction(req);
  if (action === "config") return handlePayPalConfig(req, res);
  if (action === "create") return createPayPalOrder(req, res);
  if (action === "create-card") return createPayPalOrder(req, res, true);
  if (action === "capture") return capturePayPalOrder(req, res);
  if (action === "webhook") return handlePayPalWebhook(req, res);
  return res.status(404).json({ error: "Unknown PayPal action." });
}

function handlePayPalConfig(req, res) {
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
  const clientId = clean(process.env.PAYPAL_CLIENT_ID, 260);
  return res.status(200).json({
    ok: true,
    enabled: Boolean(clientId),
    clientId,
    currency: "USD",
    environment: process.env.PAYPAL_ENVIRONMENT === "live" ? "live" : "sandbox",
  });
}

async function createPayPalOrder(req, res, card = false) {
  if (card && process.env.PAYPAL_ENVIRONMENT === "live" && process.env.NEXTPRINT_LIVE_CARD_APPROVED !== "true") return res.status(403).json({error:"Live card processing requires merchant approval"});
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!hasPayPalConfig() || !hasSupabaseConfig()) return res.status(500).json({ error: "PayPal or order storage is not configured." });

  const checkout = sanitizeCheckoutInput(req.body || {});
  if (!checkout.internalOrderId && !checkout.orderNumber) return res.status(400).json({ error: "An existing internal order is required." });

  try {
    ensureUsdRequest(checkout.currency);
    // Older invoice/payment links carry only orderNumber. They can only resolve a record
    // that already has a structured internal id; no client price or currency is accepted.
    const record = checkout.internalOrderId
      ? await findOrderByInternalId(checkout.internalOrderId)
      : await findOrderByNumber(checkout.orderNumber);
    const stored = validatePayPalCreate(record, record.internal_order_id);
    requireLiveTax(record);
    await validateLiveShipping(record);

    if (record.paypal_order_id) {
      const existing = await paypalFetch(`/v2/checkout/orders/${encodeURIComponent(record.paypal_order_id)}`);
      const approvalUrl = approvalLink(existing);
      if (!card && !approvalUrl) throw new Error("A PayPal order is already active for this checkout. Please resume or cancel it before retrying.");
      return res.status(200).json(paypalResponse(existing, record, stored.amount, approvalUrl, true));
    }

    // Establish the first request time atomically before calling PayPal. Never retry
    // an uncertain create after the conservative five-hour idempotency window.
    let started = record.paypal_create_started_at;
    if (!started) {
      const timestamp = new Date().toISOString();
      const claim = await supabaseFetch(`${TABLE}?id=eq.${encodeURIComponent(record.id)}&paypal_create_started_at=is.null&paypal_order_id=is.null`, {
        method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ paypal_create_started_at: timestamp })
      });
      if (!claim.ok) throw new Error("Could not secure the PayPal creation attempt.");
      const claimed = await claim.json();
      if (claimed.length) started = claimed[0].paypal_create_started_at;
      else {
        const latest = await findOrderByInternalId(record.internal_order_id);
        if (latest.paypal_order_id) {
          const existing = await paypalFetch(`/v2/checkout/orders/${encodeURIComponent(latest.paypal_order_id)}`);
          const url = approvalLink(existing);
          if (!card && !url) throw new Error("Existing PayPal order requires review.");
          return res.status(200).json(paypalResponse(existing, latest, stored.amount, url, true));
        }
        started = latest.paypal_create_started_at;
      }
    }
    const age = Date.now() - Date.parse(started);
    if (!Number.isFinite(age) || age < -60000 || age >= 5 * 60 * 60 * 1000) throw new Error("PayPal creation outcome is uncertain or expired. Manual review is required.");

    const returnUrl = buildReturnUrl(req, checkout.successPath, { checkout: "paypal-return", order: record.order_number, internal: record.internal_order_id });
    const cancelUrl = buildReturnUrl(req, checkout.cancelPath, { checkout: "cancelled", order: record.order_number, internal: record.internal_order_id });
    const paypalOrder = await paypalFetch("/v2/checkout/orders", {
      method: "POST",
      headers: { "PayPal-Request-Id": paypalRequestId("create", record.internal_order_id) },
      body: JSON.stringify({
        intent: "CAPTURE",
        purchase_units: [{
          custom_id: record.internal_order_id,
          invoice_id: record.order_number,
          description: `Next Print NY order ${record.order_number}`,
          amount: { currency_code: "USD", value: stored.amount },
        }],
        ...(!card ? { payment_source: {
          paypal: {
            experience_context: {
              brand_name: "Next Print NY",
              user_action: "PAY_NOW",
              shipping_preference: "NO_SHIPPING",
              return_url: returnUrl,
              cancel_url: cancelUrl,
            },
          },
        } } : {}),
      }),
    });
    const approvalUrl = approvalLink(paypalOrder);
    if (!paypalOrder.id || (!card && !approvalUrl)) throw new Error("PayPal did not return an approval URL.");

    const persisted = await persistPayPalOrderId(record, paypalOrder.id);
    if (!persisted.ok) throw new Error(persisted.error);
    const activeOrder = persisted.record;
    if (activeOrder.paypal_order_id !== paypalOrder.id) {
      const existing = await paypalFetch(`/v2/checkout/orders/${encodeURIComponent(activeOrder.paypal_order_id)}`);
      const existingApproval = approvalLink(existing);
      if (!card && !existingApproval) throw new Error("A concurrent payment request created an active PayPal order. Please retry.");
      return res.status(200).json(paypalResponse(existing, activeOrder, stored.amount, existingApproval, true));
    }
    return res.status(200).json(paypalResponse(paypalOrder, activeOrder, stored.amount, approvalUrl, false));
  } catch (error) {
    return res.status(400).json({ error: publicError(error, "Could not create PayPal checkout.") });
  }
}

async function capturePayPalOrder(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!hasPayPalConfig() || !hasSupabaseConfig()) return res.status(500).json({ error: "PayPal or order storage is not configured." });

  const internalOrderId = clean(req.body?.internalOrderId, 80);
  const paypalOrderId = clean(req.body?.paypalOrderId || req.body?.token, 120);
  if (!internalOrderId || !paypalOrderId) return res.status(400).json({ error: "Internal order id and PayPal order id are required." });

  try {
    let record = await findOrderByInternalId(internalOrderId);
    if (isCapturedOrder(record, paypalOrderId)) return res.status(200).json(idempotentCaptureResponse(record));
    if (record?.paypal_capture_id) throw new Error("This order already has a captured payment and requires review.");

    const paypalOrder = await paypalFetch(`/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}`);
    validatePayPalCapture({ record, internalOrderId, paypalOrderId, paypalOrder });
    if (paypalOrder.status !== "COMPLETED") {
      requireLiveTax(record);
      await validateLiveShipping(record);
    }
    const capture = paypalOrder.status === "COMPLETED" ? paypalOrder : await paypalFetch(`/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}/capture`, { method: "POST", headers: { "PayPal-Request-Id": paypalRequestId("capture", record.internal_order_id) }, body: "{}" });
    if (clean(capture.status, 40) !== "COMPLETED") throw new Error(`PayPal payment is ${clean(capture.status, 40) || "not complete"}.`);

    const payment = capture.purchase_units?.[0]?.payments?.captures?.[0] || {};
    if (!payment.id || payment.status !== "COMPLETED" || payment.amount?.currency_code !== "USD" || payment.amount?.value !== moneyToPayPal(record.amount)) {
      throw new Error("PayPal capture does not match the persisted USD order total.");
    }

    const saved = await persistPaidCapture(record, payment.id);
    if (!saved.ok) throw new Error(saved.error);
    record = saved.record;
    const email = await sendPaidNotificationsOnce(record, req);
    return res.status(200).json({
      ok: true,
      captured: true,
      saved: true,
      idempotent: saved.idempotent,
      emailSent: email.sent,
      emailWarning: email.warning,
      status: "COMPLETED",
      orderNumber: record.order_number,
      internalOrderId: record.internal_order_id,
      paypalOrderId: record.paypal_order_id,
      captureId: record.paypal_capture_id,
      amount: moneyToPayPal(record.amount),
      currency: "USD",
    });
  } catch (error) {
    return res.status(400).json({ error: publicError(error, "Could not confirm PayPal payment.") });
  }
}

async function handlePayPalWebhook(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  try {
    const event = req.body || {};
    const verification = await verifyPayPalWebhook(req, event);
    if (!verification.ok) return res.status(200).json({ received: true, ignored: true });
    if (String(event.event_type || "").startsWith("BILLING.SUBSCRIPTION.")) {
      return res.status(200).json({ received: true, membership: true, ...(await updateMemberSubscription(event)) });
    }
    // Checkout capture is confirmed by the authenticated server-side capture route. A verified
    // PayPal webhook is acknowledged but never allowed to mark an order paid on its own.
    return res.status(200).json({ received: true, ignored: true, reason: "Checkout capture is confirmed server-side." });
  } catch (error) {
    return res.status(500).json({ error: publicError(error, "Could not process PayPal webhook.") });
  }
}

async function findOrderByInternalId(internalOrderId) {
  const query = new URLSearchParams({
    select: "id,internal_order_id,order_number,title,quantity,payment_status,status,payment_provider,currency,subtotal,shipping_amount,tax_amount,amount,delivery_address,customer_name,customer_email,customer_phone,description,paypal_order_id,paypal_capture_id,paid_at,created_at,updated_at,paypal_create_started_at,shipping_quote,tax_quote",
    internal_order_id: `eq.${internalOrderId}`,
    type: "eq.order",
    limit: "1",
  });
  const response = await supabaseFetch(`${TABLE}?${query.toString()}`);
  const data = await response.json().catch(() => []);
  if (!response.ok) throw new Error(data?.message || data?.error || "Could not look up the stored order.");
  const record = Array.isArray(data) ? data[0] : null;
  if (!record?.id) throw new Error("Stored internal order was not found.");
  return record;
}

async function findOrderByNumber(orderNumber) {
  const query = new URLSearchParams({
    select: "id,internal_order_id,order_number,title,quantity,payment_status,status,payment_provider,currency,subtotal,shipping_amount,tax_amount,amount,delivery_address,customer_name,customer_email,customer_phone,description,paypal_order_id,paypal_capture_id,paid_at,created_at,updated_at,paypal_create_started_at,shipping_quote,tax_quote",
    order_number: `eq.${clean(orderNumber, 80)}`,
    type: "eq.order",
    limit: "1",
  });
  const response = await supabaseFetch(`${TABLE}?${query.toString()}`);
  const data = await response.json().catch(() => []);
  if (!response.ok) throw new Error(data?.message || data?.error || "Could not look up the stored order.");
  const record = Array.isArray(data) ? data[0] : null;
  if (!record?.id || !record.internal_order_id) throw new Error("Stored internal order was not found.");
  return record;
}

async function persistPayPalOrderId(record, paypalOrderId) {
  const now = new Date().toISOString();
  const response = await supabaseFetch(`${TABLE}?id=eq.${encodeURIComponent(record.id)}&paypal_order_id=is.null&payment_status=in.(pending_payment,payment_failed)`, {
    method: "PATCH",
    headers: { Prefer: "return=minimal,count=exact" },
    body: JSON.stringify({ paypal_order_id: paypalOrderId, payment_provider: "paypal", updated_at: now }),
  });
  if (response.ok && rowsWereUpdated(response)) return { ok: true, record: { ...record, paypal_order_id: paypalOrderId, payment_provider: "paypal", updated_at: now } };
  const current = await findOrderByInternalId(record.internal_order_id);
  if (current.paypal_order_id) return { ok: true, record: current };
  return { ok: false, error: "Could not persist the PayPal order id." };
}

async function persistPaidCapture(record, captureId) {
  const paidAt = new Date().toISOString();
  const response = await supabaseFetch(`${TABLE}?id=eq.${encodeURIComponent(record.id)}&paypal_order_id=eq.${encodeURIComponent(record.paypal_order_id)}&payment_status=in.(pending_payment,payment_failed)`, {
    method: "PATCH",
    headers: { Prefer: "return=minimal,count=exact" },
    body: JSON.stringify({
      status: "paid",
      payment_status: "paid",
      payment_provider: "paypal",
      paypal_capture_id: captureId,
      paid_at: paidAt,
      updated_at: paidAt,
    }),
  });
  if (response.ok && rowsWereUpdated(response)) {
    return {
      ok: true,
      record: { ...record, status: "paid", payment_status: "paid", payment_provider: "paypal", paypal_capture_id: captureId, paid_at: paidAt, updated_at: paidAt },
      idempotent: false,
    };
  }
  const current = await findOrderByInternalId(record.internal_order_id);
  if (isCapturedOrder(current, record.paypal_order_id) && current.paypal_capture_id === captureId) {
    return { ok: true, record: current, idempotent: true };
  }
  return { ok: false, error: "Could not persist the verified PayPal capture." };
}

async function sendPaidNotificationsOnce(record) {
  try {
    const sandbox = process.env.PAYPAL_ENVIRONMENT !== "live";

    const notification = {
      ...record,
      title: sandbox
        ? "[SANDBOX - PRUEBA] " + record.title
        : record.title
    };

    await sendGoogleOrderEmail(notification);
    return { sent: true, warning: "" };
  } catch (error) {
    console.error("Google paid-order notification failed");
    return {
      sent: false,
      warning: "Payment is paid; email notification failed."
    };
  }
}

async function updateMemberSubscription(event) {
  if (!hasSupabaseConfig()) return { saved: false, warning: "Supabase is not configured." };
  const resource = event.resource || {};
  const record = { status: String(resource.status || "APPROVAL_PENDING").toLowerCase(), paypal_subscription_id: clean(resource.id, 160), paypal_plan_id: clean(resource.plan_id, 160), current_period_start: resource.start_time || null, current_period_end: resource.billing_info?.next_billing_time || null, updated_at: new Date().toISOString() };
  const userId = clean(resource.custom_id, 80);
  const filter = userId ? `user_id=eq.${encodeURIComponent(userId)}` : `paypal_subscription_id=eq.${encodeURIComponent(record.paypal_subscription_id)}`;
  const response = await supabaseFetch(`member_memberships?${filter}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(record) });
  return { saved: response.ok };
}

function approvalLink(order) { return (order.links || []).find((link) => link.rel === "payer-action" || link.rel === "approve")?.href || ""; }
function rowsWereUpdated(response) { return /\/(?:[1-9]\d*)$/.test(String(response.headers.get("content-range") || "")); }
function paypalResponse(order, record, amount, approvalUrl, idempotent) { return { ok: true, provider: "paypal", id: order.id, url: approvalUrl, approvalUrl, amount: Number(amount), currency: "USD", orderNumber: record.order_number, internalOrderId: record.internal_order_id, idempotent }; }
function idempotentCaptureResponse(record) { return { ok: true, captured: true, saved: true, idempotent: true, status: "COMPLETED", orderNumber: record.order_number, internalOrderId: record.internal_order_id, paypalOrderId: record.paypal_order_id, captureId: record.paypal_capture_id, amount: moneyToPayPal(record.amount), currency: "USD" }; }
function paypalAction(req) { const url = new URL(req.url, `https://${req.headers.host || "localhost"}`); return clean(url.searchParams.get("action") || req.body?.action || (req.headers["paypal-transmission-id"] ? "webhook" : ""), 40) || "create"; }
function hasSupabaseConfig() { return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY); }
function formatDeliveryAddress(address = {}) { return [address.street, address.apartment, [address.city, address.state, address.zip].filter(Boolean).join(" ")].filter(Boolean).join(", "); }
function publicBaseUrl(req) { const envUrl = process.env.NEXT_PUBLIC_SITE_URL || process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL; if (envUrl) return String(envUrl).startsWith("http") ? String(envUrl).replace(/\/$/, "") : `https://${envUrl}`; const host = req.headers.host || "next-print-ny.vercel.app"; return `${host.includes("localhost") || host.includes("127.0.0.1") ? "http" : "https"}://${host}`; }
function escapeHtml(value) { return String(value || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;"); }
function publicError(error, fallback) { const message = String(error?.message || fallback); return message.includes("SUPABASE") || message.includes("Bearer") ? fallback : message; }

async function supabaseFetch(path, options = {}) {
  const baseUrl = normalizeSupabaseUrl(process.env.SUPABASE_URL);
  const key = normalizeSupabaseSecret(process.env.SUPABASE_SERVICE_ROLE_KEY);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    return await fetch(`${baseUrl}/rest/v1/${path}`, { ...options, signal: controller.signal, headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...(options.headers || {}) } });
  } finally { clearTimeout(timeout); }
}

function paypalRequestId(operation, id) { return createHash("sha256").update(`${operation}:${process.env.PAYPAL_ENVIRONMENT || "sandbox"}:${id}`).digest("hex").slice(0, 36); }

async function validateLiveShipping(record) {
  if (process.env.PAYPAL_ENVIRONMENT !== "live") return;
  const q = record.shipping_quote;
  const rate = q && estimateExistingRate(q.packaging, q.method, record.delivery_address);
  if (process.env.NEXTPRINT_OWN_SHIPPING_APPROVED !== "true" || !q || q.environment !== "live" || q.verification !== "merchant-tariff" || q.serviceToken !== "own-tariff-v1" || q.currency !== "USD" || !rate || Math.round(rate.shipping * 100) !== Math.round(Number(record.shipping_amount) * 100) || Math.round(Number(q.amount) * 100) !== Math.round(Number(record.shipping_amount) * 100)) throw new Error("A valid store shipping tariff is required.");
}
