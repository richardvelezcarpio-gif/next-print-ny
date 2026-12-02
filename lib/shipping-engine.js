// Existing server estimates; these are not carrier rates or verified package specifications.
const profiles = [
  { match: /business card|sticker/, weightLb: 2, base: 8, perLb: 1.1, express: 18 },
  { match: /flyer|door hanger/, weightLb: 5, base: 8, perLb: 1.1, express: 18 },
  { match: /menu|brochure|invoice/, weightLb: 6, base: 14, perLb: 1.4, express: 24 },
  { match: /banner|backdrop|yard sign|poster/, weightLb: 12, base: 28, perLb: 2.2, express: 45 },
  { match: /t-shirt/, weightLb: 3, base: 8, perLb: 1.1, express: 18 },
];

// Size and quantity are explicit inputs for future verified product-specific profiles.
// Existing values are category-wide estimates, not measured per-size packages.
export function resolvePackaging({ product, size = null, quantity }) {
  const profile = profiles.find(item => item.match.test(String(product || '').toLowerCase()));
  if (!profile || !Number.isFinite(Number(quantity)) || Number(quantity) <= 0) return null;
  const count = Math.max(1, Math.ceil(Number(quantity) / 5000));
  return { product, size, quantity: Number(quantity), verification: 'unverified',
    provisional: true, freight: 'undetermined',
    packages: Array.from({ length: count }, () => ({ weightLb: profile.weightLb, dimensionsIn: null })),
    estimate: { base: profile.base, perLb: profile.perLb, express: profile.express } };
}

// Server-only configuration: never include this object in a checkout response.
export function getPrivateShippingOrigin(env = process.env) {
  const fields = ['SHIPPING_ORIGIN_STREET', 'SHIPPING_ORIGIN_CITY', 'SHIPPING_ORIGIN_STATE', 'SHIPPING_ORIGIN_ZIP'];
  if (fields.some(name => !String(env[name] || '').trim())) return null;
  return { street: env.SHIPPING_ORIGIN_STREET.trim(), city: env.SHIPPING_ORIGIN_CITY.trim(),
    state: env.SHIPPING_ORIGIN_STATE.trim().toUpperCase(), zip: env.SHIPPING_ORIGIN_ZIP.trim(), country: 'US' };
}

// The provider interface accepts packages, destination, origin and method. Real
// providers must explicitly reject unverified package measurements.
export function estimateExistingRate(packaging, method, destination = {}) {
  if (!packaging || !['standard', 'express', 'shipping'].includes(method)) return null;
  const weight = packaging.packages.reduce((sum, item) => sum + item.weightLb, 0);
  const rate = packaging.estimate;
  const state = String(destination.state || '').trim().toUpperCase();
  const zones = [[1, 'CT DE DC MA MD ME NH NJ NY PA RI VT'], [1.10, 'AL FL GA KY NC SC TN VA WV'], [1.15, 'AR IA IL IN KS LA MI MN MO MS ND NE OH OK SD TX WI'], [1.25, 'AZ CA CO ID MT NM NV OR UT WA WY'], [1.75, 'AK HI']];
  const zone = zones.find(([, states]) => states.split(' ').includes(state));
  if (!zone) return null;
  const multiplier = zone[0];
  return { weight, shipping: Math.round((rate.base + weight * rate.perLb + (method === 'express' ? rate.express : 0)) * multiplier * 100) / 100,
    estimated: true, verification: packaging.verification };
}
