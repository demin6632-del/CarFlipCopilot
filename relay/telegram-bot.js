const http = require("http");
const crypto = require("node:crypto");
const { Pool } = require("pg");
const https = require("https");
const sharp = require("sharp");
const { acquireTelegramPollLock, releaseTelegramPollLock } = require("./telegram-poll-lock");
const autonomousGame = require("./autonomous-game");
const { handleTelegramLinkCommand } = require("./telegram-link-command");
const { startTelegramOutboxWorker } = require("./telegram-outbox-worker");

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const API = "https://api.telegram.org/bot" + BOT_TOKEN;
const HEALTH_PORT = Number(process.env.PORT || 10000);
const keepAliveAgent = new https.Agent({keepAlive:true,maxSockets:32,maxFreeSockets:8,timeout:60000,freeSocketTimeout:15000});
let offset=0,polling=false,stopOutboxWorker=null,outboxWorkerStarted=false;
let pollStatePoolPromise=null;
const updateQueues=new Map();
const failedUpdateAttempts=new Map();
const MAX_UPDATE_RETRIES=5;
const BOT_REQUEST_TIMEOUT=10000;

function respondJson(res, status, payload) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(payload));
}
function safeSecretEqual(expected, supplied) {
  if (typeof expected !== "string" || !expected || typeof supplied !== "string") return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(supplied, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function readLimitedJson(req, maxBytes = 96 * 1024) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] || 0);
    if (declared > maxBytes) {
      req.resume();
      reject(Object.assign(new Error("PAYLOAD_TOO_LARGE"), { statusCode: 413 }));
      return;
    }
    let total = 0;
    let tooLarge = false;
    const chunks = [];
    req.on("data", chunk => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) {
        reject(Object.assign(new Error("PAYLOAD_TOO_LARGE"), { statusCode: 413 }));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("INVALID_JSON"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}
const healthServer = http.createServer(async (req,res)=>{
  if(req.url === "/" || req.url === "/health"){
    res.writeHead(200,{"content-type":"text/plain; charset=utf-8","cache-control":"no-store"});
    return res.end("CarFlipCopilot autonomous game: OK\\n");
  }
  if (req.method === "POST" && req.url === "/telegram/webhook") {
    if (process.env.TELEGRAM_WEBHOOK_MODE !== "true") return respondJson(res, 503, { error: "webhook_mode_disabled" });
    if (process.env.TELEGRAM_UPDATE_JOURNAL_ENABLED !== "true" || process.env.TELEGRAM_OUTBOX_WORKER_ENABLED !== "true" || !outboxWorkerStarted || !process.env.TELEGRAM_BOT_KEY || !BOT_TOKEN) {
      return respondJson(res, 503, { error: "webhook_delivery_not_configured" });
    }
    if (!safeSecretEqual(process.env.BACKEND_WEBHOOK_SECRET, req.headers["x-autoflip-worker-secret"])) {
      return respondJson(res, 401, { error: "unauthorized" });
    }
    let update;
    try {
      update = await readLimitedJson(req);
    } catch (error) {
      return respondJson(res, error.statusCode || 400, { error: error.message === "PAYLOAD_TOO_LARGE" ? "payload_too_large" : "invalid_json" });
    }
    if (!update || typeof update !== "object" || !Number.isSafeInteger(update.update_id) || update.update_id < 0 ||
        (!update.message?.chat?.id && !update.callback_query?.message?.chat?.id)) {
      return respondJson(res, 400, { error: "invalid_telegram_update" });
    }
    try {
      await processUpdate(update, { webhook: true, propagateErrors: true });
      return respondJson(res, 200, { ok: true, processed: true });
    } catch (error) {
      console.error("TELEGRAM WEBHOOK PROCESSING ERROR:", error?.stack || error?.message || error);
      return respondJson(res, 503, { error: "update_processing_failed" });
    }
  }
  res.writeHead(404,{"content-type":"text/plain; charset=utf-8"});
  res.end("Not found\\n");
});
healthServer.listen(HEALTH_PORT,"0.0.0.0",()=>console.log("Health server listening on port "+HEALTH_PORT));

function withTimeout(promise,ms,label){
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(label+" timeout after "+ms+"ms")),ms);})
  ]).finally(()=>clearTimeout(timer));
}
function enqueueChatUpdate(chatId,task){
  const key=String(chatId||"global");
  const previous=updateQueues.get(key)||Promise.resolve();
  const current=previous.catch(()=>{}).then(()=>Promise.resolve().then(task));
  updateQueues.set(key,current);
  return current.finally(()=>{if(updateQueues.get(key)===current)updateQueues.delete(key);});
}
process.on("unhandledRejection",e=>console.log("UNHANDLED REJECTION:",e?.stack||e?.message||e));
process.on("uncaughtException",e=>console.log("UNCAUGHT EXCEPTION:",e?.stack||e?.message||e));

function pollStateDb(){
  if(!process.env.DATABASE_URL)return null;
  if(!pollStatePoolPromise){
    const pool=new Pool({
      connectionString:process.env.DATABASE_URL,
      ssl:{rejectUnauthorized:false},
      max:2,
      connectionTimeoutMillis:5000,
      query_timeout:7000,
      statement_timeout:7000
    });
    pool.on("error",error=>{
      console.error("TELEGRAM POLL STATE POOL ERROR:",error?.message||error);
    });
    pollStatePoolPromise=Promise.resolve(pool);
  }
  return pollStatePoolPromise;
}
async function loadTelegramOffset(){
  const p=pollStateDb();
  if(!p){offset=0;return 0;}
  const pool=await p;
  await pool.query(`CREATE TABLE IF NOT EXISTS telegram_poll_state (id integer PRIMARY KEY, poll_offset bigint NOT NULL DEFAULT 0, updated_at timestamptz NOT NULL DEFAULT now())`);
  await pool.query(`INSERT INTO telegram_poll_state(id,poll_offset) VALUES(1,0) ON CONFLICT(id) DO NOTHING`);
  const r=await pool.query(`SELECT poll_offset FROM telegram_poll_state WHERE id=1`);
  offset=Number(r.rows[0]?.poll_offset||0);
  console.log("Telegram poll offset loaded:",offset);
  return offset;
}
async function saveTelegramOffset(nextOffset){
  const p=pollStateDb();
  if(!p)return;
  const pool=await p;
  await pool.query(`UPDATE telegram_poll_state SET poll_offset=$1,updated_at=now() WHERE id=1`,[String(nextOffset)]);
}

function tg(method,body){
  return new Promise((resolve,reject)=>{
    const data=JSON.stringify(body||{}),u=new URL(API+"/"+method);
    const req=https.request({hostname:u.hostname,path:u.pathname,method:"POST",agent:keepAliveAgent,headers:{"content-type":"application/json","content-length":Buffer.byteLength(data)}},res=>{
      let s="";res.on("data",c=>s+=c);res.on("end",()=>{try{const j=JSON.parse(s);if(!j.ok)return reject(new Error(j.description||"Telegram API error"));resolve(j.result);}catch(e){reject(e);}});
    });
    req.on("error",reject);req.setTimeout(BOT_REQUEST_TIMEOUT,()=>req.destroy(new Error("Telegram API timeout")));req.write(data);req.end();
  });
}
function tgLongPoll(body){
  return new Promise((resolve,reject)=>{
    const data=JSON.stringify(body||{}),u=new URL(API+"/getUpdates");
    const req=https.request({hostname:u.hostname,path:u.pathname,method:"POST",agent:keepAliveAgent,headers:{"content-type":"application/json","content-length":Buffer.byteLength(data)}},res=>{
      let s="";res.on("data",c=>s+=c);res.on("end",()=>{try{const j=JSON.parse(s);if(!j.ok)return reject(new Error(j.description||"Telegram getUpdates error"));resolve(Array.isArray(j.result)?j.result:[]);}catch(e){reject(e);}});
    });
    req.on("error",reject);req.setTimeout(30000,()=>req.destroy(new Error("Telegram getUpdates timeout")));req.write(data);req.end();
  });
}
function downloadPhoto(url,redirects=0){
  return new Promise((resolve,reject)=>{
    if(redirects>4)return reject(new Error("Photo URL redirect limit exceeded"));
    let parsed;
    try{parsed=new URL(url);}catch(e){return reject(new Error("Invalid photo URL"));}
    if(parsed.protocol!=="https:")return reject(new Error("Photo URL must use HTTPS"));
    const req=https.get(parsed,{agent:keepAliveAgent,headers:{"user-agent":"AUTOFLIP Telegram Bot/1.0","accept":"image/avif,image/webp,image/apng,image/*,*/*;q=0.8"}},res=>{
      if(res.statusCode>=300&&res.statusCode<400&&res.headers.location){
        res.resume();
        const next=new URL(res.headers.location,parsed).toString();
        return resolve(downloadPhoto(next,redirects+1));
      }
      if(res.statusCode!==200){res.resume();return reject(new Error("Photo download HTTP "+res.statusCode));}
      const type=String(res.headers["content-type"]||"").toLowerCase();
      if(!type.startsWith("image/")){res.resume();return reject(new Error("Photo URL returned non-image content: "+type));}
      const chunks=[];let size=0;const max=9*1024*1024;
      res.on("data",chunk=>{size+=chunk.length;if(size>max){req.destroy(new Error("Photo exceeds 9 MB limit"));return;}chunks.push(chunk);});
      res.on("end",()=>{if(size)resolve({buffer:Buffer.concat(chunks,size),contentType:type});else reject(new Error("Downloaded photo is empty"));});
      res.on("error",reject);
    });
    req.setTimeout(12000,()=>req.destroy(new Error("Photo download timeout")));
    req.on("error",reject);
  });
}
function tgSendPhotoUpload(chat,caption,photoUrl,replyMarkup){
  return downloadPhoto(String(photoUrl)).then(async ({buffer})=>{
    const jpeg=await sharp(buffer).rotate().jpeg({quality:86,mozjpeg:true}).toBuffer();
    return new Promise((resolve,reject)=>{
    const boundary="----AUTOFLIP"+Math.random().toString(16).slice(2);
    const fields={chat_id:String(chat),caption:String(caption||"").slice(0,1024)};
    if(replyMarkup)fields.reply_markup=JSON.stringify(replyMarkup);
    const chunks=[];
    for(const [name,value] of Object.entries(fields)){
      chunks.push(Buffer.from("--"+boundary+"\r\nContent-Disposition: form-data; name=\""+name+"\"\r\n\r\n"+value+"\r\n"));
    }
    chunks.push(Buffer.from("--"+boundary+"\r\nContent-Disposition: form-data; name=\"photo\"; filename=\"autoflip-car.jpg\"\r\nContent-Type: image/jpeg\r\n\r\n"));
    chunks.push(jpeg);
    chunks.push(Buffer.from("\r\n--"+boundary+"--\r\n"));
    const body=Buffer.concat(chunks);
    const req=https.request({hostname:"api.telegram.org",path:"/bot"+BOT_TOKEN+"/sendPhoto",method:"POST",agent:keepAliveAgent,headers:{"content-type":"multipart/form-data; boundary="+boundary,"content-length":body.length}},res=>{
      let data="";res.on("data",chunk=>data+=chunk);res.on("end",()=>{try{const json=JSON.parse(data);if(!json.ok)return reject(new Error(json.description||"Telegram sendPhoto failed"));resolve(json.result);}catch(e){reject(e);}});
    });
    req.on("error",reject);req.setTimeout(BOT_REQUEST_TIMEOUT,()=>req.destroy(new Error("Telegram photo upload timeout")));req.end(body);
    });
  });
}
async function send(chat,text,extra={}){
  if(extra?.photo_url){
    try{
      return await tgSendPhotoUpload(chat,text,extra.photo_url,extra.reply_markup);
    }catch(e){
      console.log("CAR PHOTO UPLOAD ERROR:",e?.message||e);
      return tg("sendMessage",{
        chat_id:chat,
        text:String(text||"")+"\n\n📷 Фото этой модели временно недоступно.",
        disable_web_page_preview:true,
        ...(extra.reply_markup?{reply_markup:extra.reply_markup}:{})
      });
    }
  }
  return tg("sendMessage",Object.assign({chat_id:chat,text:String(text||""),disable_web_page_preview:true},extra));
}
async function registerBotCommands(){
  const commands=[
    {command:"start",description:"Начать игру AUTOFLIP"},
    {command:"game",description:"Открыть AUTOFLIP"},
    {command:"perekup",description:"Открыть игру"},
    {command:"help",description:"Помощь и правила"},
    {command:"link",description:"Привязать игровой профиль"}
  ];
  for(let attempt=1;attempt<=5;attempt++){
    try{
      await tg("setMyName",{name:"AUTOFLIP"});
      await tg("setMyShortDescription",{short_description:"Премиальный симулятор автомобильного флипа"});
      await tg("setMyDescription",{description:"AUTOFLIP — автономный симулятор автомобильного бизнеса. Покупай автомобили, торгуйся, ремонтируй, управляй гаражом, работай с номерами и развивай свой капитал. Играть можно сразу, без подключения и без участия администратора."});
      await tg("setMyCommands",{commands,scope:{type:"all_private_chats"}});
      await tg("setChatMenuButton",{menu_button:{type:"web_app",text:"Открыть AUTOFLIP",web_app:{url:"https://autoflip-web-api-test.onrender.com/app"}}});
      console.log("Telegram profile, commands and Mini App menu button registered: AUTOFLIP");
      return true;
    }catch(e){
      console.log("COMMANDS REGISTER ERROR attempt="+attempt+":",e.message);
      // Telegram rate limits can specify a long retry_after window. Rapid retries
      // cannot help and only create more failed API requests during startup.
      if(/Too Many Requests|retry after/i.test(String(e?.message||e))){
        console.log("COMMANDS REGISTER DEFERRED: Telegram rate limit; bot polling will continue.");
        return false;
      }
      if(attempt<5)await new Promise(r=>setTimeout(r,attempt*1000));
    }
  }
  return false;
}
async function handleMessage(m, updateContext){
  const chat=m?.chat?.id;if(chat==null)return;
  const text=String(m.text||"").trim();
  const command=text.split(/\s/,1)[0].split("@")[0].toLowerCase();
  const controlActions={"🚗 Рынок":"market","🌐 Общий рынок":"pmarket","🚘 Мои объявления":"pmarket_mine","🏠 Гараж":"garage","📅 Сегодня":"day","📋 Контракты":"contracts","🔢 Номера":"plates","📊 Статистика":"stats","🏦 Банк":"finance","🏆 Рейтинг игроков":"leaderboard","📦 Контейнеры":"containers","⚔️ Сражения":"battle","🏁 Уличные дуэли":"duel","🏆 Чемпионат":"championship","🏠 Главное меню":"home","⬅️ В меню":"home"};
  if(controlActions[text]) return autonomousGame.handleCallback(chat,"ag:"+controlActions[text],m.from?.first_name||"Перекуп",(c,t,extra)=>send(c,t,extra),()=>Promise.resolve(),undefined,updateContext);
  if(command==="/help") {
    const helpText="🧭 AUTOFLIP — ПОМОЩЬ\n\n/start — начать\n/game — открыть игру\n/perekup — открыть игру\n/link КОД — привязать профиль\n/help — эта помощь\n\nИспользуй кнопки внутри игры.";
    const helpMarkup={inline_keyboard:[[{text:"🎮 Открыть AUTOFLIP",callback_data:"ag:home"}]]};
    if(updateContext && process.env.TELEGRAM_OUTBOX_WORKER_ENABLED==="true"){
      const delivery=await autonomousGame.enqueueUpdateMessages(chat,updateContext,[{
        messageKey:"help-response",
        payload:{text:helpText,extra:{reply_markup:helpMarkup}}
      }]);
      if(delivery.queued || delivery.duplicate) return true;
    }
    return send(chat,helpText,{reply_markup:helpMarkup});
  }
  if(command==="/link"){
    const poolPromise=pollStateDb();
    if(!poolPromise){
      return send(chat,"⚠️ Сервис привязки временно недоступен. Попробуй позже.");
    }
    const pool=await poolPromise;
    return handleTelegramLinkCommand(m,{
      pool,
      send,
      updateContext,
      enqueueUpdateMessages:autonomousGame.enqueueUpdateMessages,
      onError:error=>console.error("TELEGRAM ACCOUNT LINK ERROR:",error?.message||error)
    });
  }
  if(command==="/start"||command==="/game"||command==="/perekup"){
    const replyKeyboard={
      keyboard:[
        [{text:"🎮 Открыть AUTOFLIP",web_app:{url:"https://autoflip-web-api-test.onrender.com/app"}}],
        [{text:"🚗 Рынок"},{text:"🌐 Общий рынок"}],
        [{text:"🚘 Мои объявления"}],
        [{text:"🏠 Гараж"}],
        [{text:"📅 Сегодня"},{text:"📋 Контракты"}],
        [{text:"🔢 Номера"},{text:"📊 Статистика"}],
        [{text:"🏦 Банк"},{text:"🏆 Рейтинг игроков"}],
        [{text:"📦 Контейнеры"}],
        [{text:"⚔️ Сражения"}],
        [{text:"🏁 Уличные дуэли"}],
        [{text:"🏆 Чемпионат"}],
        [{text:"🏠 Главное меню"}]
      ],
      resize_keyboard:true,
      is_persistent:true
    };
    return autonomousGame.open(
      chat,m.from?.first_name||"Перекуп",
      (c,t,extra)=>send(c,t,extra),
      updateContext,replyKeyboard
    );
  }
  return autonomousGame.handleText(chat,text,m.from?.first_name||"Перекуп",(c,t,extra)=>send(c,t,extra),updateContext);
}
async function handleCallback(q, acknowledged=false, updateContext){
  const chat=q?.message?.chat?.id,data=String(q?.data||"");if(chat==null)return;
  if(!acknowledged){try{await tg("answerCallbackQuery",{callback_query_id:q.id});}catch{}}
  if(!data.startsWith("ag:"))return;
  return autonomousGame.handleCallback(chat,data,q.from?.first_name||"Перекуп",(c,t,extra)=>send(c,t,extra),()=>Promise.resolve(),q.id,updateContext);
}
async function processUpdate(update, options = {}){
  if(!update||typeof update!=="object")return false;
  // Сразу убираем индикатор ожидания Telegram, не дожидаясь очереди чата/БД.
  if(update.callback_query?.id){
    try{await tg("answerCallbackQuery",{callback_query_id:update.callback_query.id});}
    catch(e){console.log("CALLBACK ACK WARNING:",e?.message||e);}
  }
  const chat=update.callback_query?.message?.chat?.id??update.message?.chat?.id??"global";
  let updateContext;
  if (process.env.TELEGRAM_UPDATE_JOURNAL_ENABLED === "true") {
    if (!process.env.TELEGRAM_BOT_KEY) throw new Error("TELEGRAM_BOT_KEY is required when update journaling is enabled");
    if (!Number.isSafeInteger(update.update_id) || update.update_id < 0) throw new Error("Invalid Telegram update_id");
    updateContext = {
      botKey: process.env.TELEGRAM_BOT_KEY,
      updateId: update.update_id,
      updateKind: update.callback_query ? "callback_query" : "message"
    };
  }
  return enqueueChatUpdate(chat,async()=>{
    try{
      if(update.callback_query)await handleCallback(update.callback_query,true,updateContext);
      else if(update.message)await handleMessage(update.message,updateContext);
      if(update.update_id!=null && !options.webhook){
        const next=Math.max(offset,Number(update.update_id)+1);
        offset=next;
        await saveTelegramOffset(next);
      }
      return true;
    }catch(e){
      console.log("UPDATE HANDLER ERROR:",e?.stack||e?.message||e);
      if (options.propagateErrors) throw e;
      if(chat!=="global"){
        try{await send(chat,"⚠️ Ошибка обработки. Повторяю попытку автоматически.");}
        catch(sendError){console.log("ERROR MESSAGE FAILED:",sendError?.message||sendError);}
      }
      if(update.update_id!=null){
        const key=String(update.update_id);
        const attempts=(failedUpdateAttempts.get(key)||0)+1;
        failedUpdateAttempts.set(key,attempts);
        if(attempts>=MAX_UPDATE_RETRIES){
          const next=Math.max(offset,Number(update.update_id)+1);
          offset=next;
          failedUpdateAttempts.delete(key);
          await saveTelegramOffset(next);
          console.log("UPDATE SKIPPED AFTER RETRIES:",update.update_id);
        }else{
          console.log("UPDATE WILL RETRY:",update.update_id,"attempt",attempts+"/"+MAX_UPDATE_RETRIES);
        }
      }
    }
  });
}
async function setupTelegramDelivery(){
  if(!BOT_TOKEN){console.log("Telegram bot disabled: TELEGRAM_BOT_TOKEN missing");return false;}
  try{
    try{await tg("deleteWebhook",{drop_pending_updates:false});}catch(e){console.log("Telegram webhook cleanup warning:",e.message);}
    const info=await tg("getWebhookInfo",{});
    console.log("Telegram delivery mode: polling; webhook:",String(info?.url||"none"),"pending:",info?.pending_update_count??0);
    return true;
  }catch(e){console.log("Telegram delivery setup error:",e.stack||e.message||e);return false;}
}
async function pollBotUpdates(){
  if(!BOT_TOKEN)return false;
  const lock=await acquireTelegramPollLock();
  if(!lock){
    console.log("Telegram delivery passive; another instance owns polling. Will retry.");
    return false;
  }
  try{
    const ready=await setupTelegramDelivery();
    if(!ready){
      console.log("Telegram delivery setup failed; releasing poll lock.");
      return false;
    }
    await registerBotCommands();
    await loadTelegramOffset();
    while(polling){
      try{
        const updates=await tgLongPoll({offset,timeout:20,limit:100,allowed_updates:["message","callback_query"]});
        for(const update of updates){try{await processUpdate(update);}catch(e){console.log("POLL UPDATE ERROR:",e?.stack||e?.message||e);}}
      }catch(e){
        if(!polling)break;
        const msg=String(e.message||e);console.log("TELEGRAM POLLING ERROR:",msg);
        if(/Conflict: terminated by other getUpdates request/i.test(msg)){await new Promise(r=>setTimeout(r,5000));continue;}
        await new Promise(r=>setTimeout(r,1500));
      }
    }
  }finally{await releaseTelegramPollLock();}
  return true;
}
async function loop(){
  if(!BOT_TOKEN||polling)return;
  polling=true;
  console.log("Telegram delivery starting; waiting for poll lock.");
  try{
    const started=await pollBotUpdates();
    if(!started) console.log("Telegram delivery is passive; no polling lock owned.");

  }catch(e){
    console.log("TELEGRAM POLLING FATAL:",e?.stack||e?.message||e);
  }finally{
    polling=false;
    setTimeout(loop,3000);
  }
}
async function gracefulShutdown(signal){
  console.log("RENDER SHUTDOWN:",signal);polling=false;
  if(stopOutboxWorker){try{stopOutboxWorker();}catch(e){}stopOutboxWorker=null;}
  outboxWorkerStarted=false;
  try{healthServer.close();}catch(e){}
  try{await releaseTelegramPollLock();}catch(e){}
  process.exit(0);
}
process.once("SIGTERM",()=>gracefulShutdown("SIGTERM"));
process.once("SIGINT",()=>gracefulShutdown("SIGINT"));
console.log("CarFlipCopilot mode: AUTONOMOUS GAME ONLY");
autonomousGame.init().then(async ok=>{
  console.log("Autonomous game DB:",ok?"ready":"DATABASE_URL missing");
  if(process.env.TELEGRAM_OUTBOX_WORKER_ENABLED==="true"){
    if(process.env.TELEGRAM_UPDATE_JOURNAL_ENABLED!=="true"||!process.env.TELEGRAM_BOT_KEY||!BOT_TOKEN){
      console.error("Telegram Outbox worker NOT started: enable update journal and configure bot credentials first.");
      return;
    }
    const poolPromise=pollStateDb();
    if(!poolPromise){console.error("Telegram Outbox worker NOT started: DATABASE_URL missing.");return;}
    const pool=await poolPromise;
    stopOutboxWorker=startTelegramOutboxWorker({
      pool,
      botKey:process.env.TELEGRAM_BOT_KEY,
      sendTelegram:send,
      intervalMs:Number(process.env.TELEGRAM_OUTBOX_POLL_MS||3000),
      limit:10,
      leaseSeconds:120,
      onError:(error,row)=>console.error("TELEGRAM OUTBOX DELIVERY ERROR:",row?.id||"worker",error?.message||error)
    });
    outboxWorkerStarted=true;
    console.log("Telegram Outbox sender started (opt-in; leased at-least-once delivery).");
  }
}).catch(e=>console.log("Autonomous game DB init:",e.message));
if (process.env.TELEGRAM_WEBHOOK_MODE === "true") {
  if (process.env.TELEGRAM_UPDATE_JOURNAL_ENABLED !== "true" || process.env.TELEGRAM_OUTBOX_WORKER_ENABLED !== "true" || !process.env.TELEGRAM_BOT_KEY || !process.env.BACKEND_WEBHOOK_SECRET || !BOT_TOKEN) {
    console.error("Telegram webhook mode requested but required secrets/journaling config is missing; polling remains disabled.");
  } else {
    console.log("Telegram delivery mode: authenticated backend webhook; polling disabled.");
  }
} else {
  loop();
}

