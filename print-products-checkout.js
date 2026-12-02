const printSelectionKey = "nextPrintProductSelection";
const printFilesKey = "nextPrintProductFiles";
const printDetailsKey = "nextPrintProductDetails";

const checkoutParams = new URLSearchParams(window.location.search);
const checkoutStatus = checkoutParams.get("checkout");
const returnedOrder = normalizeOrderNumber(checkoutParams.get("order"));
const returnedInternalOrderId = checkoutParams.get("internal") || "";
const paypalToken = window.NextPrintPayPal?.paypalTokenFromParams(checkoutParams);
const stripeSessionId = checkoutParams.get("session_id");

const workspace = document.querySelector("#printCheckoutWorkspace");
const missingPanel = document.querySelector("#printCheckoutMissing");
const successPanel = document.querySelector("#printCheckoutSuccess");
const paidOrderNumber = document.querySelector("#printPaidOrderNumber");
const paidTrackLink = document.querySelector("#printPaidTrackLink");
const checkoutForm = document.querySelector("#printCheckoutForm");
const statusNode = document.querySelector("#printCheckoutStatus");
const addressFields = document.querySelector("#printAddressFields");
const previewImage = document.querySelector("#printCheckoutPreview");
const nameCard = document.querySelector("#printCheckoutNameCard");
const nameCardTitle = document.querySelector("#printCheckoutNameTitle");
const nameCardMeta = document.querySelector("#printCheckoutNameMeta");
const totalNode = document.querySelector("#printCheckoutTotal");
const subtotalNode = document.querySelector("#printCheckoutSubtotal");
const taxNode = document.querySelector("#printCheckoutTax");
const shippingNode = document.querySelector("#printCheckoutShipping");
const shippingMessageNode = document.querySelector("#printShippingMessage");
const productNode = document.querySelector("#printCheckoutProduct");
const sizeNode = document.querySelector("#printCheckoutSize");
const quantityNode = document.querySelector("#printCheckoutQty");
const sidesNode = document.querySelector("#printCheckoutSides");
const itemsNode = document.querySelector("#printCheckoutItems");
const memberCompareNode = document.querySelector("#printCheckoutMemberCompare");
const memberPriceNode = document.querySelector("#printCheckoutMemberPrice");
const regularPriceNode = document.querySelector("#printCheckoutRegularPrice");
const savingsNode = document.querySelector("#printCheckoutSavings");
const stripeButton = document.querySelector("#printStripeButton");

let selection = loadJson(printSelectionKey);
const files = loadJson(printFilesKey) || [];
const baseDetails = String(sessionStorage.getItem(printDetailsKey) || "");
let preparedCheckoutPayload = null;
let currentTotals = null;
let memberActive = false;
let quoteSequence = 0;
let quoteTimer = null;
let quoteKey = null;
let cardReady = false;
let paymentBusy = false;
let paymentUncertain = false;

function setPayAvailability() {
  const button = document.querySelector('#npCardPay');
  if (button) button.disabled = !cardReady || !quoteKey || paymentBusy || paymentUncertain;
}
function quoteRequest() {
  return { product: selection.product, quantity: selection.quantity, details: baseDetails,
    language: localStorage.getItem("preferredLanguage") || "en",
    fulfillment: selectedFulfillment(), address: readDestination() };
}
function requestKey() { return JSON.stringify(quoteRequest()); }
async function getServerQuote(request) {
  const response = await fetch('/api/order?action=quote', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request) });
  const result = await response.json();
  if (!response.ok || !result.ok || !result.available ||
      ![result.subtotal, result.shipping, result.tax, result.total].every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0)) {
    throw new Error(result.error || 'Unable to calculate a quote.');
  }
  return result;
}
function renderServerQuote(quote) {
  currentTotals = { ...quote, message: quote.estimated ? 'Estimated shipping / Envío estimado' : `${quote.quote?.provider || 'Carrier'} · ${quote.quote?.service || 'Shipping'}` };
  if (subtotalNode) subtotalNode.textContent = money(quote.subtotal);
  if (taxNode) {
    const estimated = quote.taxEstimated === true || quote.taxQuote?.status === 'estimated';
    const label = localStorage.getItem('preferredLanguage') === 'es' ? 'impuesto estimado' : 'estimated tax';
    taxNode.textContent = money(quote.tax) + (estimated ? ` (${label})` : '');
  }
  if (shippingNode) shippingNode.textContent = money(quote.shipping);
  if (totalNode) totalNode.textContent = money(quote.total);
  if (shippingMessageNode) { shippingMessageNode.textContent = currentTotals.message; shippingMessageNode.classList.remove('error'); }
}


if (checkoutStatus === "paypal-return" && returnedOrder && paypalToken) {
  window.NextPrintPayPal.captureReturn({
    internalOrderId: returnedInternalOrderId,
    orderNumber: returnedOrder,
    paypalOrderId: paypalToken,
    setStatus,
    onSuccess: showPaidState,
  });
} else if (checkoutStatus === "stripe-success" && returnedOrder && stripeSessionId) {
  confirmStripeReturn(returnedOrder, stripeSessionId);
} else if (checkoutStatus === "success" && returnedOrder) {
  showMissingState();
  if (missingPanel) { const message = missingPanel.querySelector("p"); if (message) message.textContent = "Payment status must be verified. Please check your order in Track Order."; }
} else if (!selection?.product || !selection?.quantity || !selection?.totalPrice) {
  showMissingState();
} else {
  renderCheckout(selection, files);
  detectMemberStatus();
}

checkoutForm?.addEventListener("submit", event => event.preventDefault());

stripeButton?.addEventListener("click", async () => {
  stripeButton.disabled = true;
  setStatus("Opening secure Stripe checkout...");

  try {
    if (!window.NextPrintStripe) {
      throw new Error("Stripe checkout is not ready. Please refresh and try again.");
    }
    const checkoutData = await window.NextPrintStripe.createCheckout(await prepareCheckoutPayload());
    window.NextPrintStripe.redirectToCheckout(checkoutData);
  } catch (error) {
    setStatus(error.message || "Could not open Stripe checkout. Please try again.", true);
    stripeButton.disabled = false;
  }
});

checkoutForm?.addEventListener("input", resetPreparedCheckout);
checkoutForm?.addEventListener("change", resetPreparedCheckout);
checkoutForm?.addEventListener("input", (event) => {
  if (["street", "apartment", "city", "state", "zip"].includes(event.target.name)) updateCheckoutTotals();
});
checkoutForm?.addEventListener("change", (event) => {
  if (event.target.name === "fulfillment") updateCheckoutTotals();
});
window.addEventListener('pageshow', () => {
  const latest = loadJson(printSelectionKey);
  if (latest && JSON.stringify(latest) !== JSON.stringify(selection)) {
    selection = latest;
    resetPreparedCheckout();
    renderCheckout(selection, files);
  }
});

document.querySelectorAll("input[name='fulfillment']").forEach((input) => {
  input.addEventListener("change", updateFulfillmentFields);
});

function renderCheckout(orderSelection, orderFiles) {
  if (workspace) workspace.hidden = false;
  if (missingPanel) missingPanel.hidden = true;
  if (successPanel) successPanel.hidden = true;

  renderMemberComparison(orderSelection);
  if (productNode) productNode.textContent = orderSelection.label || orderSelection.product;
  if (sizeNode) sizeNode.textContent = orderSelection.sizeLabel || "Custom size";
  if (quantityNode) quantityNode.textContent = String(orderSelection.quantity);
  if (sidesNode) sidesNode.textContent = orderSelection.sides || "Front and Back";
  if (itemsNode) {
    const options = orderSelection.options || {};
    itemsNode.innerHTML = [
      options.roundedCorners ? `<span><b>Rounded Corners</b>${escapeHtml(options.roundedCorners)}</span>` : "",
      options.paperType ? `<span><b>Paper / Material</b>${escapeHtml(options.paperType)}</span>` : "",
      options.coating ? `<span><b>Coating</b>${escapeHtml(options.coating)}</span>` : "",
      options.folding ? `<span><b>Folding</b>${escapeHtml(options.folding)}</span>` : "",
      orderFiles.length ? `<span><b>Uploaded Files</b>${orderFiles.length} file${orderFiles.length === 1 ? "" : "s"}</span>` : "",
    ].filter(Boolean).join("");
  }

  const preview = orderSelection.uploadOnly
    ? null
    : orderFiles.find((file) => /front\.(png|jpe?g|webp)$/i.test(file?.name || ""));
  if (preview?.content && previewImage) {
    previewImage.src = `data:${preview.mimeType || mimeTypeForFile(preview.name)};base64,${preview.content}`;
    previewImage.hidden = false;
    if (nameCard) nameCard.hidden = true;
  } else {
    if (previewImage) {
      previewImage.removeAttribute("src");
      previewImage.hidden = true;
    }
    if (nameCard) nameCard.hidden = false;
    if (nameCardTitle) nameCardTitle.textContent = orderSelection.label || orderSelection.product;
    if (nameCardMeta) {
      nameCardMeta.textContent = orderFiles.length
        ? `${orderFiles.length} uploaded file${orderFiles.length === 1 ? "" : "s"} attached`
        : "Upload-only print order";
    }
  }

  updateFulfillmentFields();
  updateCheckoutTotals();
  mountPayPalButtons();
}

function renderMemberComparison(orderSelection) {
  const regularPrice = Number(orderSelection.regularPrice || orderSelection.totalPrice || 0);
  const memberPrice = Number(orderSelection.memberPrice || 0);
  const savings = Math.max(0, regularPrice - memberPrice);
  const hasMemberPrice = Number.isFinite(memberPrice) && memberPrice > 0 && savings > 0;

  if (memberCompareNode) memberCompareNode.hidden = !hasMemberPrice;
  if (!hasMemberPrice) return;
  if (memberPriceNode) memberPriceNode.textContent = money(memberPrice);
  if (regularPriceNode) regularPriceNode.textContent = money(regularPrice);
  if (savingsNode) savingsNode.textContent = money(savings);
}

function showPaidState(orderNumber) {
  if (workspace) workspace.hidden = true;
  if (missingPanel) missingPanel.hidden = true;
  if (successPanel) successPanel.hidden = false;
  if (paidOrderNumber) paidOrderNumber.textContent = orderNumber;
  if (paidTrackLink) paidTrackLink.href = `tracking.html?order=${encodeURIComponent(orderNumber)}`;
  sessionStorage.removeItem(printSelectionKey);
  sessionStorage.removeItem(printFilesKey);
  sessionStorage.removeItem(printDetailsKey);
  sessionStorage.removeItem("nextPrintCheckoutAttempt");
}

function showMissingState() {
  if (workspace) workspace.hidden = true;
  if (successPanel) successPanel.hidden = true;
  if (missingPanel) missingPanel.hidden = false;
}

async function confirmStripeReturn(orderNumber, sessionId) {
  setStatus("Confirming Stripe payment...");
  try {
    if (!window.NextPrintStripe) throw new Error("Stripe checkout is not ready. Please refresh and try again.");
    await window.NextPrintStripe.confirmCheckout({ orderNumber, sessionId });
    showPaidState(orderNumber);
  } catch (error) {
    setStatus(error.message || "Could not confirm Stripe payment.", true);
    renderCheckout(selection, files);
  }
}

function updateFulfillmentFields() {
  const needsAddress = true;
  if (addressFields) addressFields.hidden = false;
  addressFields?.querySelectorAll("input").forEach((input) => {
    const required = ["street", "city", "state", "zip"].includes(input.name);
    input.required = needsAddress && required;
    input.disabled = !needsAddress;
  });
  updateCheckoutTotals();
}

function updateCheckoutTotals() {
  if (!selection?.product) return;
  const seq = ++quoteSequence;
  clearTimeout(quoteTimer);
  quoteKey = null;
  currentTotals = null;
  setPayAvailability();
  for (const node of [subtotalNode, taxNode, shippingNode, totalNode]) if (node) node.textContent = '--';
  const request = quoteRequest();
  const address = request.address;
  if (!address.street || !address.city || !/^[A-Z]{2}$/.test(address.state) || !/^\d{5}(?:-\d{4})?$/.test(address.zip)) {
    if (shippingMessageNode) shippingMessageNode.textContent = 'Enter your address for an estimated quote / Ingresa tu dirección para una cotización estimada';
    return;
  }
  if (shippingMessageNode) shippingMessageNode.textContent = 'Calculating estimate / Calculando estimado…';
  const key = JSON.stringify(request);
  quoteTimer = setTimeout(async () => {
    try {
      const quote = await getServerQuote(request);
      if (seq !== quoteSequence || key !== requestKey()) return;
      quoteKey = key;
      renderServerQuote(quote);
    } catch (error) {
      if (seq !== quoteSequence) return;
      if (shippingMessageNode) { shippingMessageNode.textContent = error.message; shippingMessageNode.classList.add('error'); }
    }
    setPayAvailability();
  }, 400);
}

async function detectMemberStatus() {
  try {
    const response = await fetch("/api/member?action=dashboard");
    if (!response.ok) return;
    const data = await response.json();
    memberActive = Boolean(data?.membership?.active);
    resetPreparedCheckout();
    updateCheckoutTotals();
  } catch {}
}

async function prepareCheckoutPayload() {
  if (!selection?.product) {
    throw new Error("Your print product order is missing. Please return to the product page.");
  }

  if (preparedCheckoutPayload) return preparedCheckoutPayload;

  const form = new FormData(checkoutForm);
  const customer = {
    name: clean(form.get("name")),
    phone: clean(form.get("phone")),
    email: clean(form.get("email")),
  };
  const fulfillment = selectedFulfillment();
  const needsAddress = true;
  const address = needsAddress ? {
    street: clean(form.get("street")),
    apartment: clean(form.get("apartment")),
    city: clean(form.get("city")),
    state: clean(form.get("state")).toUpperCase(),
    zip: clean(form.get("zip")),
  } : {};

  if (!customer.name || !customer.phone || !customer.email) {
    throw new Error("Please complete your name, phone, and email.");
  }

  if (needsAddress && (!address.street || !address.city || !address.state || !address.zip)) {
    throw new Error("Please complete the full delivery address.");
  }

  if (!quoteKey || quoteKey !== requestKey() || !currentTotals?.available) {
    throw new Error("Please wait for a valid current quote.");
  }

  setStatus("Saving your order before payment...");
  const details = buildFullDetails(selection, baseDetails, currentTotals);
  const attemptContent = JSON.stringify({ customer, fulfillment, address, product: selection.product,
    quantity: selection.quantity, details, total: currentTotals.total, files });
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(attemptContent))), b => b.toString(16).padStart(2, '0')).join('');
  const attemptKey = 'nextPrintCheckoutAttempt';
  let attempt = loadJson(attemptKey);
  if (!attempt || attempt.digest !== digest) {
    attempt = { id: crypto.randomUUID(), digest };
    sessionStorage.setItem(attemptKey, JSON.stringify(attempt));
  }
  const orderResponse = await fetch("/api/order", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      checkoutAttemptId: attempt.id,
      language: localStorage.getItem("preferredLanguage") || "en",
      service: "Print Products",
      product: selection.product,
      quantity: String(selection.quantity),
      details,
      orderDate: toDateInputValue(new Date()),
      dueDate: toDateInputValue(daysFromNow(5)),
      budget: money(currentTotals.total),
      name: customer.name,
      phone: customer.phone,
      email: customer.email,
      fulfillment,
      address,
      shipping: {
        provider: currentTotals.provider,
        method: fulfillment,
        message: currentTotals.message,
        category: currentTotals.shippingCategory,
        cost: currentTotals.shipping,
        freeShippingApplied: currentTotals.freeShippingApplied,
        subtotal: currentTotals.subtotal,
        tax: currentTotals.tax,
        total: currentTotals.total,
      },
      files,
    }),
  });
  if (!/application\/json/i.test(orderResponse.headers.get("content-type") || "")) throw new Error("Order API unavailable. Use the Vercel test environment to complete payment.");
  const orderData = await orderResponse.json();

  if (!orderResponse.ok) {
    throw new Error(orderData?.error || "Could not save the print order.");
  }

  const orderNumber = orderData.orderNumber;
  preparedCheckoutPayload = {
    internalOrderId: orderData.internalOrderId,
    orderNumber,
    itemName: `${selection.label || selection.product} - ${selection.quantity}`,
    amount: orderData.amount || currentTotals.total,
    serverTotals: { subtotal: orderData.subtotal, tax: orderData.tax, shipping: orderData.shipping, total: orderData.amount },
    customerName: customer.name,
    customerEmail: customer.email,
    source: "print-products-checkout",
    paymentOption: "Full payment",
    plan: selection.label || selection.product,
    fulfillment: fulfillmentLabel(fulfillment),
    shippingAddress: needsAddress ? formatAddress(address) : "",
    description: details,
    successPath: `/print-products-checkout.html?order=${encodeURIComponent(orderNumber)}`,
    cancelPath: `/print-products-checkout.html?order=${encodeURIComponent(orderNumber)}`,
  };

  return preparedCheckoutPayload;
}

async function mountPayPalButtons() {
  const button = document.querySelector('#npCardPay');
  if (!button || button.dataset.mounted) return;
  button.dataset.mounted = 'true';
  let active, busy = false, uncertain = false;
  try {
    const config = await window.NextPrintPayPal.getConfig();
    if (!config.enabled || !config.clientId || !['sandbox', 'live'].includes(config.environment)) throw new Error('Payment configuration unavailable.');
    const modeNotice = document.querySelector('#npCardMode');
    if (modeNotice) modeNotice.textContent = config.environment === 'sandbox' ? 'Sandbox — test cards only / Solo tarjetas de prueba.' : 'Secure card payment / Pago seguro con tarjeta.';
    const sdk = document.createElement('script');
    sdk.src = 'https://www.paypal.com/sdk/js?' + new URLSearchParams({'client-id':config.clientId,currency:'USD',intent:'capture',components:'card-fields'});
    await new Promise((resolve,reject)=>{sdk.onload=resolve;sdk.onerror=()=>reject(new Error('PayPal SDK unavailable'));document.head.appendChild(sdk);});
    const fields = window.paypal.CardFields({
      style:{input:{color:'#102330','font-size':'16px'},'.invalid':{color:'#b42318'}},
      async createOrder(){
        const payload = await prepareCheckoutPayload();
        if (!quoteKey || quoteKey !== requestKey() || !currentTotals || Math.round(Number(payload.amount) * 100) !== Math.round(currentTotals.total * 100)) throw new Error('The quote changed. Payment stopped.');
        const response = await fetch('/api/paypal?action=create-card',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
        active = await response.json();
        if (!response.ok || !active.id) throw new Error(active.error || 'Could not create card order');
        return active.id;
      },
      async onApprove(data){
        uncertain = true; paymentUncertain = true; setPayAvailability();
        const result = await window.NextPrintPayPal.captureCheckout(active.internalOrderId,data.orderID);
        if (!result.captured || !result.saved || result.status !== 'COMPLETED') throw new Error('Payment requires verification');
        showPaidState(result.orderNumber);
      },
      onError(error){setStatus(error?.message || 'Card payment failed. Verify order before retrying.',true);}
    });
    if (!fields.isEligible()) throw new Error('Card Fields unavailable in this session.');
    await Promise.all([fields.NameField().render('#npCardName'),fields.NumberField().render('#npCardNumber'),fields.ExpiryField().render('#npCardExpiry'),fields.CVVField().render('#npCardCvv')]);
    cardReady=true; setPayAvailability();
    button.addEventListener('click',async()=>{
      if(busy || uncertain || !checkoutForm.reportValidity()) return;
      busy=true;paymentBusy=true;setPayAvailability();
      try {
        const state=await fields.getState();
        if(!state.isFormValid) throw new Error('Check your card fields.');
        const key = requestKey();
        if (!quoteKey || key !== quoteKey) throw new Error('Please wait for a current quote.');
        const fresh = await getServerQuote(quoteRequest());
        if (key !== requestKey() || key !== quoteKey) throw new Error('Address changed. Please review the updated quote.');
        if (Math.round(fresh.total * 100) !== Math.round(currentTotals.total * 100) ||
            Math.round(fresh.subtotal * 100) !== Math.round(currentTotals.subtotal * 100) ||
            Math.round(fresh.shipping * 100) !== Math.round(currentTotals.shipping * 100) ||
            Math.round(fresh.tax * 100) !== Math.round(currentTotals.tax * 100)) {
          renderServerQuote(fresh);
          throw new Error('The quote changed. Please review it before paying.');
        }
        const payload=await prepareCheckoutPayload();
        if (key !== requestKey() || key !== quoteKey) throw new Error('Address changed. Payment stopped.');
        if(Math.round(Number(payload.amount)*100)!==Math.round(Number(currentTotals.total)*100)) {
          const totals = payload.serverTotals;
          if (![totals.subtotal, totals.tax, totals.shipping, totals.total].every(v => Number.isFinite(Number(v)) && Number(v) >= 0)) throw new Error('Server total could not be verified. Payment stopped.');
          currentTotals = { ...currentTotals, ...totals };
          if (subtotalNode) subtotalNode.textContent = money(totals.subtotal);
          if (taxNode) {
            const estimated = currentTotals.taxEstimated === true || currentTotals.taxQuote?.status === "estimated";
            const label = localStorage.getItem("preferredLanguage") === "es" ? "impuesto estimado" : "estimated tax";
            taxNode.textContent = money(totals.tax) + (estimated ? ` (${label})` : "");
          }
          if (shippingNode) shippingNode.textContent = money(totals.shipping);
          if (totalNode) totalNode.textContent = money(totals.total);
          throw new Error('The server updated your total. Please review it and press Pay Now again.');
        }
        await fields.submit();
      } catch(error){setStatus(error.message || 'Payment could not be completed.',true);}
      finally{busy=false;paymentBusy=false;setPayAvailability();}
    });
    setStatus(config.environment === 'sandbox' ? 'Sandbox card fields ready.' : 'Secure card fields ready / Pago seguro disponible.');
  } catch(error){setStatus(error.message,true);}
}

function resetPreparedCheckout() {
  preparedCheckoutPayload = null;
}

function buildFullDetails(orderSelection, details, totals) {
  return [
    details,
    "",
    `Product: ${orderSelection.product}`,
    `Size: ${orderSelection.sizeLabel || ""}`,
    `Quantity: ${orderSelection.quantity}`,
    `Subtotal: ${money(totals?.subtotal || orderSelection.totalPrice)}`,
    `Tax: ${money(totals?.tax || 0)}`,
    `Shipping: ${money(totals?.shipping || 0)}`,
    `Checkout amount: ${money(totals?.total || orderSelection.totalPrice)}`,
    totals?.message ? `Shipping message: ${totals.message}` : "",
    totals?.shippingCategory ? `Shipping category: ${totals.shippingCategory}` : "",
    orderSelection.memberPrice ? `Member price: ${money(orderSelection.memberPrice)}` : "",
    orderSelection.regularPrice ? `Regular customer price: ${money(orderSelection.regularPrice)}` : "",
    orderSelection.membershipSavings ? `Membership savings: ${money(orderSelection.membershipSavings)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function selectedFulfillment() {
  return document.querySelector("input[name='fulfillment']:checked")?.value || "standard";
}

function effectiveOrderSubtotal() {
  const memberPrice = Number(selection?.memberPrice || 0);
  if (memberActive && Number.isFinite(memberPrice) && memberPrice > 0) return memberPrice;
  return Number(selection?.totalPrice || 0);
}

function readDestination() {
  const form = checkoutForm ? new FormData(checkoutForm) : new FormData();
  return {
    street: clean(form.get("street")),
    apartment: clean(form.get("apartment")),
    city: clean(form.get("city")),
    borough: clean(form.get("city")),
    state: clean(form.get("state")).toUpperCase(),
    zip: clean(form.get("zip")),
  };
}

function fulfillmentLabel(value) {
  if (value === "express") return "Express Shipping";
  return "Standard Shipping";
}

function formatAddress(address) {
  return [
    address.street,
    address.apartment,
    [address.city, address.state, address.zip].filter(Boolean).join(" "),
  ]
    .filter(Boolean)
    .join(", ");
}

function loadJson(key) {
  try {
    return JSON.parse(sessionStorage.getItem(key) || "null");
  } catch {
    return null;
  }
}

function mimeTypeForFile(fileName = "") {
  if (/\.jpe?g$/i.test(fileName)) return "image/jpeg";
  if (/\.webp$/i.test(fileName)) return "image/webp";
  return "image/png";
}

function setStatus(message, isError = false) {
  if (!statusNode) return;
  statusNode.textContent = message;
  statusNode.classList.toggle("error", isError);
}

function daysFromNow(days) {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return date;
}

function toDateInputValue(date) {
  const localDate = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return localDate.toISOString().slice(0, 10);
}

function normalizeOrderNumber(value) {
  return String(value || "")
    .replace(/[^a-zA-Z0-9-]/g, "")
    .trim()
    .slice(0, 32)
    .toUpperCase();
}

function clean(value) {
  return String(value || "")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, 180);
}

function money(value) {
  const amount = Number(value || 0);
  return `$${amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}
