const states = new Set('AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC'.split(' '));
const cents = n => Math.round(Number(n)*100);
export function calculateTaxQuote({subtotal,shipping,address,product,quantity,environment}) {
  const subtotalCents=cents(subtotal), shippingCents=cents(shipping);
  const jurisdiction=String(address?.state||'').trim().toUpperCase();
  const base={version:2,currency:'USD',environment,jurisdiction,product,quantity,subtotalCents,shippingCents};
  if (![subtotalCents,shippingCents].every(n=>Number.isSafeInteger(n)&&n>=0)||!states.has(jurisdiction)) throw new Error('Invalid tax inputs.');
  if (environment!=='sandbox' && (environment!=='live'||process.env.NEXTPRINT_NJ_TAX_APPROVED!=='true')) return {...base,status:'unresolved',taxCents:null};
  const rate=jurisdiction==='NJ'?6625:0;
  const taxCents=Math.round((subtotalCents+shippingCents)*rate/100000);
  const productTax=Math.round(subtotalCents*rate/100000);
  return {...base,status:environment==='live'?'configured':'estimated',provider:'merchant-nj-v2',taxCents,lines:[{type:'product',baseCents:subtotalCents,taxCents:productTax},{type:'shipping',baseCents:shippingCents,taxCents:taxCents-productTax}],totalCents:subtotalCents+shippingCents+taxCents};
}
export function requireLiveTax(record) {
  const environment=process.env.PAYPAL_ENVIRONMENT;
  if(environment==='sandbox') return;
  const q=record?.tax_quote;
  const expected=calculateTaxQuote({subtotal:record?.subtotal,shipping:record?.shipping_amount,address:record?.delivery_address,product:q?.product,quantity:record?.quantity,environment});
  if(expected.status!=='configured'||q?.status!=='configured'||q.version!==2||q.environment!=='live'||q.jurisdiction!==expected.jurisdiction||q.subtotalCents!==expected.subtotalCents||q.shippingCents!==expected.shippingCents||q.taxCents!==expected.taxCents||q.totalCents!==expected.totalCents||cents(record.tax_amount)!==expected.taxCents||cents(record.amount)!==expected.totalCents) throw new Error('Current store tax calculation is required.');
}
