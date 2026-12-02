export default async function handler(req,res){
 if(req.method!=='POST') return res.status(405).json({error:'Method not allowed'});
 res.setHeader('Cache-Control','no-store');
 if(!String(req.headers?.['content-type']||'').startsWith('application/json'))return res.status(415).json({error:'JSON required'});
 let b=req.body||{}; if(typeof b==='string'){try{b=JSON.parse(b)}catch{return res.status(400).json({error:'Invalid request'})}}
 if(!b||typeof b!=='object'||Array.isArray(b)||JSON.stringify(b).length>12000)return res.status(400).json({error:'Invalid request'});
 const clean=(v,n)=>typeof v==='string'?v.trim().slice(0,n):'';
 const name=clean(b.name,120),email=clean(b.email,180),product=clean(b.product,150),details=clean(b.details,3000);
 if(b.website||!name||!product||!details||!/^\S+@[^\s@]+\.[^\s@]+$/.test(email)||/[\r\n]/.test(email))return res.status(400).json({error:'Invalid fields'});
 if(!process.env.RESEND_API_KEY||!process.env.RESEND_FROM_EMAIL)return res.status(503).json({error:'Email unavailable'});
 try{const r=await fetch('https://api.resend.com/emails',{method:'POST',signal:AbortSignal.timeout(15000),headers:{Authorization:`Bearer ${process.env.RESEND_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({from:process.env.RESEND_FROM_EMAIL,to:['nextprintny@gmail.com'],reply_to:email,subject:'Next Print NY — New quote request',text:`Name: ${name}\nEmail: ${email}\nCompany: ${clean(b.company,150)}\nPhone: ${clean(b.phone,80)}\nProduct: ${product}\nDimensions: ${clean(b.dimensions,100)}\nQuantity: ${clean(b.quantity,80)}\nDetails: ${details}`})});if(!r.ok)return res.status(502).json({error:'Email delivery failed'});return res.status(200).json({ok:true});}catch{return res.status(502).json({error:'Email delivery failed'});}
}
