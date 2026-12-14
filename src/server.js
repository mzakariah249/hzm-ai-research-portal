require('dotenv').config();
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const helmet = require('helmet');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const OpenAI = require('openai');
const { pool, ready, createUser, verifyUser, findUser, run, get, transaction } = require('./db');

const app=express();
const PORT=Number(process.env.PORT||3000);
const BASE_URL=process.env.BASE_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : `http://localhost:${PORT}`);
if(process.env.NODE_ENV==='production'){
  if(!process.env.DATABASE_URL) throw new Error('Production requires DATABASE_URL from your Neon PostgreSQL project.');
  if(!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length<32 || /replace|development|change-this/i.test(process.env.SESSION_SECRET)) throw new Error('Production requires a unique random SESSION_SECRET of at least 32 characters; do not use the example placeholder.');
  if(!BASE_URL.startsWith('https://')) throw new Error('Production requires an HTTPS BASE_URL or Vercel deployment URL.');
  if(!process.env.INVITE_CODE || process.env.INVITE_CODE.length < 8 || /replace|example|change-this/i.test(process.env.INVITE_CODE)) throw new Error('Production requires a private INVITE_CODE of at least 8 characters; do not use the example placeholder.');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(process.env.LAUNCH_DATE||'')) throw new Error('Production requires LAUNCH_DATE in YYYY-MM-DD format.');
}
const allowedUploadTypes=new Set(['image/png','image/jpeg','image/webp','audio/webm','audio/ogg','audio/mpeg','audio/mp4','audio/wav','audio/x-wav']);
const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:(Number(process.env.MAX_UPLOAD_MB)||10)*1024*1024},fileFilter:(req,file,cb)=>{const type=String(file.mimetype||'').split(';')[0].toLowerCase();cb(allowedUploadTypes.has(type)?null:new Error('Unsupported upload type. Use PNG, JPEG, WebP images or a supported audio recording.'),allowedUploadTypes.has(type));}});
const openai=process.env.OPENAI_API_KEY?new OpenAI({apiKey:process.env.OPENAI_API_KEY}):null;
const authLimiter=rateLimit({windowMs:15*60*1000,limit:30,standardHeaders:true,legacyHeaders:false});
const aiLimiter=rateLimit({windowMs:60*1000,limit:12,standardHeaders:true,legacyHeaders:false});
const paymentLimiter=rateLimit({windowMs:15*60*1000,limit:8,standardHeaders:true,legacyHeaders:false});

app.set('trust proxy',1);
app.use(helmet({crossOriginResourcePolicy:{policy:'same-site'},contentSecurityPolicy:{directives:{defaultSrc:["'self'"],scriptSrc:["'self'","https://js.paystack.co"],styleSrc:["'self'","'unsafe-inline'"],imgSrc:["'self'","data:","blob:"],connectSrc:["'self'","https://api.paystack.co"],frameSrc:["https://checkout.paystack.com"],mediaSrc:["'self'","blob:"]}}}));
app.use(express.json({limit:'1mb',verify:(req,res,buf)=>{req.rawBody=Buffer.from(buf);}}));
app.use(express.urlencoded({extended:false}));
app.use((req,res,next)=>ready.then(()=>next()).catch(next));
app.use(session({store:new PgSession({pool, tableName:'user_sessions', createTableIfMissing:false}),secret:process.env.SESSION_SECRET||'development-only-change-this-secret',resave:false,saveUninitialized:false,cookie:{httpOnly:true,sameSite:'lax',secure:process.env.NODE_ENV==='production',maxAge:7*24*60*60*1000}}));
// Vercel serves /public assets from its CDN. Keep static serving for local development.
if (!process.env.VERCEL) app.use(express.static(path.join(__dirname,'../public')));

const launchDate=()=>{const s=process.env.LAUNCH_DATE||'2026-12-14';const d=new Date(`${s}T00:00:00.000Z`);return Number.isNaN(d.getTime())?new Date():d;};
const addDays=(date,n)=>new Date(date.getTime()+n*86400000);
const addMonths=(date,n)=>{const d=new Date(date);d.setUTCMonth(d.getUTCMonth()+n);return d;};
const inviteOpen=()=>new Date()<addMonths(launchDate(),3);
const iso=d=>d.toISOString();
const hasAccess=u=>!!(u?.access_until && new Date(u.access_until)>new Date());
const requireAuth=(req,res,next)=>req.session.userId?next():res.status(401).json({error:'Please sign in first.'});
// Reject cross-origin state-changing browser requests. Paystack webhooks are exempt.
app.use('/api', (req,res,next) => {
  if (req.method === 'GET' || req.path === '/payments/webhook') return next();
  const origin = req.get('origin');
  if (origin) { try { if (new URL(origin).origin !== new URL(BASE_URL).origin) return res.status(403).json({error:'Request origin could not be verified.'}); } catch { return res.status(403).json({error:'Request origin could not be verified.'}); } }
  next();
});
const requireAccess=async(req,res,next)=>{try{const u=await findUser(req.session.userId);if(!hasAccess(u))return res.status(402).json({error:'An active subscription or invitation access is required.'});req.user=u;next();}catch(e){next(e)}};
const requireAI=(req,res,next)=>{if(!openai)return res.status(503).json({error:'The AI service is not configured yet. Add OPENAI_API_KEY to the server environment.'});next();};

app.get('/api/config',(req,res)=>res.json({inviteOpen:inviteOpen(),plans:[{id:'monthly',price:'$1',interval:'month'},{id:'annual',price:'$10',interval:'year'}],user:req.session.userId?true:false}));
app.post('/api/register',authLimiter,async(req,res,next)=>{try{const email=String(req.body.email||'').trim().toLowerCase();const password=String(req.body.password||'');if(!/^\S+@\S+\.\S+$/.test(email)||password.length<10)return res.status(400).json({error:'Enter a valid email and a password of at least 10 characters.'});const u=await createUser(email,password);req.session.regenerate(err=>{if(err)return next(err);req.session.userId=u.id;req.session.save(saveErr=>saveErr?next(saveErr):res.json({user:u}));});}catch(e){if(e.code==='23505'||/unique/i.test(String(e.message)))return res.status(409).json({error:'An account with that email already exists.'});next(e)}});
app.post('/api/login',authLimiter,async(req,res,next)=>{try{const u=await verifyUser(String(req.body.email||'').trim().toLowerCase(),String(req.body.password||''));if(!u)return res.status(401).json({error:'Email or password is incorrect.'});req.session.regenerate(err=>{if(err)return next(err);req.session.userId=u.id;req.session.save(saveErr=>saveErr?next(saveErr):res.json({user:u}));});}catch(e){next(e)}});
app.post('/api/logout',(req,res)=>req.session.destroy(()=>res.json({ok:true})));
app.get('/api/me',requireAuth,async(req,res,next)=>{try{const u=await findUser(req.session.userId);res.json({user:u,active:hasAccess(u),inviteOpen:inviteOpen()});}catch(e){next(e)}});

app.post('/api/invite/redeem',requireAuth,authLimiter,async(req,res,next)=>{try{
  if(!inviteOpen())return res.status(410).json({error:'The invitation programme has closed.'});
  const currentUser=await findUser(req.session.userId);if(hasAccess(currentUser))return res.status(409).json({error:'This account already has active access.'});
  const supplied=String(req.body.code||'');const expected=process.env.INVITE_CODE||'';
  if(!expected)return res.status(503).json({error:'Invitation access is not configured.'});
  if(supplied.length!==expected.length||supplied.length>128||!crypto.timingSafeEqual(Buffer.from(supplied),Buffer.from(expected)))return res.status(400).json({error:'That invitation code is not valid.'});
  const existing=await get('SELECT id FROM invite_redemptions WHERE user_id=?',[req.session.userId]);if(existing)return res.status(409).json({error:'This account has already redeemed an invitation.'});
  const until=addDays(new Date(),Number(process.env.INVITE_DAYS)||90);await run('INSERT INTO invite_redemptions(user_id,access_until) VALUES(?,?)',[req.session.userId,iso(until)]);await run("UPDATE users SET access_until=?,access_source='invitation' WHERE id=?",[iso(until),req.session.userId]);
  res.json({ok:true,access_until:iso(until)});
}catch(e){next(e)}});

app.post('/api/payments/initialize',requireAuth,paymentLimiter,async(req,res,next)=>{try{
  const plan=String(req.body.plan||'');if(!['monthly','annual'].includes(plan))return res.status(400).json({error:'Choose a valid subscription plan.'});
  if(!process.env.PAYSTACK_SECRET_KEY)return res.status(503).json({error:'Payment gateway is not configured yet.'});
  if((process.env.PAYSTACK_CURRENCY||'USD')!=='USD')return res.status(503).json({error:'This portal is configured for USD subscriptions. Set PAYSTACK_CURRENCY=USD and confirm USD billing is enabled with Paystack.'});
  const planCode=plan==='monthly'?process.env.PAYSTACK_MONTHLY_PLAN_CODE:process.env.PAYSTACK_ANNUAL_PLAN_CODE;
  if(!planCode)return res.status(503).json({error:`The ${plan} USD plan code has not been configured in the server environment.`});
  const planResponse=await fetch(`https://api.paystack.co/plan/${encodeURIComponent(planCode)}`,{headers:{Authorization:`Bearer ${process.env.PAYSTACK_SECRET_KEY}`}});
  const planResult=await planResponse.json();
  const planDetails=planResult?.data;
  const expectedAmount=plan==='monthly'?100:1000;
  const expectedInterval=plan==='monthly'?'monthly':'annually';
  if(!planResponse.ok||!planResult.status||Number(planDetails?.amount)!==expectedAmount||planDetails?.currency!=='USD'||planDetails?.interval!==expectedInterval){
    return res.status(503).json({error:`The ${plan} Paystack plan is not configured as ${plan==='monthly'?'USD $1 billed monthly':'USD $10 billed annually'}. Correct the plan in Paystack before accepting payments.`});
  }
  const u=await get('SELECT email FROM users WHERE id=?',[req.session.userId]);const reference=`HZM-${Date.now()}-${crypto.randomBytes(5).toString('hex')}`;
  await run('INSERT INTO payments(user_id,reference,plan,amount,currency,status) VALUES(?,?,?,?,?,?)',[req.session.userId,reference,plan,plan==='monthly'?100:1000,'USD','pending']);
  const response=await fetch('https://api.paystack.co/transaction/initialize',{method:'POST',headers:{Authorization:`Bearer ${process.env.PAYSTACK_SECRET_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({email:u.email,currency:process.env.PAYSTACK_CURRENCY||'USD',plan:planCode,reference,channels:['card'],metadata:{user_id:req.session.userId,plan},callback_url:`${BASE_URL}/payment-return`})});
  const data=await response.json();if(!response.ok||!data.status){await run("UPDATE payments SET status='failed' WHERE reference=?",[reference]);throw new Error(data.message||'Could not start payment.');}res.json({authorization_url:data.data.authorization_url,reference});
}catch(e){next(e)}});

async function activateVerifiedPayment(reference){
 const payment=await get('SELECT p.*,u.email AS user_email FROM payments p JOIN users u ON u.id=p.user_id WHERE p.reference=?',[reference]);
 if(!payment || payment.status==='success') return;
 const r=await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,{headers:{Authorization:`Bearer ${process.env.PAYSTACK_SECRET_KEY}`}});
 const v=await r.json();
 if(!r.ok||!v.status||v.data.status!=='success'||v.data.reference!==reference||v.data.currency!==(process.env.PAYSTACK_CURRENCY||'USD')||String(v.data.customer?.email||'').toLowerCase()!==String(payment.user_email).toLowerCase()) throw new Error('Payment could not be verified.');
 const expected=payment.plan==='monthly'?100:1000;
 if(Number(v.data.amount)!==expected) throw new Error('Payment amount did not match the selected plan.');
 const days=payment.plan==='monthly'?30:365;
 await transaction(async({run:txRun,get:txGet})=>{
   const claim=await txRun("UPDATE payments SET status='success' WHERE reference=? AND status='pending'",[reference]);
   if(!claim.changes) return;
   const current=await txGet('SELECT access_until FROM users WHERE id=?',[payment.user_id]);
   const base=current?.access_until&&new Date(current.access_until)>new Date()?new Date(current.access_until):new Date();
   const until=addDays(base,days);
   await txRun("UPDATE users SET access_until=?,access_source='subscription',last_payment_at=? WHERE id=?",[iso(until),iso(new Date()),payment.user_id]);
 });
}
app.get('/api/payments/verify',requireAuth,async(req,res,next)=>{try{const ref=String(req.query.reference||'');const p=await get('SELECT user_id FROM payments WHERE reference=?',[ref]);if(!p||p.user_id!==req.session.userId)return res.status(404).json({error:'Payment reference not found.'});await activateVerifiedPayment(ref);const u=await findUser(req.session.userId);res.json({active:hasAccess(u),user:u});}catch(e){next(e)}});

// A renewal is credited only when it is tied to a known Paystack subscription and
// matches that user's configured plan. Never infer a subscription from email + price alone.
async function activateRenewalFromInvoice(data){
 const subCode=String(data?.subscription?.subscription_code||data?.subscription_code||'');
 const invoiceId=String(data?.id||data?.invoice_code||'');
 if(!subCode||!invoiceId||!['success','paid'].includes(String(data?.status||'').toLowerCase()) && data?.paid!==true) return;
 const user=await get('SELECT id,access_until,subscription_plan_code FROM users WHERE subscription_code=?',[subCode]);
 if(!user || !user.subscription_plan_code) return;
 const amount=Number(data.amount); const currency=String(data.currency||'');
 const expected=user.subscription_plan_code===process.env.PAYSTACK_MONTHLY_PLAN_CODE?100:user.subscription_plan_code===process.env.PAYSTACK_ANNUAL_PLAN_CODE?1000:null;
 if(!expected||amount!==expected||currency!==(process.env.PAYSTACK_CURRENCY||'USD')) return;
 await transaction(async({run:txRun,get:txGet})=>{
   const key=`invoice:${invoiceId}`;
   const recorded=await txRun('INSERT INTO processed_webhooks(event_key) VALUES(?) ON CONFLICT (event_key) DO NOTHING',[key]);
   if(!recorded.changes)return;
   const latest=await txGet('SELECT access_until FROM users WHERE id=?',[user.id]);
   const base=latest?.access_until&&new Date(latest.access_until)>new Date()?new Date(latest.access_until):new Date();
   const reportedPeriodEnd=data.period_end?new Date(data.period_end):null;
   const until=reportedPeriodEnd&&!Number.isNaN(reportedPeriodEnd.getTime())&&reportedPeriodEnd>new Date()?reportedPeriodEnd:addDays(base,expected===100?30:365);
   await txRun('INSERT INTO payments(user_id,reference,plan,amount,currency,status) VALUES(?,?,?,?,?,?) ON CONFLICT (reference) DO NOTHING',[user.id,`invoice-${invoiceId}`,expected===100?'monthly':'annual',amount,currency,'success']);
   await txRun("UPDATE users SET access_until=?,access_source='subscription',last_payment_at=? WHERE id=?",[iso(until),iso(new Date()),user.id]);
 });
}
app.post('/api/payments/webhook',async(req,res)=>{try{
 const raw=req.rawBody||Buffer.from('');
 const modernHeader=req.headers['paystack-signature'];
 const legacyHeader=req.headers['x-paystack-signature'];
 let validSignature=false;
 if(modernHeader && process.env.PAYSTACK_WEBHOOK_SECRET){
   let timestamp=null; const signatures=[];
   for(const part of String(modernHeader).split(',')){
     const i=part.indexOf('='); if(i<0)continue;
     const key=part.slice(0,i).trim(), value=part.slice(i+1).trim();
     if(key==='t'){if(timestamp!==null||!/^\d+$/.test(value)){timestamp=null;break;}timestamp=Number(value);}
     if(key==='v1'){const j=value.indexOf(':');if(j>0)signatures.push(value.slice(j+1));}
   }
   if(timestamp!==null && Math.abs(Math.floor(Date.now()/1000)-timestamp)<=300){
     const digest=crypto.createHmac('sha512',process.env.PAYSTACK_WEBHOOK_SECRET).update(`${timestamp}.`).update(raw).digest();
     validSignature=signatures.some(hex=>/^[0-9a-f]{128}$/.test(hex)&&crypto.timingSafeEqual(digest,Buffer.from(hex,'hex')));
   }
 }
 if(!validSignature && legacyHeader && process.env.PAYSTACK_SECRET_KEY){
   const expected=crypto.createHmac('sha512',process.env.PAYSTACK_SECRET_KEY).update(raw).digest();
   const received=String(legacyHeader);
   validSignature=/^[0-9a-f]{128}$/.test(received)&&crypto.timingSafeEqual(expected,Buffer.from(received,'hex'));
 }
 if(!validSignature)return res.sendStatus(401);
 const event=JSON.parse(raw.toString()); const data=event.data||{};
 if(event.event==='charge.success'&&data.reference){
   const known=await get('SELECT reference FROM payments WHERE reference=?',[data.reference]);
   if(known) await activateVerifiedPayment(data.reference);
   // Unknown charge.success events are intentionally not used to grant access.
 }
 if(event.event==='subscription.create'&&data?.customer?.email&&data?.subscription_code){
   const email=String(data.customer.email).toLowerCase();
   const planCode=String(data.plan?.plan_code||data.plan_code||'');
   const nextPayment=data.next_payment_date?new Date(data.next_payment_date):null;
   if(nextPayment&&!Number.isNaN(nextPayment.getTime())){
     await run("UPDATE users SET subscription_code=?,subscription_email_token=?,subscription_status=?,subscription_plan_code=?,paystack_customer_code=?,access_until=CASE WHEN access_source='subscription' THEN ? ELSE access_until END WHERE email=?",[data.subscription_code,data.email_token||null,data.status||'active',planCode||null,data.customer?.customer_code||null,iso(nextPayment),email]);
   }else{
     await run('UPDATE users SET subscription_code=?,subscription_email_token=?,subscription_status=?,subscription_plan_code=?,paystack_customer_code=? WHERE email=?',[data.subscription_code,data.email_token||null,data.status||'active',planCode||null,data.customer?.customer_code||null,email]);
   }
 }
 if(event.event==='invoice.update') await activateRenewalFromInvoice(data);
 if(event.event==='invoice.payment_failed'){
   const code=String(data?.subscription?.subscription_code||data?.subscription_code||'');
   if(code) await run("UPDATE users SET subscription_status='attention' WHERE subscription_code=?",[code]);
 }
 if(event.event==='subscription.not_renew'){
   const code=String(data?.subscription_code||data?.subscription?.subscription_code||'');
   if(code) await run("UPDATE users SET subscription_status='non-renewing' WHERE subscription_code=?",[code]);
 }
 if(event.event==='subscription.disable'){
   const code=String(data?.subscription_code||data?.subscription?.subscription_code||'');
   if(code) await run("UPDATE users SET subscription_status='cancelled',subscription_email_token=NULL WHERE subscription_code=?",[code]);
 }
 res.sendStatus(200);
}catch(e){console.error('Webhook error',e);res.sendStatus(500)}});

app.get('/api/subscription/status',requireAuth,async(req,res,next)=>{try{const u=await get('SELECT subscription_status,subscription_code,access_until,access_source FROM users WHERE id=?',[req.session.userId]);res.json({status:u?.subscription_status||null,hasSubscription:!!u?.subscription_code,access_until:u?.access_until||null,access_source:u?.access_source||null});}catch(e){next(e)}});
app.post('/api/subscription/cancel',requireAuth,async(req,res,next)=>{try{
 const u=await get('SELECT subscription_code,subscription_email_token,subscription_status FROM users WHERE id=?',[req.session.userId]);
 if(!u?.subscription_code||!u?.subscription_email_token)return res.status(400).json({error:'No cancellable subscription was found. If you need help, contact the portal administrator.'});
 if(u.subscription_status==='cancelled'||u.subscription_status==='non-renewing')return res.json({ok:true,status:u.subscription_status});
 const response=await fetch('https://api.paystack.co/subscription/disable',{method:'POST',headers:{Authorization:`Bearer ${process.env.PAYSTACK_SECRET_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({code:u.subscription_code,token:u.subscription_email_token})});
 const result=await response.json();if(!response.ok||!result.status)throw new Error(result.message||'Could not cancel the subscription.');
 await run("UPDATE users SET subscription_status='non-renewing' WHERE id=?",[req.session.userId]);
 res.json({ok:true,status:'non-renewing',access_until:u.access_until||null});
 }catch(e){next(e)}});
app.get('/payment-return',(req,res)=>res.redirect('/?payment_reference='+encodeURIComponent(String(req.query.reference||''))));

app.post('/api/ask',requireAuth,requireAccess,requireAI,aiLimiter,upload.single('image'),async(req,res,next)=>{try{
 const question=String(req.body.question||'').trim();if(!question&&!req.file)return res.status(400).json({error:'Write a question or attach an image.'});if(question.length>40000)return res.status(400).json({error:'Your question is longer than 40,000 characters.'});
 const content=[];if(question)content.push({type:'input_text',text:question});if(req.file){if(!req.file.mimetype.startsWith('image/'))return res.status(400).json({error:'For image questions, upload PNG, JPEG or WebP. PDFs are not yet enabled in this starter.'});content.push({type:'input_image',image_url:`data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`,detail:'high'});}
 const response=await openai.responses.create({model:process.env.OPENAI_TEXT_MODEL||'gpt-6.2-sol',instructions:'You are the Hyelakumi Z. Musa AI Research Portal research assistant. Give accurate, detailed, clearly structured answers. Distinguish established evidence from hypotheses, mention uncertainty, and never invent citations or references. When appropriate, provide an executive summary, detailed explanation, key evidence, limitations, and further research questions. Encourage verification against primary sources.',input:[{role:'user',content}],max_output_tokens:5000});
 const answer=(response.output||[]).flatMap(x=>x.content||[]).filter(x=>x.type==='output_text').map(x=>x.text).join('\n\n');res.json({answer:answer||'The model returned no text.'});
}catch(e){next(e)}});

app.post('/api/images/generate',requireAuth,requireAccess,requireAI,aiLimiter,async(req,res,next)=>{try{const prompt=String(req.body.prompt||'').trim();if(!prompt||prompt.length>4000)return res.status(400).json({error:'Enter an image description (up to 4,000 characters).'});const result=await openai.images.generate({model:process.env.OPENAI_IMAGE_MODEL||'gpt-image-2',prompt,size:'1024x1024'});const b64=result.data?.[0]?.b64_json;if(!b64)return res.status(502).json({error:'The image service did not return an image.'});res.json({image:`data:image/png;base64,${b64}`});}catch(e){next(e)}});
app.post('/api/images/edit',requireAuth,requireAccess,requireAI,aiLimiter,upload.single('image'),async(req,res,next)=>{try{const prompt=String(req.body.prompt||'').trim();if(!req.file||!req.file.mimetype.startsWith('image/'))return res.status(400).json({error:'Choose a PNG, JPEG or WebP image first.'});if(!prompt)return res.status(400).json({error:'Describe how you want the image changed.'});const {toFile}=require('openai/uploads');const file=await toFile(req.file.buffer,'upload.'+(req.file.mimetype==='image/jpeg'?'jpg':req.file.mimetype.split('/')[1]),{type:req.file.mimetype});const result=await openai.images.edit({model:process.env.OPENAI_IMAGE_MODEL||'gpt-image-2',image:file,prompt,size:'1024x1024'});const b64=result.data?.[0]?.b64_json;if(!b64)return res.status(502).json({error:'The image service did not return an edited image.'});res.json({image:`data:image/png;base64,${b64}`});}catch(e){next(e)}});
app.post('/api/transcribe',requireAuth,requireAccess,requireAI,aiLimiter,upload.single('audio'),async(req,res,next)=>{try{if(!req.file)return res.status(400).json({error:'Record or upload audio first.'});const {toFile}=require('openai/uploads');const file=await toFile(req.file.buffer,req.file.originalname||'voice.webm',{type:req.file.mimetype});const result=await openai.audio.transcriptions.create({file,model:process.env.OPENAI_TRANSCRIBE_MODEL||'gpt-transcribe'});res.json({text:result.text});}catch(e){next(e)}});
app.post('/api/speak',requireAuth,requireAccess,requireAI,aiLimiter,async(req,res,next)=>{try{const text=String(req.body.text||'').trim();if(!text||text.length>12000)return res.status(400).json({error:'Text must be between 1 and 12,000 characters.'});const speech=await openai.audio.speech.create({model:process.env.OPENAI_TTS_MODEL||'gpt-4o-mini-tts',voice:'alloy',input:text});const buffer=Buffer.from(await speech.arrayBuffer());res.set('Content-Type','audio/mpeg').send(buffer);}catch(e){next(e)}});

app.get('/',(req,res)=>res.sendFile(path.join(__dirname,'../public/index.html')));
app.get('*',(req,res)=>res.sendFile(path.join(__dirname,'../public/index.html')));
app.use((err,req,res,next)=>{console.error(err);if(res.headersSent)return next(err);const status=err instanceof multer.MulterError||/Unsupported upload type/.test(err.message)?400:500;res.status(status).json({error:process.env.NODE_ENV==='production'&&status===500?'Something went wrong. Please try again.':err.message});});
module.exports = app;
