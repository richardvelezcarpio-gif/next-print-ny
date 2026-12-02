import { calculateTaxQuote } from "../lib/tax-engine.js";
import { resolvePackaging, estimateExistingRate } from "../lib/shipping-engine.js";
import zipStates from "../lib/us-zip-states.js";
import { catalogPriceFor, memberCatalogPriceFor } from "../lib/printing-prices.js";
import { randomUUID, createHash } from "node:crypto";
import { normalizeSupabaseSecret, normalizeSupabaseUrl } from "../lib/supabase-url.js";

const TO_EMAIL = "nextprintny@gmail.com";
const DEFAULT_FROM_EMAIL = "Next Print NY <onboarding@resend.dev>";
const MAX_FILE_SIZE_BASE64 = 17 * 1024 * 1024;

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const order = sanitizeOrder(req.body || {});
  const attemptId = String(req.body?.checkoutAttemptId || "");
  if (attemptId && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(attemptId)) return res.status(400).json({ error: "Invalid checkout attempt." });
  const catalogPrice = catalogPriceFor(order.product, order.quantity, order.details);
  const memberCatalogPrice = memberCatalogPriceFor(order.product, order.quantity, order.details);

  const isQuote = new URL(req.url, "http://localhost").searchParams.get("action") === "quote";
  if (isQuote) {
    if (!order.product || !catalogPrice) return res.status(400).json({ error: "Invalid catalog product or quantity" });
    const pricing = await calculateServerTotal(order, catalogPrice);
    if (!pricing.available) return res.status(400).json({ error: pricing.error });
    return res.status(200).json({ ok: true, ...pricing, estimated: pricing.estimated });
  }

  if (!order.name || !order.phone || !order.service || !order.details) {
    res.status(400).json({ error: "Missing required fields" });
    return;
  }

  if (order.product && !catalogPrice && !memberCatalogPrice) {
    res.status(400).json({ error: "Invalid catalog product or quantity" });
    return;
  }

  const pricing = await calculateServerTotal(order, catalogPrice);
  if (!pricing.available) return res.status(400).json({ error: pricing.error });
  order.budget = `$${pricing.total.toFixed(2)}`;
  order.shipping = pricing;

  const totalFileSize = order.files.reduce((total, file) => total + String(file.content || "").length, 0);
  if (totalFileSize > MAX_FILE_SIZE_BASE64) {
    res.status(413).json({ error: "File too large" });
    return;
  }

  const orderNumber = buildOrderNumber();
  const internalOrderId = randomUUID();

  try {
    const saveResult = await saveOrderRecord(order, orderNumber, internalOrderId, attemptId);
    if (!saveResult.saved) throw new Error(saveResult.warning || "Could not persist order before payment.");

    res.status(200).json({
      ok: true,
      orderNumber: saveResult.orderNumber || orderNumber,
      internalOrderId: saveResult.internalOrderId,
      amount: pricing.total,
      subtotal: pricing.subtotal,
      shipping: pricing.shipping,
      tax: pricing.tax,
      whatsappUrl: buildWhatsappUrl(order, orderNumber),
      saved: true,
      warning: saveResult.warning || "",
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
}

async function sendOrderEmails(order, orderNumber, req) {
  const apiKey = process.env.RESEND_API_KEY;

  if (!apiKey) {
    throw new Error("RESEND_API_KEY missing");
  }

  const adminResult = await sendAdminOrderEmail(order, orderNumber, apiKey);
  const customerResult = order.email
    ? await sendCustomerOrderEmail(order, orderNumber, apiKey, publicBaseUrl(req))
    : { ok: false, warning: "Customer email not included" };

  return {
    ok: adminResult.ok,
    warning: customerResult.warning || "",
  };
}

async function sendAdminOrderEmail(order, orderNumber, apiKey) {
  const selectedLanguage = order.language === "en" ? "English" : "Español";
  const html = `
    <h2>Nueva orden web - ${escapeHtml(orderNumber)}</h2>
    <p><strong>Servicio:</strong> ${escapeHtml(order.service)}</p>
    ${order.product ? `<p><strong>Producto:</strong> ${escapeHtml(order.product)}</p>` : ""}
    ${order.quantity ? `<p><strong>Cantidad:</strong> ${escapeHtml(order.quantity)}</p>` : ""}
    <p><strong>Cliente:</strong> ${escapeHtml(order.name)}</p>
    <p><strong>Teléfono:</strong> ${escapeHtml(order.phone)}</p>
    <p><strong>Email:</strong> ${escapeHtml(order.email || "No incluido")}</p>
    <p><strong>Entrega:</strong> ${escapeHtml(fulfillmentLabel(order, false))}</p>
    ${requiresShippingAddress(order.fulfillment) ? `<p><strong>Dirección:</strong> ${escapeHtml(formatAddress(order.address))}</p>` : ""}
    <p><strong>Idioma:</strong> ${selectedLanguage}</p>
    <p><strong>Fecha del pedido:</strong> ${escapeHtml(order.orderDate || "No incluida")}</p>
    <p><strong>Fecha de entrega:</strong> ${escapeHtml(order.dueDate || "No incluida")}</p>
    <p><strong>Precio:</strong> ${escapeHtml(order.budget || "No incluido")}</p>
    <p><strong>Número de orden:</strong> ${escapeHtml(orderNumber)}</p>
    <p><strong>Detalles:</strong></p>
    <p>${escapeHtml(order.details).replace(/\n/g, "<br>")}</p>
  `;

  const attachments = order.files.map((file) => ({
    filename: file.name,
    content: file.content,
  }));

  await sendResendEmail(apiKey, {
    to: TO_EMAIL,
    replyTo: order.email,
    subject: `Nueva orden web ${orderNumber} - ${order.service}`,
    html,
    attachments,
  });

  return { ok: true, warning: "" };
}

async function sendCustomerOrderEmail(order, orderNumber, apiKey, baseUrl) {
  const isEnglish = order.language === "en";
  const trackUrl = `${baseUrl}/tracking.html?order=${encodeURIComponent(orderNumber)}`;
  const invoiceUrl = `${baseUrl}/invoice.html?order=${encodeURIComponent(orderNumber)}`;
  const subject = isEnglish
    ? `Next Print NY received your order ${orderNumber}`
    : `Next Print NY recibió tu orden ${orderNumber}`;
  const greeting = isEnglish ? `Hi ${escapeHtml(order.name)},` : `Hola ${escapeHtml(order.name)},`;
  const intro = isEnglish
    ? "We received your request. Keep this order number for tracking and payment reference."
    : "Recibimos tu solicitud. Guarda este número para rastrear tu orden y usarlo como referencia de pago.";
  const nextStep = isEnglish
    ? "We will review your request and contact you with the next step."
    : "Vamos a revisar tu solicitud y te contactaremos con el próximo paso.";
  const html = `
    <div style="font-family:Arial,Helvetica,sans-serif;color:#07142f;line-height:1.55">
      <h2 style="color:#05275c;margin-bottom:8px">${subject}</h2>
      <p>${greeting}</p>
      <p>${intro}</p>
      <p><strong>Order number:</strong> ${escapeHtml(orderNumber)}</p>
      <p><strong>Service:</strong> ${escapeHtml(order.service)}</p>
      <p><strong>Customer:</strong> ${escapeHtml(order.name)}</p>
      <p><strong>Phone:</strong> ${escapeHtml(order.phone)}</p>
      <p><strong>${isEnglish ? "Delivery option" : "Opción de entrega"}:</strong> ${escapeHtml(fulfillmentLabel(order, isEnglish))}</p>
      ${requiresShippingAddress(order.fulfillment) ? `<p><strong>${isEnglish ? "Shipping address" : "Dirección de envío"}:</strong> ${escapeHtml(formatAddress(order.address))}</p>` : ""}
      <p><strong>${isEnglish ? "Order date" : "Fecha del pedido"}:</strong> ${escapeHtml(order.orderDate || (isEnglish ? "Not included" : "No incluida"))}</p>
      <p><strong>${isEnglish ? "Delivery date" : "Fecha de entrega"}:</strong> ${escapeHtml(order.dueDate || (isEnglish ? "Not included" : "No incluida"))}</p>
      <p><a href="${escapeHtml(invoiceUrl)}" style="color:#05275c;font-weight:bold">${isEnglish ? "Open invoice / receipt" : "Abrir invoice / recibo"}</a></p>
      <p><a href="${escapeHtml(trackUrl)}" style="color:#05275c;font-weight:bold">${isEnglish ? "Track your order" : "Rastrear tu orden"}</a></p>
      <p>${nextStep}</p>
      <p style="color:#66708a">Next Print NY<br />239 333 7935</p>
    </div>
  `;

  try {
    await sendResendEmail(apiKey, {
      to: order.email,
      replyTo: TO_EMAIL,
      subject,
      html,
    });
    return { ok: true, warning: "" };
  } catch (error) {
    return { ok: false, warning: `Customer email failed: ${error.message}` };
  }
}

async function sendResendEmail(apiKey, message) {
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: process.env.RESEND_FROM_EMAIL || DEFAULT_FROM_EMAIL,
      to: message.to,
      ...(message.replyTo ? { reply_to: message.replyTo } : {}),
      subject: message.subject,
      html: message.html,
      ...(message.attachments?.length ? { attachments: message.attachments } : {}),
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(errorText || "Could not send order email");
  }

  return response.json();
}

async function saveOrderRecord(order, orderNumber, internalOrderId, attemptId) {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return { saved: false, warning: "Supabase not configured" };
  }

  const description = [
    `Order: ${orderNumber}`,
    `Service: ${order.service}`,
    order.product ? `Product: ${order.product}` : "",
    order.quantity ? `Quantity: ${order.quantity}` : "",
    `Details: ${order.details}`,
    order.fulfillment ? `Fulfillment: ${fulfillmentLabel(order)}` : "",
    requiresShippingAddress(order.fulfillment) ? `Shipping address: ${formatAddress(order.address)}` : "",
    order.orderDate ? `Order date: ${order.orderDate}` : "",
    order.dueDate ? `Delivery date: ${order.dueDate}` : "",
    order.budget ? `Price: ${order.budget}` : "",
    order.shipping ? `Server subtotal: $${order.shipping.subtotal.toFixed(2)}` : "",
    order.shipping ? `Shipping (${order.shipping.weight} lb): $${order.shipping.shipping.toFixed(2)}` : "",
    order.shipping ? `Tax: $${order.shipping.tax.toFixed(2)}` : "",
    order.files.length ? `Files: ${order.files.map((file) => file.name).join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const record = {
    type: "order",
    // `status` is a legacy business_records field whose existing database check accepts
    // `new`; payment_status is the dedicated payment state introduced by the migration.
    status: "new",
    payment_status: "pending_payment",
    payment_provider: "paypal",
    internal_order_id: internalOrderId,
    order_number: orderNumber,
    currency: "USD",
    title: `${orderNumber} - ${order.service}`,
    customer_name: order.name,
    customer_phone: order.phone,
    customer_email: order.email,
    description,
    subtotal: order.shipping.subtotal,
    shipping_amount: order.shipping.shipping,
    shipping_quote: order.shipping.quote || null,
    tax_quote: order.shipping.taxQuote,
    tax_amount: order.shipping.tax,
    amount: order.shipping.total,
    delivery_address: {
      street: order.address.street,
      apartment: order.address.apartment,
      city: order.address.city,
      state: order.address.state,
      zip: order.address.zip,
      normalized_zip: order.shipping.zip,
      country: "US",
    },
    quantity: order.quantity,
    due_date: order.dueDate || null,
    file_url: "",
    created_by: "website-order",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  const baseUrl = normalizeSupabaseUrl(process.env.SUPABASE_URL);
  const key = normalizeSupabaseSecret(process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (attemptId) {
    record.checkout_attempt_id = attemptId;
    record.checkout_attempt_hash = createHash("sha256").update(JSON.stringify({
      name: order.name, phone: order.phone, email: order.email.toLowerCase(), service: order.service,
      product: order.product, quantity: order.quantity, details: order.details, fulfillment: order.fulfillment,
      address: order.address, files: order.files, subtotal: order.shipping.subtotal,
      shipping: order.shipping.shipping, tax: order.shipping.tax, total: order.shipping.total
    })).digest("hex");
  }
  const response = await fetch(`${baseUrl}/rest/v1/business_records`, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    },
    body: JSON.stringify(record),
  });

  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    if (attemptId && data.code === "23505") {
      const query = new URLSearchParams({ checkout_attempt_id: `eq.${attemptId}`, select: "internal_order_id,order_number,payment_status,checkout_attempt_hash", limit: "1" });
      const existingResponse = await fetch(`${baseUrl}/rest/v1/business_records?${query}`, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
      const rows = await existingResponse.json().catch(() => []);
      const existing = Array.isArray(rows) ? rows[0] : null;
      if (!existingResponse.ok || !existing || existing.checkout_attempt_hash !== record.checkout_attempt_hash || !["pending_payment", "payment_failed"].includes(existing.payment_status)) {
        return { saved: false, warning: "Checkout attempt cannot be reused. Review the existing order." };
      }
      return { saved: true, warning: "", internalOrderId: existing.internal_order_id, orderNumber: existing.order_number };
    }
    return { saved: false, warning: "Could not save order." };
  }

  // The server generated this UUID and submitted it in the insert, so a minimal response
  // avoids a large PostgREST representation while preserving the exact payment reference.
  return { saved: true, warning: "", internalOrderId };
}

function sanitizeOrder(input) {
  const filesInput = Array.isArray(input.files) ? input.files : input.file ? [input.file] : [];
  const files = filesInput
    .filter((file) => file?.name && file?.content)
    .slice(0, 8)
    .map((file) => ({
      name: clean(file.name, 180),
      content: String(file.content || ""),
    }));

  return {
    language: input.language === "en" ? "en" : "es",
    service: clean(input.service, 80),
    product: clean(input.product, 120),
    details: clean(input.details, 1500),
    orderDate: clean(input.orderDate, 20),
    dueDate: clean(input.dueDate, 20),
    budget: clean(input.budget, 80),
    quantity: parseQuantity(input.quantity),
    name: clean(input.name, 120),
    phone: clean(input.phone, 80),
    email: clean(input.email, 120),
    fulfillment: normalizeFulfillment(input.fulfillment),
    address: sanitizeAddress(input.address || {}),
    files,
  };
}

function sanitizeAddress(input) {
  return {
    street: clean(input.street, 180),
    apartment: clean(input.apartment, 80),
    city: clean(input.city, 100),
    state: clean(input.state, 30),
    zip: clean(input.zip, 30),
    country: clean(input.country || "US", 30),
  };
}

function fulfillmentLabel(order, isEnglish = true) {
  if (order.fulfillment === "standard") return isEnglish ? "Standard Shipping" : "Envío estándar";
  if (order.fulfillment === "express") return isEnglish ? "Express Shipping" : "Envío express";
  if (order.fulfillment === "shipping") return isEnglish ? "Shipping" : "Envío";
  return isEnglish ? "Not selected" : "No seleccionado";
}

function normalizeFulfillment(value) {
  const fulfillment = String(value || "").toLowerCase();
  if (fulfillment === "standard" || fulfillment === "express" || fulfillment === "shipping") {
    return fulfillment;
  }
  return "";
}

async function calculateServerTotal(order, catalogPrice) {
  const street = order.address.street;
  const city = order.address.city;
  const state = String(order.address.state || "").trim().toUpperCase();
  const zipMatch = String(order.address.zip || "").trim().match(/^(\d{5})(?:-\d{4})?$/);
  const country = String(order.address.country || "US").trim().toUpperCase();
  const es = order.language === "es";
  const message = (en, spanish) => es ? spanish : en;
  const states = new Set("AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC".split(" "));
  if (!street || !city) return { available: false, error: message("Enter a street address and city.", "Ingresa la dirección y la ciudad.") };
  if (!states.has(state)) return { available: false, error: message("Enter a valid US state code.", "Ingresa un código válido de estado de EE. UU.") };
  if (!zipMatch) return { available: false, error: message("Enter a 5-digit ZIP code or ZIP+4.", "Ingresa un código ZIP de 5 dígitos o ZIP+4.") };
  const matchingStates = zipStates[zipMatch[1]];
  if (!matchingStates) return { available: false, error: message("This ZIP code could not be verified. Check the code or contact us.", "No se pudo verificar este código ZIP. Revísalo o contáctanos.") };
  if (!matchingStates.includes(state)) return { available: false, error: message("The ZIP code does not match the selected state.", "El código ZIP no corresponde al estado seleccionado.") };
  if (!["US", "USA", "UNITED STATES"].includes(country)) return { available: false, error: "Shipping is currently available only within the United States." };
  const subtotal = parseMoney(catalogPrice);
  if (!(subtotal > 0)) return { available: false, error: "This product or quantity does not have a valid server price." };
  const packaging = resolvePackaging({ product: order.product, quantity: order.quantity });
  if (!packaging) return { available: false, error: "This product does not have a valid shipping weight." };
  const method = order.fulfillment === "express" ? "express" : "standard";
  const live = process.env.PAYPAL_ENVIRONMENT === "live";
  const rate = estimateExistingRate(packaging, method, order.address);
  if (!rate) return { available: false, error: "This shipping method is unavailable." };
  const { weight, shipping } = rate;
  if (live && process.env.NEXTPRINT_OWN_SHIPPING_APPROVED !== "true") return { available: false, error: "Store shipping tariffs require merchant approval." };
  const quote = { provider: "Next Print NY", service: method, serviceToken: "own-tariff-v1", rateId: "own-tariff-v1", amount: shipping, currency: "USD", environment: live ? "live" : "sandbox", expiresAt: new Date(Date.now() + 86400000).toISOString(), verification: "merchant-tariff", packaging, method };
  const taxQuote = calculateTaxQuote({ subtotal, shipping, address: order.address, product: order.product, quantity: order.quantity, environment: process.env.PAYPAL_ENVIRONMENT });
  if (taxQuote.status !== (live ? "configured" : "estimated")) return { available: false, error: message("Verified tax determination is required.", "Se requiere una determinación fiscal verificada.") };
  const tax = taxQuote.taxCents / 100;
  return { available: true, zip: zipMatch[1], subtotal, weight, shipping, tax, total: taxQuote.totalCents / 100, method, estimated: !live, taxEstimated: !live, taxQuote, quote: quote && { provider: quote.provider, service: quote.service, serviceToken: quote.serviceToken, rateId: quote.rateId, amount: quote.amount, currency: quote.currency, environment: quote.environment, expiresAt: quote.expiresAt, verification: quote.verification, packaging: quote.packaging, method } };
}

function roundMoney(value) { return Math.round(Number(value) * 100) / 100; }

function requiresShippingAddress(fulfillment) {
  return fulfillment === "standard" || fulfillment === "express" || fulfillment === "shipping";
}

function formatAddress(address = {}) {
  return [
    address.street,
    address.apartment,
    [address.city, address.state, address.zip].filter(Boolean).join(" "),
  ]
    .filter(Boolean)
    .join(", ");
}

function buildOrderNumber() {
  const now = new Date();
  const date = now.toISOString().slice(2, 10).replace(/-/g, "");
  const time = now.toISOString().slice(11, 19).replace(/:/g, "");
  return `NP-${date}-${time}-${randomUUID().slice(0, 6).toUpperCase()}`;
}

function parseMoney(value) {
  const amount = Number(String(value || "").replace(/[^0-9.-]/g, ""));
  return Number.isFinite(amount) ? amount : 0;
}

function parseQuantity(value) {
  const quantity = Number.parseInt(String(value || "0"), 10);
  return Number.isFinite(quantity) && quantity > 0 ? quantity : 0;
}

function buildWhatsappUrl(order, orderNumber) {
  const message = [
    `Hello Next Print NY, I submitted order ${orderNumber}.`,
    `Service: ${order.service}`,
    `Name: ${order.name}`,
    `Phone: ${order.phone}`,
  ].join("\n");

  return `https://wa.me/12393337935?text=${encodeURIComponent(message)}`;
}

function publicBaseUrl(req) {
  const envUrl = process.env.NEXT_PUBLIC_SITE_URL || process.env.VERCEL_PROJECT_PRODUCTION_URL;
  if (envUrl) return String(envUrl).startsWith("http") ? String(envUrl).replace(/\/$/, "") : `https://${envUrl}`;

  const host = req.headers.host || "next-print-ny.vercel.app";
  const protocol = host.includes("localhost") || host.includes("127.0.0.1") ? "http" : "https";
  return `${protocol}://${host}`;
}

function clean(value, limit) {
  return String(value || "")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, limit);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}
