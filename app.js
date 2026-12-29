/* Infinity Chatting — Powered by Dragon AI
   Web-only WhatsApp-style chat: per-name passwords, groups, delete, forward,
   profile editing, offline delivery, encrypted files up to 25 GB, AI auto-chat. */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const BROKER = "wss://broker.hivemq.com:8884/mqtt";
  const CLIENT_PREFIX = "infinity-v4-";
  const MASTER_CODE = "rupeshbalaji 2400";
  const AI_NAME = "Dragon AI";
  const AI_KEY = "__ai__";
  const CHUNK_SIZE = 64 * 1024;
  const MAX_FILE_BYTES = 25 * 1024 * 1024 * 1024;
  const MEMORY_FILE_LIMIT = 200 * 1024 * 1024;
  const AVATARS = ["ball-dragon.png", "ball-top.png", "dragon.jpg"];

  const PROFILES_KEY = "ic_v4_profiles";
  const ROOM_KEY = "ic_v4_room";
  const ROOM_PASS_KEY = "ic_v4_room_pass";
  const SESSION_KEY = "ic_v4_session";

  let me = "", room = "", selected = "", chatKind = "dm"; // dm | group | ai
  let client = null, loginClient = null, connected = false, cryptoKey = null;
  let peers = new Map();       // nameLower -> {name, at}
  let transfers = new Map();   // transferId -> state
  let pending = [];            // offline packet queue in this session
  let activeModal = null;

  // ---------- helpers ----------
  const lower = s => String(s || "").toLowerCase();
  const trim = s => String(s || "").trim();
  const isValidName = s => /^[\p{L}\p{N} _.-]{2,24}$/u.test(s);
  const isValidRoom = s => /^[\p{L}\p{N} _.-]{2,32}$/u.test(s);
  const isMaster = v => { const x=lower(trim(v)); return x===lower(MASTER_CODE)||x==="232722"; };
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
  function avatarSrc(name){
    if(name===AI_NAME)return "./dragon.jpg";
    const p=profileOf(name);
    if(p&&p.avatar)return p.avatar;
    return "./ball-dragon.png";
  }
  function getLS(k,def){try{const v=localStorage.getItem(k);return v==null?def:JSON.parse(v)}catch{return def}}
  function setLS(k,v){try{localStorage.setItem(k,JSON.stringify(v))}catch{}}
  function setSession(v){try{v?sessionStorage.setItem(SESSION_KEY,JSON.stringify(v)):sessionStorage.removeItem(SESSION_KEY)}catch{}}
  function getSession(){try{return JSON.parse(sessionStorage.getItem(SESSION_KEY)||"null")}catch{return null}}
  function chatKey(){return "dm:"+lower(selected)}
  function msgsKey(name){return "ic_v4_chats_"+slug(name)}
  function contactsKey(name){return "ic_v4_contacts_"+slug(name)}
  function groupsKey(name){return "ic_v4_groups_"+slug(name)}
  function unreadKey(name){return "ic_v4_unread_"+slug(name)}
  function pendingKey(name){return "ic_v4_pending_"+slug(name)}
  function topic(){return "infinitychat/v4/"+slug(room)+"/messages"}

  function loadProfiles(){return getLS(PROFILES_KEY,{})}
  function saveProfiles(p){setLS(PROFILES_KEY,p)}
  function profileOf(name){const ps=loadProfiles();return ps[slug(name)]||null}
  function saveProfile(name,patch){
    const ps=loadProfiles(),k=slug(name);
    ps[k]=Object.assign({name,password:"",avatar:"./ball-dragon.png",about:"Hey! I'm on Infinity Chatting."},ps[k]||{},patch,{name});
    saveProfiles(ps);return ps[k];
  }
  function loadMessages(){return me?getLS(msgsKey(me),[]):[]}
  function saveMessages(){if(me)setLS(msgsKey(me),messageStore)}
  function loadContacts(){return me?new Set(getLS(contactsKey(me),[])):new Set()}
  function saveContacts(){if(me)setLS(contactsKey(me),[...contacts])}
  function loadGroups(){return me?getLS(groupsKey(me),[]):[]}
  function saveGroups(){if(me)setLS(groupsKey(me),groups)}
  function loadUnread(){return me?getLS(unreadKey(me),{}):{}}
  function saveUnread(){if(me)setLS(unreadKey(me),unread)}
  function roomPassword(){try{return localStorage.getItem(ROOM_PASS_KEY)||""}catch{return ""}}
  function setRoomPassword(p,r){try{localStorage.setItem(ROOM_PASS_KEY,p)}catch{};const target=r||room||trim(($("roomCode")||{}).value)||room;cryptoKey=deriveKey(p,target)}
  function loadPending(){return me?getLS(pendingKey(me),[]):[]}
  function savePending(){if(me)setLS(pendingKey(me),pending.slice(0,200))}

  let messageStore=[], contacts=new Set(), groups=[], unread={};
  let ownerUnlocked=false, appOwnerUnlocked=false, loginDebounce=null;

  // ---------- crypto ----------
  function toB64(bytes){let s="";const a=bytes instanceof Uint8Array?bytes:new Uint8Array(bytes);for(let i=0;i<a.length;i++)s+=String.fromCharCode(a[i]);return btoa(s)}
  function fromB64(b64){const s=atob(b64),a=new Uint8Array(s.length);for(let i=0;i<s.length;i++)a[i]=s.charCodeAt(i);return a}
  async function deriveKey(pass,r){
    const m=await crypto.subtle.importKey("raw",new TextEncoder().encode((r||room)+"|"+pass),"PBKDF2",false,["deriveKey"]);
    return crypto.subtle.deriveKey({name:"PBKDF2",salt:new TextEncoder().encode("infinity-chatting-v4"),iterations:100000,hash:"SHA-256"},m,{name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  }
  async function encWith(key,data){const iv=crypto.getRandomValues(new Uint8Array(12));const e=await crypto.subtle.encrypt({name:"AES-GCM",iv},key,data);return {iv:toB64(iv),data:toB64(new Uint8Array(e))}}
  async function decWith(key,p){if(!p||!p.iv||!p.data)return null;try{return new Uint8Array(await crypto.subtle.decrypt({name:"AES-GCM",iv:fromB64(p.iv)},key,fromB64(p.data)))}catch{return null}}
  async function encText(text){return encWith(cryptoKey,new TextEncoder().encode(text))}
  async function decText(p){const b=await decWith(cryptoKey,p);return b==null?null:new TextDecoder().decode(b)}

  // ---------- MQTT ----------
  function publishOn(obj,mq,t){if(!mq||!mq.connected)return false;try{mq.publish(t,JSON.stringify(obj),{qos:0});return true}catch{return false}}
  function publish(obj){return publishOn(obj,client,topic())}
  function status(text,kind){
    const el=$("statusText");if(el){el.textContent=text;el.className="status-text "+(kind||"")}
    const d=$("statusDot");if(d)d.className="status-dot "+(kind||"");
  }
  function startLoginListener(){
    stopLoginListener();
    if(typeof mqtt==="undefined")return;
    const r=trim($("roomCode").value);if(!r)return;
    const p=trim($("roomKey").value);if(!p)return;
    const oldRoom=room;room=r;
    const c=mqtt.connect(BROKER,{clientId:CLIENT_PREFIX+"login-"+Math.random().toString(36).slice(2,10),clean:true,keepalive:25,reconnectPeriod:5000,connectTimeout:10000,protocolVersion:4});
    loginClient=c;
    c.on("connect",async()=>{
      const k=await deriveKey(p,r);
      if(loginClient!==c){c.end(true);return}
      const t="infinitychat/v4/"+slug(r)+"/messages";
      c.subscribe(t,{qos:0},err=>{
        if(err)return;
        c.on("message",async(topicName,payload)=>{
          if(topicName!==t)return;
          try{
            const pk=JSON.parse(payload.toString());
            if(pk.type!=="room-key-change")return;
            const bytes=await decWith(k,pk.encOld);if(!bytes)return;
            const info=JSON.parse(new TextDecoder().decode(bytes));
            if(info&&info.newKey&&info.newKey!==roomPassword()){
              setRoomPassword(info.newKey,r);
              $("masterResult").textContent="Room key updated by master. Use the new key to enter.";
              $("loginError").textContent="Room key changed. Updated automatically.";
            }
          }catch{}
        });
      });
    });
    c.on("error",()=>{});
    room=oldRoom;
  }
  function stopLoginListener(){if(loginClient){try{loginClient.end(true)}catch{}loginClient=null}}
  async function connect(){
    if(client){try{client.end(true)}catch{}client=null}
    connected=false;
    if(typeof mqtt==="undefined"){status("Could not load chat library. Check internet.","bad");return}
    cryptoKey=await deriveKey(roomPassword(),room);
    status("Connecting…","warn");
    const c=mqtt.connect(BROKER,{clientId:CLIENT_PREFIX+Math.random().toString(36).slice(2,12),clean:true,keepalive:25,reconnectPeriod:3000,connectTimeout:15000,protocolVersion:4});
    client=c;
    c.on("connect",()=>{
      connected=true;status("Online · Room: "+room,"ok");
      c.subscribe(topic(),{qos:0},err=>{
        if(err){status("Could not join room. Retrying…","bad");return}
        sayHello();
        for(const n of contacts)publish({type:"hello",name:me,to:n,at:Date.now()});
        for(const g of groups)publish({type:"hello",name:me,group:g.id,at:Date.now()});
        flushPending();
      });
    });
    c.on("reconnect",()=>{connected=false;status("Reconnecting…","warn")});
    c.on("offline",()=>{connected=false;status("Disconnected. Retrying…","warn")});
    c.on("error",()=>{status("Connection problem. Retrying…","warn")});
    c.on("message",(t,payload)=>{if(t!==topic())return;try{handlePacket(JSON.parse(payload.toString()))}catch{}});
  }
  function sayHello(){publish({type:"hello",name:me,at:Date.now()})}

  // ---------- presence / contacts / groups ----------
  function addPeer(name){
    const n=trim(name);
    if(!n||lower(n)===lower(me)||!isValidName(n))return;
    peers.set(lower(n),{name:n,at:Date.now()});
    contacts.add(n);saveContacts();renderChatList();
  }
  function isOnline(name){const p=peers.get(lower(name));return !!(p&&Date.now()-p.at<45000)}
  function groupOf(id){return groups.find(g=>g.id===id)||null}
  function isMember(g,name){return !!(g&&g.members.some(m=>lower(m)===lower(name||me)))}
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
    }).sort((a,b)=>String(a.created_at).localeCompare(String(b.created_at))||String(a.id).localeCompare(String(b.id)));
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
      .sort((a,b)=>{
        const ta=new Date((lastOf(a.key)||{}).created_at||0).getTime(),tb=new Date((lastOf(b.key)||{}).created_at||0).getTime();
        return tb-ta||a.label.localeCompare(b.label);
      });
    root.innerHTML="";
    if(!list.length){const p=document.createElement("div");p.className="no-people";p.style.padding="18px";p.style.color="var(--muted)";p.style.fontSize="12px";p.textContent="No chats yet. Tap ＋ Chat, ＋ Group, or ✨ AI.";root.append(p);return}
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
    if(chatKind==="dm"&&c.peer){contacts.add(c.peer);saveContacts()}
    unread[key]=0;saveUnread();
    $("empty").classList.add("hidden");$("thread").classList.remove("hidden");
    $("personName").textContent=c?c.label:"Chat";
    $("personAvatar").src=c?c.avatar:"./ball-dragon.png";
    $("groupInfoBtn").classList.toggle("hidden",chatKind!=="group");
    const peer=c&&c.peer;
    const online=chatKind==="ai"?"Always online · automatic replies":
      chatKind==="group"?((c.group&&c.group.members.length)+" members · "+(c.group&&c.group.members.filter(isOnline).length)+" online"):
      isOnline(peer)?"Online":"Offline · messages will be delivered when they return";
    $("personStatus").textContent=online;
    renderMessages();renderChatList();
    if(chatKind==="dm"&&peer)publish({type:"hello",name:me,to:peer,at:Date.now()});
    if(chatKind==="group"&&c.group){
      for(const m of c.group.members)if(lower(m)!==lower(me))publish({type:"hello",name:me,to:m,group:c.group.id,at:Date.now()});
      flushPending();
    }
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
      else box.querySelector(".file-msg").textContent="File message — resend to download";
    }else{
      const body=document.createElement("div");body.className="body";body.textContent=m.body||"";b.append(body);
    }
    const small=document.createElement("small");
    const tick=mine?(m.status==="delivered"?'<span class="tick">✓✓</span>':'<span class="tick pending">✓</span>'):"";
    small.innerHTML=esc(mine?"You":m.sender)+" · "+esc(timeLabel(m.created_at))+tick;
    b.append(small);
    return b;
  }
  function storeMessage(m){
    if(!m||!m.id)return false;
    if(messageStore.some(x=>x.id===m.id))return false;
    messageStore.push(m);
    if(messageStore.length>4000)messageStore=messageStore.slice(-4000);
    saveMessages();
    const k=messageKey(m);
    if(k&&k!==selected&&lower(m.sender)!==lower(me)){unread[k]=(unread[k]||0)+1;saveUnread()}
    renderChatList();
    if(k&&k===selected)renderMessages();
    return true;
  }
  function messageKey(m){
    if(m.group)return "grp:"+m.group;
    if(lower(m.sender)===lower(AI_NAME)||lower(m.recipient)===lower(AI_NAME))return AI_KEY;
    const other=lower(m.sender)===lower(me)?m.recipient:m.sender;
    return other?"dm:"+lower(other):null;
  }
  function updateBubble(id){
    const safeId=String(id).replace(/["\\]/g,"\\$&");
    const old=document.querySelector('[data-message-id="'+safeId+'"]');
    if(!old){renderMessages();return}
    const m=messageStore.find(x=>x.id===id);
    if(!m)return;
    old.replaceWith(bubbleEl(m));
  }

  // ---------- sending & offline queue ----------
  function targetOnline(recipient,group){
    if(group){const g=groupOf(group);return !!(g&&g.members.some(n=>lower(n)!==lower(me)&&isOnline(n)))}
    return isOnline(recipient);
  }
  function queuePacket(obj,key,file,trId){
    const record={obj,key,file,trId};
    if(!pending.some(x=>x.obj&&x.obj.id===obj.id&&x.obj.type===obj.type))pending.push(record);
    if(pending.length>200)pending.splice(0,50);
    savePending();
  }
  function flushPending(){
    if(!connected)return;
    const rest=[];
    for(const item of pending){
      if(!targetOnline(item.key.recipient,item.key.group)){rest.push(item);continue}
      if(item.obj.type==="chat")publish(item.obj);
      else if(item.obj.type==="file-start"){
        publish(item.obj);
        if(item.file&&item.trId)sendChunks(item.file,item.trId).catch(()=>{});
      }else publish(item.obj);
    }
    pending=rest;savePending();
  }
  async function sendText(body,quoted){
    const text=String(body||"").trim();if(!text||!selected)return;
    const recipient=chatKind==="dm"?(allChats().find(c=>c.key===selected)||{}).peer:null;
    const group=chatKind==="group"?selected.slice(4):null;
    const msg={id:uid("m_"),type:"text",sender:me,recipient:chatKind==="ai"?AI_NAME:recipient,group:group||undefined,
      room,body:text,quoted:quoted?{sender:quoted.sender,body:String(quoted.body||"").slice(0,200)}:undefined,
      created_at:nowIso(),status:targetOnline(recipient,group)?"sent":"pending"};
    storeMessage(msg);
    if(selected===messageKey(msg))updateBubble(msg.id);
    if(chatKind==="ai"){aiRespond(msg);return}
    const enc=await encText(JSON.stringify({body:msg.body,quoted:msg.quoted}));
    const pkt={type:"chat",id:msg.id,sender:me,recipient:msg.recipient,group:msg.group,room,enc,created_at:msg.created_at};
    const key={recipient:msg.recipient,group:msg.group};
    if(!publish(pkt)){status("Not connected. Message saved locally; will send when online.","warn");queuePacket(pkt,key)}
    else if(!targetOnline(recipient,group))queuePacket(pkt,key);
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
    const msg={id:"file_"+id,type:"file",transferId:id,sender:me,recipient,group:group||undefined,room,
      filename:file.name,size:file.size,mime:tr.mime,created_at:nowIso(),status:targetOnline(recipient,group)?"sent":"pending"};
    storeMessage(msg);updateBubble(msg.id);
    const encMeta=await encText(JSON.stringify({name:file.name,size:file.size,mime:tr.mime,chunkSize:CHUNK_SIZE}));
    const pkt={type:"file-start",id,sender:me,recipient,group:group||undefined,room,encMeta,created_at:msg.created_at};
    const key={recipient,group};
    const ok=publish(pkt);
    if(!ok){tr.status="waiting";status("Not connected. File queued; will send when online.","warn");queuePacket(pkt,key,file,id);updateBubble(msg.id);return}
    if(!targetOnline(recipient,group)){tr.status="waiting";queuePacket(pkt,key,file,id)}
    await sendChunks(file,id);
  }
  async function sendChunks(file,trId){
    const tr=transfers.get(trId);if(!tr||tr.sending)return;
    tr.sending=true;
    try{
      const enc=cryptoKey;
      for(let seq=0;seq<tr.totalChunks;seq++){
        if(tr.cancelled||!me){tr.status="cancelled";updateTransferProgress(tr);return}
        if(!(await waitConnected(300000))){tr.status="waiting";updateTransferProgress(tr);return}
        if(!targetOnline(tr.recipient,tr.group)){tr.status="waiting";updateTransferProgress(tr);return}
        const bytes=new Uint8Array(await file.slice(seq*CHUNK_SIZE,Math.min((seq+1)*CHUNK_SIZE,file.size)).arrayBuffer());
        const e=await encWith(enc,bytes);
        publish({type:"file-chunk",id:trId,seq,enc:e});
        tr.received=seq+1;
        if(seq%4===0){updateTransferProgress(tr);await new Promise(r=>setTimeout(r,10))}
      }
      tr.status="done";updateTransferProgress(tr);
      const msg=messageStore.find(m=>m.transferId===trId);if(msg&&selected===messageKey(msg))updateBubble(msg.id);
    }finally{tr.sending=false}
  }
  function waitConnected(ms){return new Promise(res=>{if(connected)return res(true);const t=Date.now(),i=setInterval(()=>{if(connected){clearInterval(i);res(true)}else if(Date.now()-t>ms){clearInterval(i);res(false)}},500)})}

  // ---------- delete / forward / reply ----------
  function deleteForMe(m){
    const msg=messageStore.find(x=>x.id===m.id);if(!msg)return;
    msg.deletedFor=msg.deletedFor||[];
    if(!msg.deletedFor.includes(lower(me)))msg.deletedFor.push(lower(me));
    saveMessages();renderMessages();renderChatList();
  }
  function deleteForEveryone(m){
    const msg=messageStore.find(x=>x.id===m.id);if(!msg)return;
    msg.deleted="everyone";msg.body="";msg.quoted=null;delete msg.transferId;
    saveMessages();updateBubble(msg.id);renderChatList();
    const pkt={type:"delete",id:uid("d_"),targetId:m.id,sender:me,recipient:msg.recipient,group:msg.group,room};
    if(!publish(pkt))queuePacket(pkt,{recipient:msg.recipient,group:msg.group});
  }
  let replyTo=null;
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
            const tr=transfers.get(m.transferId);
            if(tr&&tr.file&&tr.file.size<=MEMORY_FILE_LIMIT){openChat(t.key);sendFile(tr.file)}
            else alert("This file is no longer in memory to forward. Ask the sender to resend it.");
          }else{
            openChat(t.key);
            sendText(m.body,null).catch(()=>{});
          }
        });
        box.append(row);
      }
      return box;
    });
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
      tr.ui.msg.textContent=tr.status==="done"?"Sent ✓":tr.status==="waiting"?"Waiting for recipient to come online":tr.status==="cancelled"?"Cancelled":"Sending "+pct+"%";
      if(tr.status==="done"||tr.status==="cancelled")tr.ui.actions.innerHTML="";
      return;
    }
    if(tr.status==="complete"){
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
      if(tr.received>=tr.totalChunks)await finishIncoming(tr);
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
        const parts=[];for(let i=0;i<tr.totalChunks;i++){const p=tr.parts.get(i);if(p)parts.push(p)}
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

  // ---------- incoming packets ----------
  async function handlePacket(pk){
    if(!pk||typeof pk!=="object")return;
    if(pk.type==="room-key-change"){
      const raw=await decText(pk.encOld);if(!raw)return;
      try{
        const info=JSON.parse(raw);
        if(info&&info.newKey){setRoomPassword(info.newKey);status("Room key updated by master.","ok");$("appMasterResult").textContent="Room key updated by master."}
      }catch{}
      return;
    }
    if(pk.type==="hello"){
      const n=trim(pk.name);if(!isValidName(n)||lower(n)===lower(me))return;
      const seen=!peers.has(lower(n));
      addPeer(n);
      if(seen||(pk.to&&lower(pk.to)===lower(me))){
        sayHello();publishGroupsFor(n);publishHistoryFor(n);flushPending();
      }
      return;
    }
    if(pk.type==="delivered"){
      const msg=messageStore.find(m=>m.id===pk.id);
      if(msg&&msg.status!=="delivered"){msg.status="delivered";saveMessages();updateBubble(msg.id)}
      pending=pending.filter(x=>x.obj.id!==pk.id);
      return;
    }
    if(pk.type==="delete"){
      const msg=messageStore.find(m=>m.id===pk.targetId);
      if(!msg||lower(msg.sender)!==lower(pk.sender))return;
      msg.deleted="everyone";msg.body="";msg.quoted=null;delete msg.transferId;
      saveMessages();updateBubble(msg.id);renderChatList();
      return;
    }
    if(pk.type==="group-create"||pk.type==="group-update"){
      const raw=await decText(pk.enc);if(!raw)return;
      let g;try{g=JSON.parse(raw)}catch{return}
      if(!g||!g.id||!Array.isArray(g.members)||!isMember(g,me))return;
      const idx=groups.findIndex(x=>x.id===g.id);
      if(idx<0)groups.push(g);else groups[idx]=g;
      saveGroups();renderChatList();
      if(selected==="grp:"+g.id)openChat(selected);
      return;
    }
    if(pk.type==="history"){
      const from=trim(pk.name),to=trim(pk.to);
      if(lower(to)!==lower(me)||!isValidName(from))return;
      const raw=await decText(pk.enc);if(!raw)return;
      let list;try{list=JSON.parse(raw)}catch{return}
      addPeer(from);
      let changed=false;
      for(const m of (list||[])){
        if(!m||!m.id||m.room!==room)continue;
        if(!isForMe(m))continue;
        if(storeMessage(Object.assign({},m,{status:m.status||"delivered"})))changed=true;
      }
      if(changed&&selected)renderMessages();
      for(const m of (list||[]))if(m&&m.type==="file"&&m.transferId&&lower(m.sender)!==lower(me)){
        if(!transfers.has(m.transferId)){
          transfers.set(m.transferId,{id:m.transferId,direction:"in",name:m.filename,size:m.size,mime:m.mime,
            chunkSize:CHUNK_SIZE,totalChunks:Math.ceil((m.size||0)/CHUNK_SIZE),parts:new Map(),queue:new Map(),nextSeq:0,
            received:0,writer:null,status:"waiting",sender:m.sender,recipient:me,group:m.group,room});
        }
        publish({type:"file-request",id:m.transferId,from:me,to:m.sender});
      }
      flushPending();return;
    }
    if(pk.type==="chat"){
      const s=trim(pk.sender);if(!isValidName(s)||lower(s)===lower(me))return;
      if(pk.group&&!isMember(groupOf(pk.group),me))return;
      if(!pk.group&&lower(pk.recipient)!==lower(me))return;
      const raw=await decText(pk.enc);if(!raw)return;
      let content;try{content=JSON.parse(raw)}catch{return}
      const msg={id:String(pk.id||uid("m_")),type:"text",sender:s,recipient:me,group:pk.group||undefined,room,
        body:String(content.body||"").slice(0,4000),quoted:content.quoted,created_at:pk.created_at||nowIso(),status:"delivered"};
      addPeer(s);
      if(storeMessage(msg)){if(selected===messageKey(msg))renderMessages()}
      publish({type:"delivered",id:msg.id,from:me,to:s});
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
        filename:tr.name,size:tr.size,mime:tr.mime,created_at:tr.created_at,status:"delivered"};
      addPeer(s);storeMessage(msg);
      if(selected===messageKey(msg))renderMessages();
      if(tr.totalChunks===0)await finishIncoming(tr);
      return;
    }
    if(pk.type==="file-chunk"){
      const tr=transfers.get(String(pk.id||""));
      if(!tr||tr.direction!=="in"||tr.status!=="receiving")return;
      const seq=Number(pk.seq);if(!Number.isInteger(seq)||seq<0||seq>=tr.totalChunks)return;
      const bytes=await decWith(cryptoKey,pk.enc);if(!bytes)return;
      if(tr.writer){if(tr.queue.has(seq))return;tr.queue.set(seq,bytes);await flushOrderedChunks(tr)}
      else if(!tr.parts.has(seq))tr.parts.set(seq,bytes);else return;
      tr.received++;updateTransferProgress(tr);
      if(tr.received>=tr.totalChunks)await finishIncoming(tr);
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
  function isForMe(m){
    if(m.group)return isMember(groupOf(m.group),me);
    return lower(m.recipient)===lower(me)||lower(m.sender)===lower(me);
  }
  async function publishHistoryFor(name){
    const relevant=messageStore.filter(m=>m.room===room&&!m.deleted&&
      (!m.group? (lower(m.sender)===lower(name)||lower(m.recipient)===lower(name)) : isMember(groupOf(m.group),name))
    ).slice(-100);
    if(!relevant.length)return;
    const enc=await encText(JSON.stringify(relevant));
    if(enc)publish({type:"history",name:me,to:name,room,enc});
  }
  async function publishGroupsFor(name){
    const mine=groups.filter(g=>isMember(g,name));
    for(const g of mine){
      const enc=await awaitEnc(g);
      if(enc)publish({type:"group-update",id:uid("p_"),enc});
    }
  }

  // ---------- AI auto-chat ----------
  function aiRespond(msg){
    setTimeout(async()=>{
      const text=await getAiReply(msg.body);
      const reply={id:uid("m_"),type:"text",sender:AI_NAME,recipient:me,room,body:text,created_at:nowIso(),status:"delivered"};
      if(storeMessage(reply)&&selected===AI_KEY)renderMessages();
    },500);
  }
  async function getAiReply(text){
    const provider=getLS("ic_v4_ai_provider",""),key=getLS("ic_v4_ai_key","");
    if(provider&&key){
      try{
        const sys="You are Dragon AI inside Infinity Chatting. Be helpful, friendly and concise.";
        let url,opt;
        if(provider==="gemini"){
          url="https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key="+encodeURIComponent(key);
          opt={method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({systemInstruction:{parts:[{text:sys}]},contents:[{parts:[{text}]}]})};
        }else{
          url="https://openrouter.ai/api/v1/chat/completions";
          opt={method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+key},body:JSON.stringify({model:key.startsWith("sk-or-")?"openai/gpt-4o-mini":getLS("ic_v4_ai_model","openai/gpt-4o-mini"),messages:[{role:"system",content:sys},{role:"user",content:text}]})};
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
      if(m){const a=m[1]===""||m[1]==="+"?1:m[1]==="-"?-1:Number(m[1]);const b=Number(m[2].replace(/\s/g,""));const c=Number(m[3]);const x=(c-b)/a;return "For "+eq[1]+": x = "+x+" ✓";}
    }
    if(/^[\d\s+\-*/().%^]+$/.test(t)&&/[+\-*/^]/.test(t)){
      try{const safe=t.replace(/\^/g,"**");const v=Function('"use strict";return ('+safe+')')();if(typeof v==="number"&&isFinite(v))return t+" = "+v+" ✓"}catch{}
    }
    if(/thank/.test(L))return "You're welcome! 🐉 Tap ✨ AI any time to chat again.";
    if(/bye|goodbye/.test(L))return "See you soon! Your Infinity Chatting history is saved under your name.";
    return "Got it: \""+t.slice(0,160)+"\" 🐉 I'm replying in offline auto-chat mode. Add an AI API key in Edit Profile → AI Auto-chat for full AI answers.";
  }

  // ---------- master / password ----------
  async function changeRoomKey(newKey,source){
    const clean=String(newKey||"").trim();
    if(clean.length<4||clean.length>64)return "Use 4-64 characters for the room key.";
    const typedRoom=trim($("roomCode").value)||room;
    const typedKey=trim($("roomKey").value)||roomPassword();
    if(!typedRoom||!typedKey)return "Type the current room code and room key first.";
    const oldKey=cryptoKey||await deriveKey(typedKey,typedRoom);
    const notice=await encWith(oldKey,new TextEncoder().encode(JSON.stringify({newKey:clean})));
    cryptoKey=await deriveKey(clean,typedRoom);
    setLS("ic_v4_room_key",clean);
    try{localStorage.setItem(ROOM_PASS_KEY,clean)}catch{}
    publishOn({type:"room-key-change",encOld:notice},me?client:loginClient,"infinitychat/v4/"+slug(typedRoom)+"/messages");
    if(loginClient)loginClient.end(true);
    const res="Room key changed to: "+clean+" . Tell friends who are offline.";
    if(source==="app")$("appMasterResult").textContent=res;else $("masterResult").textContent=res;
    return "";
  }

  // ---------- modals ----------
  function openModal(title,build){
    activeModal=build;
    $("modalTitle").textContent=title;
    const body=$("modalBody");body.innerHTML="";body.append(build());
    $("modal").classList.remove("hidden");
  }
  function closeModal(){$("modal").classList.add("hidden");activeModal=null}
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
        contacts.add(n);saveContacts();closeModal();openChat("dm:"+lower(n));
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
      b.addEventListener("click",async()=>{
        const gn=trim(n.input.value);if(gn.length<2){alert("Enter a group name.");return}
        const members=[me,...[...checks.entries()].filter(([,c])=>c.checked).map(([k])=>k)];
        const g={id:uid("g_"),name:gn,members,createdBy:me,created_at:nowIso(),avatar:"./ball-top.png"};
        groups.push(g);saveGroups();
        const enc=await awaitEnc(g);if(enc)publish({type:"group-create",id:uid("p_"),enc});
        closeModal();openChat("grp:"+g.id);
      });
      box.append(b);return box;
    });
  }
  async function awaitEnc(obj){try{return await encText(JSON.stringify(obj))}catch{return null}}
  function openGroupInfo(){
    const g=groupOf(selected&&selected.slice(4));if(!g)return;
    openModal("Group info",()=>{
      const box=document.createElement("div");
      const n=modalInput("Group name",g.name,"text",g.name);box.append(n.wrap);
      const save=document.createElement("button");save.className="primary full";save.textContent="Rename group";
      save.addEventListener("click",async()=>{
        const nv=trim(n.input.value);if(nv.length<2)return;
        g.name=nv;saveGroups();const enc=await awaitEnc(g);if(enc)publish({type:"group-update",enc});
        closeModal();openChat(selected);
      });box.append(save);
      const lbl=document.createElement("div");lbl.className="note";lbl.style.marginTop="12px";lbl.textContent="Members:";box.append(lbl);
      const chips=document.createElement("div");chips.className="members-chips";
      for(const m of g.members){
        const c=document.createElement("span");c.className="chip";c.textContent=m+(m===me?" (you)":"");chips.append(c);
        if(lower(m)!==lower(me)&&lower(g.createdBy)===lower(me)){
          const x=document.createElement("button");x.className="mini ghost";x.textContent="×";x.title="Remove "+m;
          x.addEventListener("click",async()=>{
            g.members=g.members.filter(z=>lower(z)!==lower(m));saveGroups();
            const enc=await awaitEnc(g);if(enc)publish({type:"group-update",enc});openGroupInfo();renderChatList();
          });c.append(" ",x);
        }
      }
      box.append(chips);
      if(lower(g.createdBy)===lower(me)){
        const add=modalInput("Add member by name","e.g. Sam");
        box.append(add.wrap);
        const ab=document.createElement("button");ab.className="neon-btn full";ab.textContent="Add to group";
        ab.addEventListener("click",async()=>{
          const nm=trim(add.input.value);
          if(!isValidName(nm)){alert("Invalid name");return}
          if(!g.members.some(x=>lower(x)===lower(nm))){g.members.push(nm);saveGroups();const enc=await awaitEnc(g);if(enc)publish({type:"group-update",enc})}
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
      const lbl=document.createElement("div");lbl.className="note";lbl.textContent="Choose an avatar:";box.append(lbl);
      const picks=document.createElement("div");picks.className="avatar-picks";
      for(const a of AVATARS){
        const img=document.createElement("img");img.src="./"+a;img.alt=a;
        if(p.avatar==="./"+a||p.avatar===a)img.classList.add("sel");
        img.addEventListener("click",()=>{picks.querySelectorAll("img").forEach(x=>x.classList.remove("sel"));img.classList.add("sel");chosenAvatar="./"+a});
        picks.append(img);
      }
      let chosenAvatar=p.avatar||"./ball-dragon.png";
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
      const mc=modalInput("Master code (required to change password)","Master code","password","");box.append(mc.wrap);
      const pb=document.createElement("button");pb.className="neon-btn full";pb.textContent="Update password";
      pb.addEventListener("click",()=>{
        if(!isMaster(mc.input.value)){alert("Incorrect master code.");return}
        const np=trim(pw.input.value);if(np.length<4){alert("Use at least 4 characters.");return}
        saveProfile(me,{password:np});pw.input.value="";mc.input.value="";alert("Password updated for "+me+".");
      });box.append(pb);
      box.append(document.createElement("hr"));
      const aiProv=modalInput("AI auto-chat provider","gemini or openrouter","text",getLS("ic_v4_ai_provider",""));
      const aiKey=modalInput("AI API key (optional — offline replies work without it)","API key","password",getLS("ic_v4_ai_key",""));
      box.append(aiProv.wrap,aiKey.wrap);
      const aiSave=document.createElement("button");aiSave.className="neon-btn full";aiSave.textContent="Save AI auto-chat settings";
      aiSave.addEventListener("click",()=>{setLS("ic_v4_ai_provider",trim(aiProv.input.value));setLS("ic_v4_ai_key",trim(aiKey.input.value));closeModal()});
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
  $("loginForm").addEventListener("submit",(e)=>{
    e.preventDefault();$("loginError").textContent="";
    const name=trim($("displayName").value),pass=$("myPassword").value,r=trim($("roomCode").value),rk=$("roomKey").value;
    if(!isValidName(name)){$("loginError").textContent="Use 2-24 letters, numbers, spaces, dots, underscores or hyphens for your name.";return}
    if(!isValidRoom(r)){$("loginError").textContent="Room code must be 2-32 letters, numbers, spaces or . _ -";return}
    if(pass.length<4){$("loginError").textContent="Type a password of at least 4 characters for this name.";return}
    if(lower(trim(pass))===lower(MASTER_CODE)){$("loginError").textContent="Master code goes in ⚙ Master code below, not in your password.";return}
    if(!rk){$("loginError").textContent="Type the shared room key (ask the room owner).";return}
    const ps=loadProfiles(),k=slug(name),prof=ps[k];
    if(prof&&prof.password&&prof.password!==pass){$("loginError").textContent="Incorrect password for "+name+". Use ⚙ Master code (or 232722) to reset it.";return}
    if(!prof)saveProfile(name,{password:pass});
    me=name;room=r;
    setLS(ROOM_KEY,r);try{localStorage.setItem(ROOM_PASS_KEY,rk)}catch{}
    messageStore=loadMessages();contacts=loadContacts();groups=loadGroups();unread=loadUnread();pending=loadPending();
    peers.clear();transfers.clear();
    setSession({me,room});
    appView();connect().catch(err=>status(err.message||"Could not connect.","bad"));
  });
  $("roomCode").addEventListener("input",()=>{if(!$("app").classList.contains("hidden"))return;clearTimeout(loginDebounce);loginDebounce=setTimeout(startLoginListener,500)});
  $("roomKey").addEventListener("input",()=>{if(!$("app").classList.contains("hidden"))return;clearTimeout(loginDebounce);loginDebounce=setTimeout(startLoginListener,500)});

  $("ownerToggle").addEventListener("click",()=>{$("ownerPanel").classList.toggle("hidden");$("ownerToggle").textContent=$("ownerPanel").classList.contains("hidden")?"⚙ Master code (reset password / room key)":"⚙ Hide master settings"});
  $("masterCode").addEventListener("input",()=>{
    const ok=isMaster($("masterCode").value);ownerUnlocked=ok;
    $("masterFields").classList.toggle("hidden",!ok);
    $("masterError").textContent=trim($("masterCode").value)&&!ok?"Incorrect master code.":"";
  });
  $("resetPassBtn").addEventListener("click",()=>{
    const nm=trim($("resetName").value),np=trim($("resetNewPassword").value);
    const ps=loadProfiles(),k=slug(nm);
    if(!nm||!ps[k]){$("masterResult").textContent="No saved profile found with that exact name on this device.";return}
    if(np.length<4){$("masterResult").textContent="Type the new password for that name (4+ chars), then press Reset.";return}
    ps[k].password=np;saveProfiles(ps);$("masterResult").textContent="Password reset for "+nm+".";
    $("resetName").value="";$("resetNewPassword").value="";
  });
  $("ownerKeyBtn").addEventListener("click",async()=>{
    if(lower(trim($("masterCode").value))!==lower(MASTER_CODE)){$("masterResult").textContent="Only the master code can change the room key.";return}
    const err=await changeRoomKey($("ownerNewKey").value,"login");
    if(err)$("masterResult").textContent=err;else $("ownerNewKey").value="";
  });
  $("ownerAppToggle").addEventListener("click",()=>$("ownerAppPanel").classList.toggle("hidden"));
  $("appMasterCode").addEventListener("input",()=>{
    const ok=lower(trim($("appMasterCode").value))===lower(MASTER_CODE);appOwnerUnlocked=ok;
    $("appMasterFields").classList.toggle("hidden",!ok);
    $("appMasterError").textContent=trim($("appMasterCode").value)&&!ok?"Incorrect master code.":"";
  });
  $("appKeyBtn").addEventListener("click",async()=>{
    if(lower(trim($("appMasterCode").value))!==lower(MASTER_CODE)){$("appMasterResult").textContent="Only the master code can change the room key.";return}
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
    messageStore=messageStore.filter(m=>messageKey(m)!==selected);saveMessages();renderMessages();renderChatList();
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
    client=null;connected=false;transfers.forEach(tr=>{tr.cancelled=true;if(tr.writer){try{tr.writer.abort()}catch{}}});transfers.clear();
    me="";selected="";room="";messageStore=[];contacts=new Set();groups=[];unread={};peers.clear();pending=[];savePending();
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
    sayHello();flushPending();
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
    if(s&&s.me&&s.room&&isValidName(s.me)&&isValidRoom(s.room)&&profileOf(s.me)){
      me=s.me;room=s.room;
      messageStore=loadMessages();contacts=loadContacts();groups=loadGroups();unread=loadUnread();pending=loadPending();
      appView();connect().catch(e=>status(e.message||"Could not connect.","bad"));
    }else{
      // Never prefill name, personal password, room code or room key — the user types them.
      try{$("displayName").value="";$("myPassword").value="";$("roomCode").value="";$("roomKey").value=""}catch{}
      loginView();
    }
  })();
})();
