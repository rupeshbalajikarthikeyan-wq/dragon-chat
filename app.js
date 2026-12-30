/* Infinity Chatting — Powered by Dragon AI (v5: synced across every device)
   Persistent encrypted room state is stored as retained MQTT messages on the
   public relay, so the same name + password restores all chats, profile, groups,
   contacts and small files on ANY browser/device. No Node.js, no custom server. */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const BROKER = "wss://broker.hivemq.com:8884/mqtt";
  const CLIENT_PREFIX = "infinity-v5-";
  const MASTER_CODE = "rupeshbalaji 2400";
  const STANDARD_CODE = "232722";
  const AI_NAME = "Dragon AI";
  const AI_KEY = "__ai__";
  const CHUNK_SIZE = 64 * 1024;
  const SHARD_PLAIN = 100 * 1024;
  const MAX_FILE_BYTES = 25 * 1024 * 1024 * 1024;
  const RETAIN_FILE_LIMIT = 512 * 1024;
  const MEMORY_FILE_LIMIT = 200 * 1024 * 1024;
  const AVATARS = ["ball-dragon.png", "ball-top.png", "dragon.jpg"];
  const ROOM_PASS_KEY = "ic_v5_room_pass";
  const SESSION_KEY = "ic_v5_session";
  const MIGRATE_KEY = "ic_v5_migrated";

  let me = "", room = "", selected = "", chatKind = "dm"; // dm | group | ai
  let client = null, loginClient = null, connected = false, cryptoKey = null;
  let sessionHash = "";
  let peers = new Map();       // nameLower -> {name, at}
  let transfers = new Map();   // transferId -> state
  let retainedFiles = new Map(); // transferId -> {meta, parts:Map}
  let replyTo = null;
  let loginDebounce = null;
  let buckets = new Map();     // version -> {total, parts:Map, ts}
  let loginBuckets = new Map();
  let loginState = null;
  let loginRoom = "";
  let loadedVersion = 0;
  let shardCount = 0;
  let dirty = false, saving = false, saveQueued = false, saveTimer = null;

  // Shared state (persisted on the relay for everyone in this room)
  let shared = blankState();
  let messageStore = [], contacts = new Set(), groups = [], unread = {};

  function blankState(){return {v:0,updatedAt:"",profiles:{},contacts:{},groups:[],messages:[],unread:{}}}
  const lower = s => String(s || "").toLowerCase();
  const trim = s => String(s || "").trim();
  const isValidName = s => /^[\p{L}\p{N} _.-]{2,24}$/u.test(s);
  const isValidRoom = s => /^[\p{L}\p{N} _.-]{2,32}$/u.test(s);
  const isMaster = v => lower(trim(v)) === lower(MASTER_CODE);
  const isMasterOrStandard = v => isMaster(v) || trim(v) === STANDARD_CODE;
  const nowIso = () => new Date().toISOString();
  const uid = (p) => p + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
  const esc = s => String(s || "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  function hash32(s){let h=2166136261;for(let i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619)}return (h>>>0).toString(36)}
  function slug(s){
    const raw=String(s||"");
    const clean=raw.normalize("NFKD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/-+/g,"-").slice(0,28).replace(/^-|-$/g,"");
    return (clean||"x")+"-"+hash32(raw).slice(0,6);
  }
  function fmtSize(b){const n=Number(b)||0;if(n<1024)return n+" B";if(n<1048576)return (n/1024).toFixed(1)+" KB";if(n<1073741824)return (n/1048576).toFixed(1)+" MB";return (n/1073741824).toFixed(2)+" GB"}
  function timeLabel(iso){const d=new Date(iso||Date.now());return isNaN(d.getTime())?"":d.toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"})}
  function shortTime(iso){const d=new Date(iso||Date.now());if(isNaN(d.getTime()))return "";const t=d.toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"});const today=new Date().toDateString()===d.toDateString();return today?t:d.toLocaleDateString([],{day:"2-digit",month:"2-digit"})}
  function getLS(k,def){try{const v=localStorage.getItem(k);return v==null?def:JSON.parse(v)}catch{return def}}
  function setLS(k,v){try{localStorage.setItem(k,JSON.stringify(v))}catch{}}
  function setSession(v){try{v?sessionStorage.setItem(SESSION_KEY,JSON.stringify(v)):sessionStorage.removeItem(SESSION_KEY)}catch{}}
  function getSession(){try{return JSON.parse(sessionStorage.getItem(SESSION_KEY)||"null")}catch{return null}}
  function roomPassword(){try{return localStorage.getItem(ROOM_PASS_KEY)||""}catch{return ""}}
  function storeTopic(r){return "infinitychat/v5/"+slug(r||room)+"/store/"}
  function liveTopic(r){return "infinitychat/v5/"+slug(r||room)+"/live"}
  function fileTopic(r){return "infinitychat/v5/"+slug(r||room)+"/files/"}
  function status(text,kind){
    const el=$("statusText");if(el){el.textContent=text;el.className="status-text "+(kind||"")}
    const d=$("statusDot");if(d)d.className="status-dot "+(kind||"");
  }

  // ---------- crypto ----------
  function toB64(bytes){let s="";const a=bytes instanceof Uint8Array?bytes:new Uint8Array(bytes);for(let i=0;i<a.length;i++)s+=String.fromCharCode(a[i]);return btoa(s)}
  function fromB64(b64){const s=atob(b64),a=new Uint8Array(s.length);for(let i=0;i<s.length;i++)a[i]=s.charCodeAt(i);return a}
  async function deriveKey(pass,r){
    const m=await crypto.subtle.importKey("raw",new TextEncoder().encode((r||room)+"|"+pass),"PBKDF2",false,["deriveKey"]);
    return crypto.subtle.deriveKey({name:"PBKDF2",salt:new TextEncoder().encode("infinity-chatting-v5"),iterations:100000,hash:"SHA-256"},m,{name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  }
  async function passHash(name,pass){
    const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode("ic-v5-pass|"+lower(trim(name))+"|"+pass));
    return toB64(new Uint8Array(bytes));
  }
  async function encWith(key,data){const iv=crypto.getRandomValues(new Uint8Array(12));const e=await crypto.subtle.encrypt({name:"AES-GCM",iv},key,data);return {iv:toB64(iv),data:toB64(new Uint8Array(e))}}
  async function decWith(key,p){if(!p||!p.iv||!p.data)return null;try{return new Uint8Array(await crypto.subtle.decrypt({name:"AES-GCM",iv:fromB64(p.iv)},key,fromB64(p.data)))}catch{return null}}
  async function encText(text){return encWith(cryptoKey,new TextEncoder().encode(text))}
  async function decText(p){const b=await decWith(cryptoKey,p);return b==null?null:new TextDecoder().decode(b)}

  // ---------- shared state helpers ----------
  function applyState(){
    if(!Array.isArray(shared.messages))shared.messages=messageStore;
    messageStore=shared.messages;
    if(!Array.isArray(shared.groups))shared.groups=groups;
    if(!shared.profiles||typeof shared.profiles!=="object")shared.profiles={};
    if(!shared.contacts||typeof shared.contacts!=="object")shared.contacts={};
    if(!shared.unread||typeof shared.unread!=="object")shared.unread={};
    groups=shared.groups;
    unread=shared.unread[slug(me)]||{};
    shared.unread[slug(me)]=unread;
    const cs=new Set(Array.isArray(shared.contacts[slug(me)])?shared.contacts[slug(me)]:[]);
    for(const m of messageStore){
      if(m.deleted==="everyone")continue;
      if(m.group){const g=groupOf(m.group);if(g)g.members.forEach(x=>{if(lower(x)!==lower(me))cs.add(x)})}
      else{
        const other=lower(m.sender)===lower(me)?m.recipient:m.sender;
        if(other&&lower(other)!==lower(me)&&other!==AI_NAME)cs.add(other);
      }
    }
    contacts=cs;
    shared.contacts[slug(me)]=[...contacts];
    renderChatList();
    if(selected)renderMessages();
  }
  function markDirty(){dirty=true;scheduleSave()}
  function syncLocals(){
    shared.messages=messageStore;shared.groups=groups;shared.unread[slug(me)]=unread;
    shared.contacts[slug(me)]=[...contacts];
  }
  function scheduleSave(){if(!me)return;clearTimeout(saveTimer);saveTimer=setTimeout(()=>persistState(),500)}
  async function persistState(){
    if(!client||!connected||!cryptoKey||!me)return;
    if(saving){saveQueued=true;return}
    saving=true;
    try{
      do{
        saveQueued=false;
        syncLocals();
        shared.v=Math.max(shared.v,Date.now())+1;
        shared.updatedAt=nowIso();
        const raw=JSON.stringify(shared);
        const chunks=[];
        for(let i=0;i<raw.length;i+=SHARD_PLAIN)chunks.push(raw.slice(i,i+SHARD_PLAIN));
        if(!chunks.length)chunks.push(raw);
        const total=chunks.length;
        for(let i=0;i<total;i++){
          const enc=await encWith(cryptoKey,new TextEncoder().encode(chunks[i]));
          if(!await publishQos({i,total,v:shared.v,enc},storeTopic()+i,0,true))return;
        }
        for(let i=total;i<shardCount;i++)await publishRaw("",storeTopic()+i,0,true);
        shardCount=total;dirty=false;loadedVersion=Math.max(loadedVersion,shared.v);
      }while(saveQueued);
      status("Online · Room: "+room+" · Synced ✓","ok");
    }catch{status("Sync retrying…","warn")}
    finally{saving=false}
  }
  function publishRaw(payload,t,qos,retain){
    return new Promise(res=>{
      if(!client||!client.connected)return res(false);
      let done=false;
      const finish=v=>{if(!done){done=true;clearTimeout(timer);res(v)}};
      const timer=setTimeout(()=>finish(false),8000);
      try{client.publish(t,payload,{qos:qos||0,retain:!!retain},err=>finish(!err))}catch{finish(false)}
    });
  }
  function publishQos(obj,t,qos,retain){return publishRaw(JSON.stringify(obj),t,qos,retain)}
  function publishLive(obj){return publishRaw(JSON.stringify(obj),liveTopic(),0,false)}
  function mergeState(remote){
    if(!remote||typeof remote!=="object")return false;
    let changed=false;
    // profiles: newer updatedAt wins
    for(const [k,p] of Object.entries(remote.profiles||{})){
      const cur=shared.profiles[k];
      if(!cur||String(p.updatedAt||"")>String(cur.updatedAt||"")){shared.profiles[k]=p;changed=true}
    }
    // groups: newer updatedAt wins
    for(const g of (remote.groups||[])){
      const idx=groups.findIndex(x=>x.id===g.id);
      if(idx<0){groups.push(g);changed=true}
      else if(String(g.updatedAt||"")>String(groups[idx].updatedAt||"")){groups[idx]=g;changed=true}
    }
    // messages: union by id; delete markers never undone
    const byId=new Map(messageStore.map(m=>[m.id,m]));
    for(const m of (remote.messages||[])){
      if(!m||!m.id)continue;
      const cur=byId.get(m.id);
      if(!cur){byId.set(m.id,m);changed=true}
      else if((m.deleted==="everyone"&&cur.deleted!=="everyone")||String(m.updatedAt||"")>String(cur.updatedAt||"")){
        byId.set(m.id,m);changed=true;
      }
    }
    if(byId.size!==messageStore.length)changed=true;
    messageStore=[...byId.values()].sort((a,b)=>String(a.created_at||"").localeCompare(String(b.created_at||""))||String(a.id).localeCompare(String(b.id)));
    shared.messages=messageStore;
    shared.groups=groups;
    // per-name contacts & unread
    for(const [k,v] of Object.entries(remote.contacts||{})){
      const cur=shared.contacts[k];
      if(!cur||JSON.stringify(cur)!==JSON.stringify(v)){shared.contacts[k]=v;changed=true}
    }
    for(const [k,v] of Object.entries(remote.unread||{})){
      const cur=shared.unread[k];
      if(!cur||JSON.stringify(cur)!==JSON.stringify(v)){shared.unread[k]=v;changed=true}
    }
    // If local holds newer items that the remote snapshot lacks, republish the union
    const rp=remote.profiles||{},rg=remote.groups||[],rm=new Set((remote.messages||[]).map(m=>m.id));
    let localAdvance=false;
    for(const [k,p] of Object.entries(shared.profiles||{}))if(!rp[k]||String(p.updatedAt||"")>String(rp[k].updatedAt||""))localAdvance=true;
    for(const g of groups){const o=rg.find(x=>x.id===g.id);if(!o||String(g.updatedAt||"")>String(o.updatedAt||""))localAdvance=true}
    for(const m of messageStore)if(!rm.has(m.id))localAdvance=true;
    return changed||localAdvance;
  }
  function profileOf(name){return shared.profiles[slug(name)]||null}
  function saveProfile(name,patch){
    const k=slug(name),cur=shared.profiles[k]||{};
    shared.profiles[k]=Object.assign({name,passHash:"",avatar:"./ball-dragon.png",about:"Hey! I'm on Infinity Chatting."},cur,patch,{name,updatedAt:nowIso()});
    markDirty();return shared.profiles[k];
  }
  function avatarSrc(name){
    if(name===AI_NAME)return "./dragon.jpg";
    const p=profileOf(name);
    return (p&&p.avatar)||"./ball-dragon.png";
  }
  function groupOf(id){return groups.find(g=>g.id===id)||null}
  function isMember(g,name){return !!(g&&g.members.some(m=>lower(m)===lower(name||me)))}
  function isOnline(name){const p=peers.get(lower(name));return !!(p&&Date.now()-p.at<45000)}
  function publishGroupChange(g){g.updatedAt=nowIso();markDirty();publishLive({type:"group",group:g})}

  // ---------- retained store reader ----------
  async function consumeBucket(v,b,mq,key,onState,roomSlug){
    if(!b||b.parts.size<b.total)return null;
    let raw="";
    for(let i=0;i<b.total;i++){
      const enc=b.parts.get(i);if(!enc)return null;
      const bytes=await decWith(key,enc);if(!bytes)return null;
      raw+=new TextDecoder().decode(bytes);
    }
    let obj;try{obj=JSON.parse(raw)}catch{return null}
    if(!obj||typeof obj!=="object"||!Array.isArray(obj.messages))return null;
    onState(obj,v,b.total);
    return obj;
  }
  function handleStoreMessage(topicName,payload,bucketMap,mq,key,onState,roomSlug){
    if(!payload||!payload.length)return;
    let pk;try{pk=JSON.parse(payload.toString())}catch{return}
    if(!pk||typeof pk.v!=="number"||!pk.enc)return;
    const v=pk.v,b=bucketMap.get(v)||{total:Math.max(1,pk.total||1),parts:new Map(),ts:Date.now()};
    b.total=Math.max(b.total,Math.max(1,pk.total||1));
    b.parts.set(Number(pk.i)||0,pk.enc);
    bucketMap.set(v,b);
    if(b.parts.size>=b.total){
      bucketMap.delete(v);
      consumeBucket(v,b,mq,key,onState,roomSlug).catch(()=>{});
    }
    // prune old incomplete buckets
    for(const [vv,bb] of bucketMap)if(vv<v-2||(Date.now()-bb.ts)>60000)bucketMap.delete(vv);
  }

  // ---------- MQTT connection ----------
  function mqttConnect(prefix){
    if(typeof mqtt==="undefined")return null;
    return mqtt.connect(BROKER,{clientId:CLIENT_PREFIX+prefix+"-"+Math.random().toString(36).slice(2,10),
      clean:true,keepalive:25,reconnectPeriod:3000,connectTimeout:15000,protocolVersion:4});
  }
  function waitFor(predicate,ms){
    return new Promise(res=>{
      if(predicate())return res(true);
      const t=Date.now(),i=setInterval(()=>{if(predicate()){clearInterval(i);res(true)}else if(Date.now()-t>ms){clearInterval(i);res(false)}},100);
    });
  }
  async function enterApp(name,r,roomKey,expectedHash,seed){
    me=name;room=r;
    try{localStorage.setItem(ROOM_PASS_KEY,roomKey)}catch{}
    cryptoKey=await deriveKey(roomKey,r);
    buckets.clear();loadedVersion=0;shardCount=0;dirty=false;peers.clear();transfers.clear();retainedFiles.clear();
    if(seed&&seed.v){shared=seed;loadedVersion=seed.v;foundState=true;applyState();}
    status("Loading synced chats…","warn");
    const c=mqttConnect("app");client=c;connected=false;
    c.on("connect",async()=>{
      connected=true;
      const t=storeTopic(),f=fileTopic(),lt=liveTopic();
      c.subscribe([t+"#",f+"#",lt],{qos:0},async err=>{
        if(err){status("Could not join room. Retrying…","bad");return}
        try{
        await waitFor(()=>loadedVersion>0,seed?1200:5000);
        if(!loadedVersion){ // retry subscription once before treating the room as brand new
          c.subscribe([t+"#",f+"#",lt],{qos:0},()=>{});
          await waitFor(()=>loadedVersion>0,4500);
        }
        let needInitSave=false;
        if(!foundState){ // first person in this room: create the shared store
          shared=blankState();
          shared.profiles[slug(me)]={name:me,passHash:expectedHash,avatar:"./ball-dragon.png",about:"Hey! I'm on Infinity Chatting.",updatedAt:nowIso()};
          messageStore=[];contacts=new Set();groups=[];unread={};
          migrateLegacy(expectedHash);
          syncLocals();
          dirty=true;needInitSave=true;
        }
        const prof=profileOf(me);
        if(expectedHash&&prof&&prof.passHash&&prof.passHash!==expectedHash){
          // Password was changed on another device — require the current password
          try{c.end(true)}catch{}
          client=null;connected=false;me="";
          $("loginError").textContent="This name's password changed on another device. Enter the current password, or reset it with the master code.";
          loginView();return;
        }
        if(!prof||!prof.passHash){
          saveProfile(me,{passHash:expectedHash||await passHash(me,sessionHash||"")});
          dirty=true;needInitSave=true;
        }
        applyState();
        if(needInitSave||dirty)await persistState();
        setSession({me,room,hash:prof?prof.passHash:expectedHash});
        appView();
        sayHello();
        status("Online · Room: "+room+" · Synced ✓","ok");
        }catch(e){status("Sync error: "+(e.message||"retrying"),"bad")}
      });
    });
    c.on("message",(t,payload)=>{
      if(t.startsWith(fileTopic())){handleFileStoreMessage(t,payload);return}
      if(t===liveTopic()){try{handlePacket(JSON.parse(payload.toString()))}catch{};return}
      if(t.startsWith(storeTopic())){
        handleStoreMessage(t,payload,buckets,c,cryptoKey,(obj,v,total)=>{
          foundState=true;
          loadedVersion=Math.max(loadedVersion,v);
          shardCount=Math.max(shardCount,total);
          const changed=mergeState(obj);
          if(!dirty)shared.v=Math.max(shared.v,v);
          applyState();
          hydrateRetainedFiles();
          if(changed)scheduleSave(); // re-publish union so a stale snapshot never regresses the room
        },room);
      }
    });
    c.on("reconnect",()=>{connected=false;status("Reconnecting…","warn")});
    c.on("offline",()=>{connected=false;status("Disconnected. Retrying…","warn")});
    c.on("error",()=>{status("Connection problem. Retrying…","warn")});
  }
  let foundState=false;
  function sayHello(){publishLive({type:"hello",name:me,at:Date.now(),v:shared.v})}
  function migrateLegacy(expectedHash){
    try{
      const flag=getLS(MIGRATE_KEY+"_"+slug(me),false);
      if(flag)return;
      const oldMsgs=getLS("ic_v4_chats_"+slug(me),[]);
      const oldGroups=getLS("ic_v4_groups_"+slug(me),[]);
      const oldContacts=getLS("ic_v4_contacts_"+slug(me),[]);
      const oldProf=getLS("ic_v4_profiles",{})[slug(me)];
      if(Array.isArray(oldMsgs)&&oldMsgs.length)messageStore.push(...oldMsgs);
      if(Array.isArray(oldGroups)&&oldGroups.length)groups.push(...oldGroups);
      if(Array.isArray(oldContacts))contacts=new Set(oldContacts);
      if(oldProf&&oldProf.about)shared.profiles[slug(me)].about=oldProf.about;
      setLS(MIGRATE_KEY+"_"+slug(me),true);
    }catch{}
  }
  function startLoginListener(){
    stopLoginListener();
    if(typeof mqtt==="undefined")return;
    const r=trim($("roomCode").value),p=trim($("roomKey").value);
    if(!r||!p)return;
    const c=mqttConnect("login");loginClient=c;loginState=null;loginBuckets.clear();loginRoom=r;
    c.on("connect",async()=>{
      const key=await deriveKey(p,r);
      if(loginClient!==c){c.end(true);return}
      const t=storeTopic(r),lt=liveTopic(r);
      c.on("message",async(topicName,payload)=>{
        if(topicName===lt){
          try{
            const pk=JSON.parse(payload.toString());
            if(pk.type!=="room-key-change")return;
            const bytes=await decWith(key,pk.encOld);if(!bytes)return;
            const info=JSON.parse(new TextDecoder().decode(bytes));
            if(info&&info.newKey&&info.newKey!==roomPassword()){
              $("roomKey").value=info.newKey;
              $("masterResult").textContent="Room key updated by master. Use the new key to enter.";
              $("loginError").textContent="Room key changed. Updated automatically.";
              stopLoginListener();
            }
          }catch{}
          return;
        }
        if(topicName.startsWith(t)){
          handleStoreMessage(topicName,payload,loginBuckets,c,key,(obj)=>{
            loginState=obj;
            if(!isMasterOrStandard($("masterCode").value))$("masterResult").textContent="Synced room account data loaded. Enter your name and password.";
          },r);
        }
      });
      c.subscribe([t+"#",lt],{qos:0},()=>{});
    });
    c.on("error",()=>{});
  }
  function stopLoginListener(){if(loginClient){try{loginClient.end(true)}catch{}loginClient=null;loginBuckets.clear();loginState=null;loginRoom=""}}

  // ---------- chat list & rendering ----------
  function allChats(){
    const out=new Map();
    function add(key,label,avatar,kind,extra){if(!out.has(key))out.set(key,Object.assign({key,label,avatar,kind},extra||{}))}
    add(AI_KEY,AI_NAME,"./dragon.jpg","ai");
    for(const n of contacts)add("dm:"+lower(n),n,avatarSrc(n),"dm",{peer:n});
    for(const g of groups)add("grp:"+g.id,g.name,g.avatar||"./ball-top.png","group",{group:g});
    for(const v of peers.values())add("dm:"+lower(v.name),v.name,avatarSrc(v.name),"dm",{peer:v.name});
    for(const m of messageStore){
      if(m.deleted==="everyone")continue;
      const other=lower(m.sender)===lower(me)?m.recipient:m.sender;
      if(m.group){const g=groupOf(m.group);if(g)add("grp:"+g.id,g.name,g.avatar||"./ball-top.png","group",{group:g})}
      else if(other&&lower(other)!==lower(me)&&lower(other)!==lower(AI_NAME))add("dm:"+lower(other),other,avatarSrc(other),"dm",{peer:other});
    }
    return [...out.values()];
  }
  function messagesOf(key){
    return messageStore.filter(m=>{
      if(m.deletedFor&&m.deletedFor.includes(lower(me)))return false;
      const mk=m.group?"grp:"+m.group:(lower(m.sender)===lower(AI_NAME)||lower(m.recipient)===lower(AI_NAME)?AI_KEY:"dm:"+lower(lower(m.sender)===lower(me)?m.recipient:m.sender));
      return mk===key;
    }).sort((a,b)=>String(a.created_at||"").localeCompare(String(b.created_at||""))||String(a.id).localeCompare(String(b.id)));
  }
  function lastOf(key){const a=messagesOf(key);return a.length?a[a.length-1]:null}
  function previewOf(m){
    if(!m)return "No messages yet";
    if(m.deleted==="everyone")return "🚫 This message was deleted";
    if(m.type==="file")return "📎 "+m.filename;
    return (m.sender===me?"You: ":m.group?m.sender+": ":"")+String(m.body||"").slice(0,60);
  }
  function renderChatList(){
    const root=$("chatList");if(!root||!me)return;
    const q=trim($("search").value).toLowerCase();
    const list=allChats().filter(c=>!q||c.label.toLowerCase().includes(q)||previewOf(lastOf(c.key)).toLowerCase().includes(q))
      .sort((a,b)=>new Date((lastOf(b.key)||{}).created_at||0)-new Date((lastOf(a.key)||{}).created_at||0)||a.label.localeCompare(b.label));
    root.innerHTML="";
    if(!list.length){const p=document.createElement("div");p.className="no-people";p.style.cssText="padding:18px;color:var(--muted);font-size:12px";p.textContent="No chats yet. Tap ＋ Chat, ＋ Group, or ✨ AI.";root.append(p);return}
    for(const c of list){
      const last=lastOf(c.key),un=unread[c.key]||0;
      const row=document.createElement("div");
      row.className="chat-item"+(c.key===selected?" active":"");
      row.innerHTML='<div class="ci-avatar"><img src="'+esc(c.avatar)+'" alt="">'+(c.kind==="dm"&&c.peer&&isOnline(c.peer)?'<span class="presence-dot"></span>':"")+'</div>'+
        '<div class="ci-body"><div class="ci-top"><span class="ci-name">'+esc(c.label)+'</span><span class="ci-time">'+esc(shortTime(last&&last.created_at))+'</span></div>'+
        '<div class="ci-bottom"><span class="ci-preview">'+esc(previewOf(last))+'</span>'+(un?'<span class="unread-badge">'+un+'</span>':"")+'</div></div>';
      row.addEventListener("click",()=>openChat(c.key));
      root.append(row);
    }
  }
  function openChat(key){
    selected=key;
    const c=allChats().find(x=>x.key===key);
    chatKind=c?c.kind:"dm";
    if(chatKind==="dm"&&c.peer){contacts.add(c.peer);shared.contacts[slug(me)]=[...contacts]}
    unread[key]=0;markDirty();
    $("empty").classList.add("hidden");$("thread").classList.remove("hidden");
    $("personName").textContent=c?c.label:"Chat";
    $("personAvatar").src=c?c.avatar:"./ball-dragon.png";
    $("groupInfoBtn").classList.toggle("hidden",chatKind!=="group");
    const peer=c&&c.peer;
    $("personStatus").textContent=chatKind==="ai"?"Always online · automatic replies":
      chatKind==="group"?((c.group&&c.group.members.length)+" members · "+(c.group&&c.group.members.filter(isOnline).length)+" online"):
      isOnline(peer)?"Online":"Offline · messages are saved to the room and appear when they return";
    renderMessages();renderChatList();
    if(chatKind==="dm"&&peer)publishLive({type:"hello",name:me,to:peer,at:Date.now()});
  }
  function renderMessages(){
    const box=$("messages");if(!box||!selected)return;
    box.innerHTML='<div class="day-chip">INFINITY CHATTING</div>';
    for(const m of messagesOf(selected))box.append(bubbleEl(m));
    box.scrollTop=box.scrollHeight;
  }
  function bubbleEl(m){
    const mine=lower(m.sender)===lower(me);
    const b=document.createElement("div");
    b.className="bubble"+(mine?" mine":"")+(m.deleted==="everyone"?" deleted":"");
    b.dataset.messageId=m.id;
    const acts=document.createElement("div");acts.className="acts";
    const mkAct=(txt,fn,cls)=>{const x=document.createElement("button");x.textContent=txt;if(cls)x.className=cls;x.addEventListener("click",fn);return x};
    if(m.deleted!=="everyone"){
      acts.append(mkAct("↩ Reply",()=>startReply(m)));
      acts.append(mkAct("➦ Forward",()=>openForward(m)));
      acts.append(mkAct("✕ Delete for me",()=>deleteForMe(m),"del"));
      if(mine)acts.append(mkAct("🚫 Delete for everyone",()=>deleteForEveryone(m),"del"));
    }
    b.append(acts);
    if(m.group&&!mine){const sn=document.createElement("div");sn.className="sender-name";sn.textContent=m.sender;b.append(sn)}
    if(m.quoted&&m.deleted!=="everyone"){
      const q=document.createElement("div");q.className="quoted";
      q.innerHTML="<b>"+esc(m.quoted.sender)+"</b> "+esc(String(m.quoted.body||"").slice(0,120));
      b.append(q);
    }
    if(m.deleted==="everyone"){
      const body=document.createElement("div");body.className="body";body.textContent="🚫 This message was deleted";b.append(body);
    }else if(m.type==="file"){
      const tr=transfers.get(m.transferId||m.id);
      const name=m.filename||(tr&&tr.name)||"file",size=m.size||(tr&&tr.size)||0;
      const box=document.createElement("div");box.className="file-box";
      box.innerHTML='<div class="file-icon">📎</div><div class="file-info"><div class="file-name">'+esc(name)+'</div>'+
        '<div class="file-size">'+esc(fmtSize(size))+'</div><div class="file-progress"><span style="width:0%"></span></div>'+
        '<div class="file-msg"></div><div class="file-actions"></div></div>';
      b.append(box);
      if(tr)bindTransferUI(tr,box);
      else box.querySelector(".file-msg").textContent="File saved on relay — tap Download";
    }else{
      const body=document.createElement("div");body.className="body";body.textContent=m.body||"";b.append(body);
    }
    const small=document.createElement("small");
    const tick=mine?(m.status==="delivered"?'<span class="tick">✓✓</span>':'<span class="tick pending">✓</span>'):"";
    small.innerHTML=esc(mine?"You":m.sender)+" · "+esc(timeLabel(m.created_at))+tick;
    b.append(small);
    return b;
  }
  function messageKey(m){
    if(m.group)return "grp:"+m.group;
    if(lower(m.sender)===lower(AI_NAME)||lower(m.recipient)===lower(AI_NAME))return AI_KEY;
    const other=lower(m.sender)===lower(me)?m.recipient:m.sender;
    return other?"dm:"+lower(other):null;
  }
  function storeMessage(m,fromLive){
    if(!m||!m.id)return false;
    const idx=messageStore.findIndex(x=>x.id===m.id);
    if(idx>=0){
      const cur=messageStore[idx];
      if(m.status==="delivered"&&cur.status!=="delivered"){cur.status="delivered";if(!fromLive)markDirty();updateBubble(m.id)}
      return false;
    }
    messageStore.push(m);
    if(messageStore.length>4000)messageStore.splice(0,messageStore.length-4000);
    const k=messageKey(m);
    if(k&&k!==selected&&lower(m.sender)!==lower(me)){unread[k]=(unread[k]||0)+1}
    if(!fromLive)markDirty();
    renderChatList();
    if(k&&k===selected)renderMessages();
    return true;
  }
  function updateBubble(id){
    const safeId=String(id).replace(/["\\]/g,"\\$&");
    const old=document.querySelector('[data-message-id="'+safeId+'"]');
    if(!old){renderMessages();return}
    const m=messageStore.find(x=>x.id===id);
    if(m)old.replaceWith(bubbleEl(m));
  }

  // ---------- sending ----------
  async function sendText(body,quoted){
    const text=String(body||"").trim();if(!text||!selected)return;
    const recipient=chatKind==="dm"?(allChats().find(c=>c.key===selected)||{}).peer:null;
    const group=chatKind==="group"?selected.slice(4):null;
    const msg={id:uid("m_"),type:"text",sender:me,recipient:chatKind==="ai"?AI_NAME:recipient,group:group||undefined,
      room,body:text,quoted:quoted?{sender:quoted.sender,body:String(quoted.body||"").slice(0,200)}:undefined,
      created_at:nowIso(),updatedAt:nowIso(),status:"sent"};
    storeMessage(msg);
    if(chatKind==="ai"){aiRespond(msg);return}
    const enc=await encText(JSON.stringify({body:msg.body,quoted:msg.quoted}));
    publishLive({type:"chat",id:msg.id,sender:me,recipient:msg.recipient,group:msg.group,room,enc,created_at:msg.created_at});
  }
  async function sendFile(file){
    if(!selected||chatKind==="ai")return;
    if(file.size>MAX_FILE_BYTES){alert("File is larger than the 25 GB limit.");return}
    const recipient=chatKind==="dm"?(allChats().find(c=>c.key===selected)||{}).peer:null;
    const group=chatKind==="group"?selected.slice(4):null;
    if(!recipient&&!group)return;
    const id=uid("f_"),totalChunks=Math.max(1,Math.ceil(file.size/CHUNK_SIZE));
    const tr={id,direction:"out",name:file.name,size:file.size,mime:file.type||"application/octet-stream",
      chunkSize:CHUNK_SIZE,totalChunks,received:0,status:"sending",cancelled:false,file,recipient,group};
    transfers.set(id,tr);
    if(file.size<=RETAIN_FILE_LIMIT)retainedFiles.set(id,{meta:{id,name:file.name,size:file.size,mime:tr.mime,sender:me,recipient,group:group||undefined,created_at:nowIso(),totalChunks},parts:new Map()});
    const msg={id:"file_"+id,type:"file",transferId:id,sender:me,recipient,group:group||undefined,room,
      filename:file.name,size:file.size,mime:tr.mime,created_at:nowIso(),updatedAt:nowIso(),status:"sent"};
    storeMessage(msg);updateBubble(msg.id);
    const encMeta=await encText(JSON.stringify({name:file.name,size:file.size,mime:tr.mime,chunkSize:CHUNK_SIZE}));
    publishLive({type:"file-start",id,sender:me,recipient,group:group||undefined,room,encMeta,created_at:msg.created_at});
    await sendChunks(file,id);
  }
  async function sendChunks(file,trId){
    const tr=transfers.get(trId);if(!tr||tr.sending)return;
    tr.sending=true;
    try{
      const retain=file.size<=RETAIN_FILE_LIMIT&&tr.direction==="out";
      if(retain)await publishRetainedFileMeta(tr);
      for(let seq=0;seq<tr.totalChunks;seq++){
        if(tr.cancelled||!me){tr.status="cancelled";updateTransferProgress(tr);return}
        if(!(await waitFor(()=>connected,300000))){tr.status="waiting";updateTransferProgress(tr);return}
        const bytes=new Uint8Array(await file.slice(seq*CHUNK_SIZE,Math.min((seq+1)*CHUNK_SIZE,file.size)).arrayBuffer());
        const e=await encWith(cryptoKey,bytes);
        publishLive({type:"file-chunk",id:trId,seq,enc:e});
        if(retain){
          await publishQos({id:trId,seq,enc:e},fileTopic()+trId+"/"+seq,1,true);
          const rf=retainedFiles.get(trId);if(rf)rf.parts.set(seq,e);
        }
        tr.received=seq+1;
        if(seq%4===0){updateTransferProgress(tr);await new Promise(r=>setTimeout(r,10))}
      }
      tr.status="done";updateTransferProgress(tr);
      const msg=messageStore.find(m=>m.transferId===trId);if(msg&&selected===messageKey(msg))updateBubble(msg.id);
    }finally{tr.sending=false}
  }
  async function publishRetainedFileMeta(tr){
    const meta={id:tr.id,name:tr.name,size:tr.size,mime:tr.mime,sender:me,recipient:tr.recipient,group:tr.group||undefined,created_at:nowIso(),totalChunks:tr.totalChunks};
    await publishQos(meta,fileTopic()+tr.id+"/meta",1,true);
    const rf=retainedFiles.get(tr.id);if(rf)rf.meta=meta;
    // keep public relay tidy: at most 6 retained small files per room
    const olds=[...retainedFiles.entries()].filter(([id])=>id!==tr.id).sort((a,b)=>String((a[1].meta||{}).created_at).localeCompare(String((b[1].meta||{}).created_at)));
    while(retainedFiles.size>6&&olds.length){
      const [oldId,old]=olds.shift();
      if(old.meta&&Array.isArray(old.meta.totalChunks))for(let i=0;i<=old.meta.totalChunks;i++)await publishRaw("",fileTopic()+oldId+"/"+(i===old.meta.totalChunks?"meta":i),1,true);
      retainedFiles.delete(oldId);
    }
  }
  function handleFileStoreMessage(t,payload){
    const s=t.slice(fileTopic().length);
    if(!payload||!payload.length)return;
    let pk;try{pk=JSON.parse(payload.toString())}catch{return}
    const parts=s.split("/"),id=parts[0];
    if(parts[1]==="meta"){
      const rf=retainedFiles.get(id)||{meta:null,parts:new Map()};rf.meta=pk;retainedFiles.set(id,rf);return;
    }
    const seq=Number(parts[1]);if(!Number.isInteger(seq)||!pk.enc)return;
    const rf=retainedFiles.get(id)||{meta:null,parts:new Map()};rf.parts.set(seq,pk.enc);retainedFiles.set(id,rf);
    // if a live transfer is waiting for this chunk, feed it
    const tr=transfers.get(id);
    if(tr&&tr.direction==="in"&&tr.status==="receiving"&&!tr.parts.has(seq)&&!(tr.writer&&tr.queue.has(seq))){
      decWith(cryptoKey,pk.enc).then(bytes=>{
        if(!bytes)return;
        if(tr.writer){if(tr.queue.has(seq))return;tr.queue.set(seq,bytes);flushOrderedChunks(tr)}
        else if(!tr.parts.has(seq)){tr.parts.set(seq,bytes);tr.received++;updateTransferProgress(tr);if(tr.received>=tr.totalChunks)finishIncoming(tr)}
      }).catch(()=>{});
    }
  }
  function hydrateRetainedFiles(){
    for(const m of messageStore){
      if(m.type!=="file"||!m.transferId||transfers.has(m.transferId))continue;
      const rf=retainedFiles.get(m.transferId);
      if(!rf||!rf.meta||rf.parts.size<rf.meta.totalChunks)continue;
      const tr={id:m.transferId,direction:"in",name:m.filename||rf.meta.name,size:m.size||rf.meta.size,mime:m.mime||rf.meta.mime,
        chunkSize:CHUNK_SIZE,totalChunks:rf.meta.totalChunks,parts:new Map(),queue:new Map(),nextSeq:0,received:0,
        writer:null,status:"receiving",sender:m.sender,recipient:me,group:m.group,room};
      for(const [seq,enc] of rf.parts)decWith(cryptoKey,enc).then(bytes=>{if(bytes&&!tr.parts.has(seq)){tr.parts.set(seq,bytes);tr.received++;updateTransferProgress(tr);if(tr.received>=tr.totalChunks)finishIncoming(tr)}}).catch(()=>{});
      transfers.set(tr.id,tr);
      if(selected===messageKey(m))renderMessages();
    }
  }

  // ---------- delete / forward / reply ----------
  function deleteForMe(m){
    const msg=messageStore.find(x=>x.id===m.id);if(!msg)return;
    msg.deletedFor=msg.deletedFor||[];
    if(!msg.deletedFor.includes(lower(me))){msg.deletedFor.push(lower(me));msg.updatedAt=nowIso();markDirty()}
    renderMessages();renderChatList();
  }
  function deleteForEveryone(m){
    const msg=messageStore.find(x=>x.id===m.id);if(!msg)return;
    msg.deleted="everyone";msg.body="";msg.quoted=null;delete msg.transferId;msg.updatedAt=nowIso();
    markDirty();updateBubble(msg.id);renderChatList();
    publishLive({type:"delete",id:uid("d_"),targetId:m.id,sender:me,recipient:msg.recipient,group:msg.group,room});
  }
  function startReply(m){replyTo={sender:m.sender,body:m.type==="file"?"📎 "+m.filename:m.body};$("messageInput").placeholder="Replying to "+m.sender+"…";$("messageInput").focus()}
  function openForward(m){
    const targets=allChats().filter(c=>c.key!==selected&&c.kind!=="ai");
    openModal("Forward message",()=>{
      const box=document.createElement("div");
      if(!targets.length){box.innerHTML='<p class="note">Add another contact or group first.</p>';return box}
      for(const t of targets){
        const row=document.createElement("div");row.className="modal-row";
        row.innerHTML='<img src="'+esc(t.avatar)+'" alt=""><span>'+esc(t.label)+'</span>';
        row.addEventListener("click",()=>{
          closeModal();
          if(m.type==="file"){
            (async()=>{
              const tr=transfers.get(m.transferId),rf=retainedFiles.get(m.transferId);
              let source=tr&&tr.file?tr.file:(tr&&tr.blob?tr.blob:null);
              if(!source&&rf&&rf.meta&&rf.meta.size<=RETAIN_FILE_LIMIT)source=await blobFromRetained(rf);
              if(source){openChat(t.key);await sendFile(source)}
              else alert("This file is not available to forward on this device. Ask the sender to resend it.");
            })().catch(()=>alert("Could not forward this file."));
          }else{openChat(t.key);sendText(m.body,null).catch(()=>{})}
        });
        box.append(row);
      }
      return box;
    });
  }
  async function blobFromRetained(rf){
    if(!rf||!rf.meta)return null;
    const parts=[];
    for(let i=0;i<rf.meta.totalChunks;i++){
      const enc=rf.parts.get(i);if(!enc)return null;
      const bytes=await decWith(cryptoKey,enc);if(!bytes)return null;
      parts.push(bytes);
    }
    const blob=new Blob(parts,{type:rf.meta.mime||"application/octet-stream"});
    blob.name=rf.meta.name;
    return blob;
  }

  // ---------- file transfer UI ----------
  function bindTransferUI(tr,box){
    tr.ui={bar:box.querySelector(".file-progress span"),msg:box.querySelector(".file-msg"),actions:box.querySelector(".file-actions")};
    updateTransferProgress(tr);
  }
  function updateTransferProgress(tr){
    if(!tr.ui)return;
    const pct=tr.totalChunks?Math.min(100,Math.round((tr.received/tr.totalChunks)*100)):0;
    if(tr.direction==="out"){
      tr.ui.bar.style.width=pct+"%";
      tr.ui.msg.textContent=tr.status==="done"?"Sent ✓":tr.status==="waiting"?"Waiting for connection":tr.status==="cancelled"?"Cancelled":"Sending "+pct+"%";
      if(tr.status==="done"||tr.status==="cancelled")tr.ui.actions.innerHTML="";
      return;
    }
    const rf=retainedFiles.get(tr.id);
    if(tr.status==="complete"||(rf&&rf.meta&&rf.parts.size>=rf.meta.totalChunks)){
      tr.ui.bar.style.width="100%";
      tr.ui.msg.textContent=tr.writer?"Saved to disk ✓":"Ready to download ✓";
      tr.ui.actions.innerHTML="";
      if(!tr.writer){const b=document.createElement("button");b.className="file-btn";b.textContent="Download";b.addEventListener("click",()=>downloadTransfer(tr));tr.ui.actions.append(b)}
      return;
    }
    tr.ui.bar.style.width=pct+"%";
    tr.ui.msg.textContent=tr.status==="waiting"?"Waiting for sender to come online":"Receiving "+pct+"%"+(tr.writer?" (saving to disk)":"");
    tr.ui.actions.innerHTML="";
    if(!tr.writer&&typeof window.showSaveFilePicker==="function"){
      const b=document.createElement("button");b.className="file-btn";b.textContent="Save to disk";b.addEventListener("click",()=>pickDiskDestination(tr));tr.ui.actions.append(b);
    }
  }
  async function pickDiskDestination(tr){
    if(tr.writer||tr.status==="complete")return;
    try{
      const handle=await window.showSaveFilePicker({suggestedName:tr.name.replace(/[\\/:*?"<>|]/g,"_").slice(0,120)||"dragon-file"});
      tr.writer=await handle.createWritable();
      for(const [seq,bytes] of tr.parts.entries())tr.queue.set(seq,bytes);
      tr.parts.clear();
      await flushOrderedChunks(tr);updateTransferProgress(tr);
      if(tr.received>=tr.totalChunks||(retainedFiles.get(tr.id)&&retainedFiles.get(tr.id).parts.size>=tr.totalChunks))await finishIncoming(tr);
    }catch(e){if(e&&e.name==="AbortError")return;if(tr.ui)tr.ui.msg.textContent="Could not save to disk. Buffering in memory."}
  }
  async function flushOrderedChunks(tr){
    if(!tr.writer)return;
    if(tr.flushing)return tr.flushing;
    tr.flushing=(async()=>{while(tr.queue.has(tr.nextSeq)){const b=tr.queue.get(tr.nextSeq);tr.queue.delete(tr.nextSeq);await tr.writer.write(b);tr.nextSeq++}})().finally(()=>{tr.flushing=null});
    return tr.flushing;
  }
  async function finishIncoming(tr){
    if(tr.status==="complete")return;
    tr.status="complete";
    try{
      if(tr.writer){if(tr.flushing)await tr.flushing;await flushOrderedChunks(tr);await tr.writer.close()}
      else{
        const rf=retainedFiles.get(tr.id),parts=[];
        for(let i=0;i<tr.totalChunks;i++){
          let p=tr.parts.get(i);
          if(!p&&rf&&rf.parts.has(i)){const raw=await decWith(cryptoKey,rf.parts.get(i));if(raw)p=raw}
          if(p)parts.push(p);
        }
        tr.blob=new Blob(parts,{type:tr.mime});tr.parts.clear();
      }
    }catch{return}
    updateTransferProgress(tr);
    const msg=messageStore.find(m=>m.transferId===tr.id);if(msg&&selected===messageKey(msg))updateBubble(msg.id);
  }
  function downloadTransfer(tr){
    if(!tr.blob)return;
    const u=URL.createObjectURL(tr.blob),a=document.createElement("a");
    a.href=u;a.download=tr.name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(u),60000);
  }

  // ---------- live packets ----------
  async function handlePacket(pk){
    if(!pk||typeof pk!=="object")return;
    if(pk.type==="room-key-change"){
      const raw=await decText(pk.encOld);if(!raw)return;
      try{
        const info=JSON.parse(raw);
        if(info&&info.newKey){
          cryptoKey=await deriveKey(info.newKey,room);
          try{localStorage.setItem(ROOM_PASS_KEY,info.newKey)}catch{}
          $("appMasterResult").textContent="Room key updated by master: "+info.newKey;
          status("Room key changed · re-syncing…","warn");
          buckets.clear();loadedVersion=0;foundState=false;
          startResync();
        }
      }catch{}
      return;
    }
    if(pk.type==="group"){
      const g=pk.group;if(!g||!g.id||!Array.isArray(g.members))return;
      const idx=groups.findIndex(x=>x.id===g.id);
      if(idx<0){groups.push(g);applyState()}
      else if(String(g.updatedAt||"")>String(groups[idx].updatedAt||"")){groups[idx]=g;applyState()}
      return;
    }
    if(pk.type==="hello"){
      const n=trim(pk.name);if(!isValidName(n)||lower(n)===lower(me))return;
      peers.set(lower(n),{name:n,at:Date.now()});
      if(!contacts.has(n))contacts.add(n);
      renderChatList();
      if(pk.v&&pk.v>shared.v){buckets.clear();loadedVersion=0;foundState=false}
      sayHello();return;
    }
    if(pk.type==="delivered"){
      const msg=messageStore.find(m=>m.id===pk.id);
      if(msg&&msg.status!=="delivered"){msg.status="delivered";markDirty();updateBubble(msg.id)}
      return;
    }
    if(pk.type==="delete"){
      const msg=messageStore.find(m=>m.id===pk.targetId);
      if(!msg||lower(msg.sender)!==lower(pk.sender))return;
      msg.deleted="everyone";msg.body="";msg.quoted=null;delete msg.transferId;msg.updatedAt=nowIso();
      updateBubble(msg.id);renderChatList();return;
    }
    if(pk.type==="chat"){
      const s=trim(pk.sender);if(!isValidName(s)||lower(s)===lower(me))return;
      if(pk.group&&!isMember(groupOf(pk.group),me))return;
      if(!pk.group&&lower(pk.recipient)!==lower(me))return;
      const raw=await decText(pk.enc);if(!raw)return;
      let content;try{content=JSON.parse(raw)}catch{return}
      const msg={id:String(pk.id||uid("m_")),type:"text",sender:s,recipient:me,group:pk.group||undefined,room,
        body:String(content.body||"").slice(0,4000),quoted:content.quoted,created_at:pk.created_at||nowIso(),updatedAt:nowIso(),status:"delivered"};
      peers.set(lower(s),{name:s,at:Date.now()});
      storeMessage(msg,true);
      publishLive({type:"delivered",id:msg.id,from:me,to:s});
      return;
    }
    if(pk.type==="file-start"){
      const s=trim(pk.sender);if(!isValidName(s)||lower(s)===lower(me))return;
      if(pk.group&&!isMember(groupOf(pk.group),me))return;
      if(!pk.group&&lower(pk.recipient)!==lower(me))return;
      const raw=await decText(pk.encMeta);if(!raw)return;
      let meta;try{meta=JSON.parse(raw)}catch{return}
      if(!meta||!meta.name||typeof meta.size!=="number"||meta.size<0||meta.size>MAX_FILE_BYTES)return;
      const id=String(pk.id||uid("f_"));if(transfers.has(id))return;
      const tr={id,direction:"in",name:String(meta.name),size:meta.size,mime:String(meta.mime||"application/octet-stream"),
        chunkSize:meta.chunkSize||CHUNK_SIZE,totalChunks:Math.max(0,Math.ceil(meta.size/(meta.chunkSize||CHUNK_SIZE))),
        sender:s,recipient:me,group:pk.group,room,parts:new Map(),queue:new Map(),nextSeq:0,received:0,writer:null,status:"receiving",
        created_at:pk.created_at||nowIso()};
      transfers.set(id,tr);
      const msg={id:"file_"+id,type:"file",transferId:id,sender:s,recipient:me,group:pk.group||undefined,room,
        filename:tr.name,size:tr.size,mime:tr.mime,created_at:tr.created_at,updatedAt:nowIso(),status:"delivered"};
      peers.set(lower(s),{name:s,at:Date.now()});storeMessage(msg,true);
      if(selected===messageKey(msg))renderMessages();
      if(tr.totalChunks===0)await finishIncoming(tr);
      return;
    }
    if(pk.type==="file-chunk"){
      const tr=transfers.get(String(pk.id||""));
      if(!tr||tr.direction!=="in"||tr.status!=="receiving")return;
      const seq=Number(pk.seq);if(!Number.isInteger(seq)||seq<0||seq>=tr.totalChunks)return;
      if(tr.writer){if(tr.queue.has(seq))return;const bytes=await decWith(cryptoKey,pk.enc);if(!bytes)return;tr.queue.set(seq,bytes);await flushOrderedChunks(tr)}
      else if(!tr.parts.has(seq)){const bytes=await decWith(cryptoKey,pk.enc);if(!bytes)return;tr.parts.set(seq,bytes);tr.received++;updateTransferProgress(tr);if(tr.received>=tr.totalChunks)await finishIncoming(tr)}
      return;
    }
    if(pk.type==="file-request"){
      if(pk.to&&lower(pk.to)!==lower(me))return;
      const id=String(pk.id||""),tr=transfers.get(id);
      if(!tr||tr.direction!=="out"||!tr.file)return;
      await sendChunks(tr.file,id);
      return;
    }
  }
  function startResync(){
    if(!client||!connected)return;
    client.publish(liveTopic(),JSON.stringify({type:"hello",name:me,at:Date.now(),v:shared.v}),{qos:0});
  }

  // ---------- AI auto-chat ----------
  function aiRespond(msg){
    setTimeout(async()=>{
      const text=await getAiReply(msg.body);
      const reply={id:uid("m_"),type:"text",sender:AI_NAME,recipient:me,room,body:text,created_at:nowIso(),updatedAt:nowIso(),status:"delivered"};
      if(storeMessage(reply)&&selected===AI_KEY)renderMessages();
    },500);
  }
  async function getAiReply(text){
    const provider=getLS("ic_v5_ai_provider",""),key=getLS("ic_v5_ai_key","");
    if(provider&&key){
      try{
        const sys="You are Dragon AI inside Infinity Chatting. Be helpful, friendly and concise.";
        let url,opt;
        if(provider==="gemini"){
          url="https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key="+encodeURIComponent(key);
          opt={method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({systemInstruction:{parts:[{text:sys}]},contents:[{parts:[{text}]}]})};
        }else{
          url="https://openrouter.ai/api/v1/chat/completions";
          opt={method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+key},body:JSON.stringify({model:getLS("ic_v5_ai_model","openai/gpt-4o-mini"),messages:[{role:"system",content:sys},{role:"user",content:text}]})};
        }
        const r=await fetch(url,opt);const j=await r.json();
        const out=j.candidates?.[0]?.content?.parts?.[0]?.text||j.choices?.[0]?.message?.content;
        if(out)return String(out).slice(0,4000);
      }catch{}
    }
    return localAiReply(text);
  }
  function localAiReply(text){
    const t=String(text||"").trim(),L=t.toLowerCase();
    if(/^(hi|hello|hey|vanakkam|namaste|hii+)\b/.test(L))return "Hello! 🐉 I'm Dragon AI, your auto-chat assistant inside Infinity Chatting. Ask me a question, a calculation, or just chat!";
    if(/who are you|your name|what are you/.test(L))return "I'm Dragon AI ✨ — the built-in auto-chat for Infinity Chatting (Powered by Dragon AI). I can reply offline, or connect to an AI API in Settings.";
    if(/time|date|day/.test(L))return "It's "+new Date().toLocaleString();
    if(/help|what can you do/.test(L))return "Try: a maths sum like (25*4)+12, 'solve 2x+7=19', 'time', or add an AI API key in Edit Profile → AI Auto-chat for full AI replies.";
    const eq=t.match(/^solve\s+(.+)$/i);
    if(eq){
      const m=eq[1].match(/^([+-]?\d*)x\s*([+-]\s*\d+)\s*=\s*([+-]?\d+)$/i);
      if(m){const a=m[1]===""||m[1]==="+"?1:m[1]==="-"?-1:Number(m[1]);const b=Number(m[2].replace(/\s/g,""));const c=Number(m[3]);return "For "+eq[1]+": x = "+((c-b)/a)+" ✓";}
    }
    if(/^[\d\s+\-*/().%^]+$/.test(t)&&/[+\-*/^]/.test(t)){
      try{const v=Function('"use strict";return ('+t.replace(/\^/g,"**")+')')();if(typeof v==="number"&&isFinite(v))return t+" = "+v+" ✓"}catch{}
    }
    if(/thank/.test(L))return "You're welcome! 🐉 Tap ✨ AI any time to chat again.";
    if(/bye|goodbye/.test(L))return "See you soon! Your Infinity Chatting history is saved to the room under your name.";
    return "Got it: \""+t.slice(0,160)+"\" 🐉 I'm replying in offline auto-chat mode. Add an AI API key in Edit Profile → AI Auto-chat for full AI answers.";
  }

  // ---------- master / password ----------
  async function writeSharedStateTo(mq,key,r,stateObj){
    const raw=JSON.stringify(stateObj),chunks=[];
    for(let i=0;i<raw.length;i+=SHARD_PLAIN)chunks.push(raw.slice(i,i+SHARD_PLAIN));
    if(!chunks.length)chunks.push(raw);
    const pub=(topic,payload)=>new Promise(res=>{
      if(!mq||!mq.connected)return res(false);
      let done=false;const finish=v=>{if(!done){done=true;clearTimeout(timer);res(v)}};
      const timer=setTimeout(()=>finish(false),8000);
      try{mq.publish(topic,payload,{qos:0,retain:true},err=>finish(!err))}catch{finish(false)}
    });
    for(let i=0;i<chunks.length;i++){
      const enc=await encWith(key,new TextEncoder().encode(chunks[i]));
      await pub(storeTopic(r)+i,JSON.stringify({i,total:chunks.length,v:stateObj.v,enc}));
    }
    for(let i=chunks.length;i<shardCount;i++)await pub(storeTopic(r)+i,"");
    shardCount=chunks.length;
  }
  async function resetSharedPassword(name,newPass){
    const r=trim($("roomCode").value),rk=trim($("roomKey").value);
    if(!r||!rk)return "Type the Room code and Shared room key first so the room's saved accounts can be updated.";
    if(newPass.length<4)return "Use at least 4 characters for the new password.";
    if(!loginClient)startLoginListener();
    for(let i=0;i<40&&!loginState;i++)await new Promise(r=>setTimeout(r,250));
    if(!loginState)return "Could not load the room's account list. Check the room code and shared room key.";
    const hash=await passHash(name,newPass);
    const st=loginState;st.v=Math.max(st.v||0,Date.now())+1;
    const k=slug(name);
    st.profiles[k]=Object.assign({name,avatar:"./ball-dragon.png",about:"Hey! I'm on Infinity Chatting."},st.profiles[k]||{},{name,passHash:hash,updatedAt:nowIso()});
    const key=await deriveKey(rk,r);
    await writeSharedStateTo(loginClient,key,r,st);
    return "";
  }
  async function changeRoomKey(newKey,source){
    const clean=String(newKey||"").trim();
    if(clean.length<4||clean.length>64)return "Use 4-64 characters for the room key.";
    const typedRoom=trim($("roomCode").value)||room;
    const typedKey=trim($("roomKey").value)||roomPassword();
    if(!typedRoom||!typedKey)return "Type the current room code and room key first.";
    const oldKey=cryptoKey||await deriveKey(typedKey,typedRoom);
    const notice=await encWith(oldKey,new TextEncoder().encode(JSON.stringify({newKey:clean})));
    if(me&&client){await publishQos({type:"room-key-change",encOld:notice},liveTopic(),1)}
    else if(loginClient){await new Promise(res=>loginClient.publish(liveTopic(typedRoom),JSON.stringify({type:"room-key-change",encOld:notice}),{qos:1},()=>res(true)))}
    const newCrypto=await deriveKey(clean,typedRoom);
    cryptoKey=newCrypto;
    try{localStorage.setItem(ROOM_PASS_KEY,clean)}catch{}
    if(me&&client){dirty=true;await persistState()}
    stopLoginListener();
    const res="Room key changed to: "+clean+" . Tell friends who are offline.";
    if(source==="app")$("appMasterResult").textContent=res;else $("masterResult").textContent=res;
    return "";
  }

  // ---------- modals ----------
  function openModal(title,build){
    $("modalTitle").textContent=title;
    const body=$("modalBody");body.innerHTML="";body.append(build());
    $("modal").classList.remove("hidden");
  }
  function closeModal(){$("modal").classList.add("hidden")}
  function modalInput(label,placeholder,type,value){
    const wrap=document.createElement("div");
    const l=document.createElement("label");l.textContent=label;l.style.cssText="display:block;font-size:12px;color:#b9d4f2;margin:10px 0 5px";
    const i=document.createElement("input");i.placeholder=placeholder;i.type=type||"text";i.value=value||"";
    wrap.append(l,i);return {wrap,input:i};
  }
  function openNewChat(){
    openModal("New chat",()=>{
      const box=document.createElement("div");
      const f=modalInput("Friend's display name","e.g. Sam");box.append(f.wrap);
      const b=document.createElement("button");b.className="primary full";b.textContent="Start chat";
      b.addEventListener("click",()=>{
        const n=trim(f.input.value);
        if(!isValidName(n)){alert("Use 2-24 letters, numbers, spaces, . _ -");return}
        contacts.add(n);markDirty();closeModal();openChat("dm:"+lower(n));
      });
      box.append(b);return box;
    });
  }
  function openNewGroup(){
    openModal("Create group",()=>{
      const box=document.createElement("div");
      const n=modalInput("Group name","e.g. Study Group");box.append(n.wrap);
      const lbl=document.createElement("div");lbl.className="note";lbl.textContent="Select members (you are added automatically):";box.append(lbl);
      const list=document.createElement("div");list.className="check-list";
      const names=[...new Set([...contacts,...[...peers.values()].map(p=>p.name)])].filter(x=>lower(x)!==lower(me)&&x!==AI_NAME).sort();
      if(!names.length)list.innerHTML='<p class="note">Add a contact first with ＋ Chat.</p>';
      const checks=new Map();
      for(const nm of names){
        const row=document.createElement("label");row.className="check-row";
        const c=document.createElement("input");c.type="checkbox";row.append(c,document.createTextNode(nm));list.append(row);checks.set(nm,c);
      }
      box.append(list);
      const b=document.createElement("button");b.className="primary full";b.textContent="Create group";
      b.addEventListener("click",()=>{
        const gn=trim(n.input.value);if(gn.length<2){alert("Enter a group name.");return}
        const members=[me,...[...checks.entries()].filter(([,c])=>c.checked).map(([k])=>k)];
        const g={id:uid("g_"),name:gn,members,createdBy:me,created_at:nowIso(),updatedAt:nowIso(),avatar:"./ball-top.png"};
        groups.push(g);publishGroupChange(g);closeModal();openChat("grp:"+g.id);
      });
      box.append(b);return box;
    });
  }
  function openGroupInfo(){
    const g=groupOf(selected&&selected.slice(4));if(!g)return;
    openModal("Group info",()=>{
      const box=document.createElement("div");
      const n=modalInput("Group name",g.name,"text",g.name);box.append(n.wrap);
      const save=document.createElement("button");save.className="primary full";save.textContent="Rename group";
      save.addEventListener("click",()=>{
        const nv=trim(n.input.value);if(nv.length<2)return;
        g.name=nv;publishGroupChange(g);closeModal();openChat(selected);
      });box.append(save);
      const lbl=document.createElement("div");lbl.className="note";lbl.style.marginTop="12px";lbl.textContent="Members:";box.append(lbl);
      const chips=document.createElement("div");chips.className="members-chips";
      for(const m of g.members){
        const c=document.createElement("span");c.className="chip";c.textContent=m+(m===me?" (you)":"");chips.append(c);
        if(lower(m)!==lower(me)&&lower(g.createdBy)===lower(me)){
          const x=document.createElement("button");x.className="mini ghost";x.textContent="×";x.title="Remove "+m;
          x.addEventListener("click",()=>{g.members=g.members.filter(z=>lower(z)!==lower(m));publishGroupChange(g);openGroupInfo();renderChatList()});
          c.append(" ",x);
        }
      }
      box.append(chips);
      if(lower(g.createdBy)===lower(me)){
        const add=modalInput("Add member by name","e.g. Sam");box.append(add.wrap);
        const ab=document.createElement("button");ab.className="neon-btn full";ab.textContent="Add to group";
        ab.addEventListener("click",()=>{
          const nm=trim(add.input.value);
          if(!isValidName(nm)){alert("Invalid name");return}
          if(!g.members.some(x=>lower(x)===lower(nm))){g.members.push(nm);publishGroupChange(g)}
          openGroupInfo();
        });box.append(ab);
      }
      return box;
    });
  }
  function openProfile(){
    const p=profileOf(me)||{};
    openModal("Edit profile",()=>{
      const box=document.createElement("div");
      const about=modalInput("About / status","Your status message","text",p.about||"");box.append(about.wrap);
      const lbl=document.createElement("div");lbl.className="note";lbl.textContent="Choose an avatar (synced on all your devices):";box.append(lbl);
      const picks=document.createElement("div");picks.className="avatar-picks";
      let chosenAvatar=p.avatar||"./ball-dragon.png";
      for(const a of AVATARS){
        const img=document.createElement("img");img.src="./"+a;img.alt=a;
        if(chosenAvatar==="./"+a||chosenAvatar===a)img.classList.add("sel");
        img.addEventListener("click",()=>{picks.querySelectorAll("img,label").forEach(x=>x.classList.remove("sel"));img.classList.add("sel");chosenAvatar="./"+a});
        picks.append(img);
      }
      const up=document.createElement("label");up.textContent="📷";up.title="Upload your photo";
      const fi=document.createElement("input");fi.type="file";fi.accept="image/*";fi.style.display="none";
      fi.addEventListener("change",()=>{const f=fi.files[0];if(f)compressImage(f).then(d=>{chosenAvatar=d;picks.querySelectorAll("img,label").forEach(x=>x.classList.remove("sel"));up.classList.add("sel")})});
      up.append(fi);picks.append(up);box.append(picks);
      const save=document.createElement("button");save.className="primary full";save.textContent="Save profile";
      save.addEventListener("click",()=>{
        saveProfile(me,{about:trim(about.input.value),avatar:chosenAvatar});
        $("meAvatar").src=avatarSrc(me);$("myAbout").textContent=trim(about.input.value)||"Tap to edit profile";
        renderChatList();closeModal();
      });box.append(save);
      box.append(document.createElement("hr"));
      const pw=modalInput("Change this name's password","New password (4-64 chars)","password","");box.append(pw.wrap);
      const mc=modalInput("Master code (required to change password)","Master code or 232722","password","");box.append(mc.wrap);
      const pb=document.createElement("button");pb.className="neon-btn full";pb.textContent="Update password";
      pb.addEventListener("click",async()=>{
        if(!isMasterOrStandard(mc.input.value)){alert("Incorrect master code.");return}
        const np=trim(pw.input.value);if(np.length<4){alert("Use at least 4 characters.");return}
        const h=await passHash(me,np);saveProfile(me,{passHash:h});sessionHash=h;setSession({me,room,hash:h});
        pw.input.value="";mc.input.value="";alert("Password updated for "+me+" on the synced room.");
      });box.append(pb);
      box.append(document.createElement("hr"));
      const aiProv=modalInput("AI auto-chat provider","gemini or openrouter","text",getLS("ic_v5_ai_provider",""));
      const aiKey=modalInput("AI API key (optional — offline replies work without it)","API key","password",getLS("ic_v5_ai_key",""));
      box.append(aiProv.wrap,aiKey.wrap);
      const aiSave=document.createElement("button");aiSave.className="neon-btn full";aiSave.textContent="Save AI auto-chat settings";
      aiSave.addEventListener("click",()=>{setLS("ic_v5_ai_provider",trim(aiProv.input.value));setLS("ic_v5_ai_key",trim(aiKey.input.value));closeModal()});
      box.append(aiSave);
      return box;
    });
  }
  function compressImage(file){
    return new Promise(res=>{
      const r=new FileReader();
      r.onload=()=>{const img=new Image();img.onload=()=>{
        const c=document.createElement("canvas"),s=Math.min(160,Math.max(img.width,img.height));
        c.width=c.height=s;const x=c.getContext("2d");x.drawImage(img,0,0,s,s);res(c.toDataURL("image/jpeg",.8));
      };img.onerror=()=>res("./ball-dragon.png");img.src=r.result};
      r.onerror=()=>res("./ball-dragon.png");r.readAsDataURL(file);
    });
  }

  // ---------- events ----------
  $("loginForm").addEventListener("submit",async(e)=>{
    e.preventDefault();$("loginError").textContent="";
    const name=trim($("displayName").value),pass=$("myPassword").value,r=trim($("roomCode").value),rk=trim($("roomKey").value);
    if(!isValidName(name)){$("loginError").textContent="Use 2-24 letters, numbers, spaces, dots, underscores or hyphens for your name.";return}
    if(!isValidRoom(r)){$("loginError").textContent="Room code must be 2-32 letters, numbers, spaces or . _ -";return}
    if(pass.length<4){$("loginError").textContent="Type a password of at least 4 characters for this name.";return}
    if(isMaster(pass)){$("loginError").textContent="Master code goes in ⚙ Master code below, not in your password.";return}
    if(!rk){$("loginError").textContent="Type the shared room key (ask the room owner).";return}
    const hash=await passHash(name,pass);
    const seed=loginRoom===r?loginState:null;
    stopLoginListener();
    await enterApp(name,r,rk,hash,seed);
  });
  $("roomCode").addEventListener("input",()=>{if(!$("app").classList.contains("hidden"))return;clearTimeout(loginDebounce);loginDebounce=setTimeout(startLoginListener,500)});
  $("roomKey").addEventListener("input",()=>{if(!$("app").classList.contains("hidden"))return;clearTimeout(loginDebounce);loginDebounce=setTimeout(startLoginListener,500)});

  $("ownerToggle").addEventListener("click",()=>{$("ownerPanel").classList.toggle("hidden");$("ownerToggle").textContent=$("ownerPanel").classList.contains("hidden")?"⚙ Master code (reset password / room key)":"⚙ Hide master settings"});
  $("masterCode").addEventListener("input",()=>{
    const ok=isMasterOrStandard($("masterCode").value);
    $("masterFields").classList.toggle("hidden",!ok);
    $("masterError").textContent=trim($("masterCode").value)&&!ok?"Incorrect master code.":"";
    if(ok&&$("roomCode").value&&$("roomKey").value)startLoginListener();
  });
  $("resetPassBtn").addEventListener("click",async()=>{
    const nm=trim($("resetName").value),np=trim($("resetNewPassword").value);
    if(!isValidName(nm)){$("masterResult").textContent="Enter a valid display name.";return}
    const err=await resetSharedPassword(nm,np);
    $("masterResult").textContent=err||"Password reset for "+nm+" in the shared room. They can now log in on any device with that password.";
    if(!err){$("resetName").value="";$("resetNewPassword").value=""}
  });
  $("ownerKeyBtn").addEventListener("click",async()=>{
    if(!isMaster($("masterCode").value)){$("masterResult").textContent="Only the master code can change the room key.";return}
    const err=await changeRoomKey($("ownerNewKey").value,"login");
    if(err)$("masterResult").textContent=err;else $("ownerNewKey").value="";
  });
  $("ownerAppToggle").addEventListener("click",()=>$("ownerAppPanel").classList.toggle("hidden"));
  $("appMasterCode").addEventListener("input",()=>{
    const ok=isMaster($("appMasterCode").value);
    $("appMasterFields").classList.toggle("hidden",!ok);
    $("appMasterError").textContent=trim($("appMasterCode").value)&&!ok?"Incorrect master code.":"";
  });
  $("appKeyBtn").addEventListener("click",async()=>{
    if(!isMaster($("appMasterCode").value)){$("appMasterResult").textContent="Only the master code can change the room key.";return}
    const err=await changeRoomKey($("appNewKey").value,"app");
    if(err)$("appMasterResult").textContent=err;else $("appNewKey").value="";
  });

  $("search").addEventListener("input",renderChatList);
  $("newChatBtn").addEventListener("click",openNewChat);
  $("newGroupBtn").addEventListener("click",openNewGroup);
  $("aiChatBtn").addEventListener("click",()=>openChat(AI_KEY));
  $("meRow").addEventListener("click",openProfile);
  $("editProfileBtn").addEventListener("click",openProfile);
  $("groupInfoBtn").addEventListener("click",openGroupInfo);
  $("clearChatBtn").addEventListener("click",()=>{
    if(!selected||!confirm("Delete all messages in this chat on this device?"))return;
    const k=selected;
    for(let i=messageStore.length-1;i>=0;i--){if(messageKey(messageStore[i])===k){messageStore[i].deletedFor=messageStore[i].deletedFor||[];if(!messageStore[i].deletedFor.includes(lower(me)))messageStore[i].deletedFor.push(lower(me));messageStore[i].updatedAt=nowIso()}}
    markDirty();renderMessages();renderChatList();
  });
  $("modalClose").addEventListener("click",closeModal);
  $("modal").addEventListener("click",e=>{if(e.target===$("modal"))closeModal()});
  $("sendForm").addEventListener("submit",e=>{
    e.preventDefault();const inp=$("messageInput"),t=inp.value.trim();if(!t)return;
    inp.value="";inp.placeholder="Write a message…";
    const q=replyTo;replyTo=null;
    sendText(t,q).catch(err=>console.error(err));inp.focus();
  });
  $("attachBtn").addEventListener("click",()=>{
    if(chatKind==="ai"){alert("AI auto-chat accepts text messages.");return}
    $("fileInput").click();
  });
  $("fileInput").addEventListener("change",()=>{
    const f=$("fileInput").files&&$("fileInput").files[0];$("fileInput").value="";
    if(!f||!selected)return;
    sendFile(f).catch(err=>{console.error(err);status("File send failed: "+(err.message||"error"),"bad")});
  });
  $("logout").addEventListener("click",()=>{
    try{if(client)client.end(true)}catch{}
    client=null;connected=false;transfers.forEach(tr=>{tr.cancelled=true;if(tr.writer){try{tr.writer.abort()}catch{}}});transfers.clear();retainedFiles.clear();
    me="";selected="";room="";shared=blankState();messageStore=[];contacts=new Set();groups=[];unread={};peers.clear();buckets.clear();foundState=false;loadedVersion=0;
    setSession(null);
    $("displayName").value="";$("myPassword").value="";$("roomCode").value="";$("roomKey").value="";
    $("messages").innerHTML="";$("messageInput").value="";$("search").value="";
    $("thread").classList.add("hidden");$("empty").classList.remove("hidden");
    status("Offline","");loginView();
  });

  setInterval(()=>{
    if(!me||!connected)return;
    const now=Date.now();
    for(const [k,v] of peers.entries())if(now-v.at>45000)peers.delete(k);
    sayHello();
    renderChatList();
  },15000);

  function loginView(){$("login").classList.remove("hidden");$("app").classList.add("hidden");startLoginListener()}
  function appView(){
    stopLoginListener();$("login").classList.add("hidden");$("app").classList.remove("hidden");
    const p=profileOf(me)||{};
    $("meAvatar").src=avatarSrc(me);$("myName").textContent=me;$("myAbout").textContent=p.about||"Tap to edit profile";
    $("roomLabel").textContent="Room: "+room;
    renderChatList();
  }

  // ---------- boot ----------
  (function boot(){
    const s=getSession();
    if(s&&s.me&&s.room&&s.hash&&isValidName(s.me)&&isValidRoom(s.room)){
      sessionHash=s.hash;
      enterApp(s.me,s.room,roomPassword()||"",s.hash).catch(e=>status(e.message||"Could not connect.","bad"));
    }else{
      $("displayName").value="";$("myPassword").value="";$("roomCode").value="";$("roomKey").value="";
      loginView();
    }
  })();
})();
