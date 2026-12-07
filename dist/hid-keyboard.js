/* Clinical Workstation Web Bluetooth -> ESP32-S3 USB HID Keyboard controller. */
(function(g){
'use strict';

const NUS_SERVICE='6e400001-b5a3-f393-e0a9-e50e24dcca9e';
const NUS_RX_CHAR='6e400002-b5a3-f393-e0a9-e50e24dcca9e';
const NUS_TX_CHAR='6e400003-b5a3-f393-e0a9-e50e24dcca9e';
const STORAGE_KEY='clinical-hid-config-v1';
const MAX_BLE_PACKET=180;

const PRESETS={
 safe:{label:'安全稳妥（默认）',keyMs:30,charMs:40,enterMs:150,winRMs:800,clipMs:1200},
 slow:{label:'极慢老旧机',keyMs:60,charMs:80,enterMs:300,winRMs:1500,clipMs:2400},
 office:{label:'普通办公机',keyMs:20,charMs:25,enterMs:80,winRMs:500,clipMs:800}
};

const LIMITS={
 keyMs:[15,80,30],
 charMs:[20,120,40],
 enterMs:[50,400,150],
 winRMs:[400,1500,800],
 clipMs:[600,2500,1200]
};

const enc=new TextEncoder();
const dec=new TextDecoder();

// Precompute IEEE 802.3 CRC-32 lookup table (matches firmware calcCrc32)
const CRC_TABLE=(()=>{
 const t=new Uint32Array(256);
 for(let i=0;i<256;i++){
  let c=i;
  for(let b=0;b<8;b++)c=(c&1)?((c>>>1)^0xEDB88320):(c>>>1);
  t[i]=c>>>0;
 }
 return t;
})();

function crc32Hex(bytes){
 let crc=0xFFFFFFFF;
 for(let i=0;i<bytes.length;i++)crc=CRC_TABLE[(crc^bytes[i])&0xFF]^(crc>>>8);
 return ((crc^0xFFFFFFFF)>>>0).toString(16).padStart(8,'0');
}

function bytesToBase64(bytes){
 let bin='';
 for(let i=0;i<bytes.length;i+=8192)bin+=String.fromCharCode(...bytes.subarray(i,i+8192));
 return btoa(bin);
}

function clamp(v,lo,hi,fb){
 const n=Number(v);
 if(!Number.isFinite(n))return fb;
 return Math.max(lo,Math.min(hi,Math.round(n)));
}

function loadConfig(){
 const base={mode:'clip',preset:'safe',keyMs:30,charMs:40,enterMs:150,winRMs:800,clipMs:1200};
 try{
  const saved=JSON.parse(localStorage.getItem(STORAGE_KEY)||'null');
  if(saved&&typeof saved==='object'){
   base.mode=saved.mode==='raw'?'raw':'clip';
   for(const k of Object.keys(LIMITS)){
    const [lo,hi,fb]=LIMITS[k];
    base[k]=clamp(saved[k],lo,hi,fb);
   }
   base.preset=detectPreset(base);
  }
 }catch(e){}
 return base;
}

function detectPreset(c){
 for(const [id,p] of Object.entries(PRESETS)){
  if(c.keyMs===p.keyMs&&c.charMs===p.charMs&&c.enterMs===p.enterMs&&c.winRMs===p.winRMs&&c.clipMs===p.clipMs)return id;
 }
 return 'custom';
}

function saveConfig(){
 config.preset=detectPreset(config);
 try{localStorage.setItem(STORAGE_KEY,JSON.stringify(config));}catch(e){}
}

let config=loadConfig();
let device=null,server=null,rxChar=null,txChar=null;
let status='disconnected'; // 'disconnected' | 'connected' | 'sending'
let msgSeq=1;
let pendingAck=null;
let pendingDone=null;
let lastProgress='';

function $(id){return document.getElementById(id);}
function notifyToast(msg){
 const n=$('notice');
 if(!n)return;
 n.textContent=msg;
 n.style.display='block';
 clearTimeout(notifyToast._t);
 notifyToast._t=setTimeout(()=>{n.style.display='none';},4500);
}

function isSupported(){
 return typeof navigator!=='undefined'&&!!navigator.bluetooth&&typeof navigator.bluetooth.requestDevice==='function';
}

function isConnected(){
 return !!(device&&device.gatt&&device.gatt.connected&&rxChar);
}

function setStatus(next,msg){
 status=next;
 if(msg!==undefined)lastProgress=msg;
 syncUi();
}

function statusLabel(){
 if(status==='sending')return '正在传输';
 if(status==='connected')return '已连接';
 return '未连接';
}

function syncUi(){
 const label=statusLabel();
 const topBtn=$('hidTopBtn');
 if(topBtn){
  topBtn.dataset.state=status;
  const txt=topBtn.querySelector('.hid-top-text');
  if(txt)txt.textContent=status==='disconnected'?'连接病历键盘':'病历键盘·'+label;
  topBtn.setAttribute('aria-label','病历硬件键盘：'+label);
 }
 const navDot=$('hidNavDot');
 if(navDot)navDot.dataset.state=status;

 const badge=$('hidStatusBadge');
 if(badge){badge.textContent=label;badge.dataset.state=status;}
 const devEl=$('hidDeviceName');
 if(devEl)devEl.textContent=isConnected()?(device.name||'Clinical-Workstation-HID'):'未配对设备（目标：Clinical-Workstation-HID）';
 const connectBtn=$('hidConnectBtn');
 if(connectBtn)connectBtn.hidden=isConnected();
 const disconnectBtn=$('hidDisconnectBtn');
 if(disconnectBtn){disconnectBtn.hidden=!isConnected();disconnectBtn.disabled=status==='sending';}
 const abortBtn=$('hidAbortBtn');
 if(abortBtn)abortBtn.hidden=status!=='sending';
 const quickSend=$('hidQuickSend');
 if(quickSend)quickSend.disabled=status==='sending';
 const statusMsg=$('hidStatusMsg');
 if(statusMsg&&lastProgress)statusMsg.textContent=lastProgress;

 // Sync mode radios, presets, sliders if dialog exists
 const rClip=$('hidModeClip'),rRaw=$('hidModeRaw');
 if(rClip)rClip.checked=config.mode==='clip';
 if(rRaw)rRaw.checked=config.mode==='raw';
 document.querySelectorAll('#hidDialog [data-hid-preset]').forEach(btn=>{
  btn.classList.toggle('active',btn.dataset.hidPreset===config.preset);
 });
 for(const k of Object.keys(LIMITS)){
  const inp=$('hid_'+k),val=$('hid_val_'+k);
  if(inp)inp.value=String(config[k]);
  if(val)val.textContent=config[k]+' ms';
 }
}

function settleWaiters(err){
 if(pendingAck){const r=pendingAck;pendingAck=null;clearTimeout(r.timer);r.reject(err);}
 if(pendingDone){const r=pendingDone;pendingDone=null;clearTimeout(r.timer);r.reject(err);}
}

function onTxNotify(ev){
 const raw=dec.decode(ev.target.value||new DataView(new ArrayBuffer(0))).trim();
 if(!raw)return;
 if(raw.startsWith('ACK:RX')||raw==='ACK:CFG'){
  if(pendingAck){const r=pendingAck;pendingAck=null;clearTimeout(r.timer);r.resolve(raw);}
  return;
 }
 if(raw.startsWith('DONE:')||raw.startsWith('ABORTED:')){
  if(pendingDone){const r=pendingDone;pendingDone=null;clearTimeout(r.timer);r.resolve(raw);}
  return;
 }
 if(raw.startsWith('ERR:')){
  const err=Error('硬件端返回异常：'+raw);
  if(pendingAck){const r=pendingAck;pendingAck=null;clearTimeout(r.timer);r.reject(err);}
  else if(pendingDone){const r=pendingDone;pendingDone=null;clearTimeout(r.timer);r.reject(err);}
 }
}

function onDisconnected(){
 rxChar=null;txChar=null;server=null;
 settleWaiters(Error('蓝牙连接已断开'));
 setStatus('disconnected','蓝牙已断开，请重新点击“连接病历键盘”。');
 notifyToast('病历硬件键盘蓝牙已断开');
}

async function writeChunk(bytes){
 if(!isConnected())throw Error('病历键盘未连接');
 if(typeof rxChar.writeValueWithResponse==='function'){
  await rxChar.writeValueWithResponse(bytes);
 }else if(typeof rxChar.writeValue==='function'){
  await rxChar.writeValue(bytes);
 }else{
  await rxChar.writeValueWithoutResponse(bytes);
 }
}

function waitNotification(slot,timeoutMs,label){
 return new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>{
   if(slot==='ack'&&pendingAck)pendingAck=null;
   if(slot==='done'&&pendingDone)pendingDone=null;
   reject(Error(label+'超时，请检查开发板供电与医院电脑 USB 连接'));
  },timeoutMs);
  const entry={resolve,reject,timer};
  if(slot==='ack')pendingAck=entry;else pendingDone=entry;
 });
}

async function syncTimingToBoard(){
 const cmd=`CFG:${config.keyMs},${config.charMs},${config.enterMs},${config.winRMs},${config.clipMs}\n`;
 const ackWait=txChar?waitNotification('ack',3000,'同步速度参数'):null;
 await writeChunk(enc.encode(cmd));
 if(ackWait){try{await ackWait;}catch(e){}}
}

async function connect(){
 if(!isSupported()){
  const tip='当前浏览器不支持 Web Bluetooth（请使用桌面或安卓版 Chrome / Edge，并通过 HTTPS 或 localhost 打开；苹果 iOS Safari 暂不支持原生蓝牙网页 API）。';
  setStatus('disconnected',tip);
  notifyToast('当前浏览器不支持 Web Bluetooth');
  return false;
 }
 if(isConnected())return true;
 try{
  setStatus('disconnected','正在搜索蓝牙设备 Clinical-Workstation-HID…');
  device=await navigator.bluetooth.requestDevice({
   filters:[{namePrefix:'Clinical-Workstation'},{services:[NUS_SERVICE]}],
   optionalServices:[NUS_SERVICE]
  });
  device.removeEventListener('gattserverdisconnected',onDisconnected);
  device.addEventListener('gattserverdisconnected',onDisconnected);
  setStatus('disconnected','正在建立 GATT 连接…');
  server=await device.gatt.connect();
  const svc=await server.getPrimaryService(NUS_SERVICE);
  rxChar=await svc.getCharacteristic(NUS_RX_CHAR);
  try{
   txChar=await svc.getCharacteristic(NUS_TX_CHAR);
   txChar.addEventListener('characteristicvaluechanged',onTxNotify);
   await txChar.startNotifications();
  }catch(e){txChar=null;}
  setStatus('connected','已连接 '+(device.name||'Clinical-Workstation-HID')+'，正在同步延迟参数…');
  await syncTimingToBoard();
  setStatus('connected','已就绪：点击任意病历或段落旁的“发送到病历电脑”即可上屏。');
  notifyToast('病历硬件键盘已连接');
  return true;
 }catch(err){
  rxChar=null;txChar=null;server=null;
  const cancelled=err&&err.name==='NotFoundError';
  setStatus('disconnected',cancelled?'已取消蓝牙设备选择。':'连接失败：'+(err&&err.message?err.message:'未知错误'));
  return false;
 }
}

function disconnect(){
 if(status==='sending')return;
 if(device&&device.gatt&&device.gatt.connected){
  try{device.gatt.disconnect();}catch(e){}
 }
 rxChar=null;txChar=null;server=null;
 setStatus('disconnected','已手动断开病历硬件键盘。');
 notifyToast('已断开病历硬件键盘');
}

async function abortTransfer(){
 if(!isConnected())return;
 try{
  await writeChunk(enc.encode('ABORT\n'));
  setStatus('connected','已发送停止传输指令。');
  notifyToast('已停止当前键盘输出');
 }catch(e){
  setStatus(isConnected()?'connected':'disconnected','停止指令发送失败：'+(e.message||''));
 }
}

function slicePayloadPackets(msgId,payloadBytes){
 // Build packets P:<msgId>:<seq>/<total>:<chunk> each strictly <= MAX_BLE_PACKET (180 bytes)
 // Estimate total first (conservative 150B payload per chunk), then refine once if digit count changes
 let estTotal=Math.max(1,Math.ceil(payloadBytes.length/150));
 let chunks=[];
 for(let pass=0;pass<3;pass++){
  chunks=[];
  let offset=0,seq=0;
  const totalStr=String(estTotal);
  while(offset<payloadBytes.length||chunks.length===0){
   const header=`P:${msgId}:${seq}/${totalStr}:`;
   const headerBytes=enc.encode(header);
   const maxData=MAX_BLE_PACKET-headerBytes.length;
   const slice=payloadBytes.subarray(offset,offset+maxData);
   const pkt=new Uint8Array(headerBytes.length+slice.length);
   pkt.set(headerBytes,0);
   pkt.set(slice,headerBytes.length);
   chunks.push(pkt);
   offset+=slice.length;
   seq++;
   if(offset>=payloadBytes.length)break;
  }
  if(chunks.length===estTotal)break;
  estTotal=chunks.length;
 }
 return chunks;
}

function estimateTimeoutMs(text){
 if(config.mode==='clip'){
  const utf8Len=enc.encode(text).length;
  const segs=Math.max(1,Math.ceil(utf8Len/80));
  const perSeg=config.winRMs+config.clipMs+config.enterMs+(240*config.keyMs*1.6)+2500;
  return Math.max(15000,Math.ceil(segs*perSeg));
 }
 const chars=Array.from(text).length;
 const perChar=(config.keyMs*12)+config.charMs+config.enterMs;
 return Math.max(20000,Math.ceil(chars*perChar+8000));
}

async function sendText(rawText,sourceLabel){
 const text=String(rawText==null?'':rawText).replace(/\r\n/g,'\n').trim();
 if(!text){notifyToast('没有可发送的文本内容');return false;}
 if(status==='sending'){notifyToast('当前正在向病历电脑传输，请等待完成或先停止传输');return false;}
 if(!isConnected()){
  openDialog(text,'请先点击“连接病历键盘”，连接后再点下方“发送到病历电脑”。');
  notifyToast('请先连接病历硬件键盘');
  return false;
 }

 const id=msgSeq++;
 const progressBar=$('hidProgress');
 try{
  setStatus('sending','正在同步延迟参数并准备数据…');
  if(progressBar){progressBar.hidden=false;progressBar.value=5;}
  await syncTimingToBoard();

  const utf8Bytes=enc.encode(text);
  const fullPayload=config.mode==='clip'
   ? enc.encode('CLIP:'+bytesToBase64(utf8Bytes))
   : enc.encode('RAW:'+text);
  const crcHex=crc32Hex(fullPayload);
  const packets=slicePayloadPackets(id,fullPayload);

  for(let i=0;i<packets.length;i++){
   if(!isConnected())throw Error('传输中途蓝牙已断开');
   await writeChunk(packets[i]);
   const pct=Math.min(85,Math.round(10+(i+1)/packets.length*75));
   if(progressBar)progressBar.value=pct;
   setStatus('sending',`正在分片传输 ${i+1} / ${packets.length}（单包 ≤ ${MAX_BLE_PACKET}B）…`);
  }

  const endCmd=`E:${id}:${packets.length}:${fullPayload.length}:${crcHex}`;
  const ackPromise=txChar?waitNotification('ack',4000,'等待硬件校验'):null;
  const donePromise=txChar?waitNotification('done',estimateTimeoutMs(text),'等待病历电脑上屏'):null;
  await writeChunk(enc.encode(endCmd));
  if(ackPromise)await ackPromise;

  if(progressBar)progressBar.value=92;
  const modeName=config.mode==='clip'?'剪贴板极速粘贴':'纯键盘逐字输入';
  setStatus('sending',`校验通过，正在以「${modeName}」向医院电脑输入，请保持病历光标停留在输入框…`);
  notifyToast((sourceLabel?'正在发送「'+sourceLabel+'」':'正在发送到病历电脑')+'，请勿移动电脑光标');

  if(donePromise){
   const res=await donePromise;
   if(progressBar)progressBar.value=100;
   if(String(res).startsWith('ABORTED:')){
    setStatus('connected','传输已手动停止。');
    return false;
   }
  }
  setStatus('connected',`发送完成：共 ${Array.from(text).length} 字（${packets.length} 分片，CRC32 ${crcHex}）。`);
  notifyToast('已发送完成：'+(sourceLabel||'病历内容'));
  return true;
 }catch(err){
  settleWaiters(err);
  const msg=err&&err.message?err.message:'发送失败';
  setStatus(isConnected()?'connected':'disconnected','发送失败：'+msg);
  notifyToast('发送失败：'+msg);
  return false;
 }finally{
  if(progressBar)setTimeout(()=>{if(status!=='sending')progressBar.hidden=true;},2000);
 }
}

function buildDialog(){
 let d=$('hidDialog');
 if(d)return d;
 d=document.createElement('dialog');
 d.id='hidDialog';
 d.setAttribute('aria-labelledby','hidDialogTitle');
 d.innerHTML=
  '<div class="hid-dialog-head">'
  +'<div><h2 id="hidDialogTitle">病历硬件键盘（ESP32-S3）</h2><span id="hidStatusBadge" class="hid-badge" data-state="disconnected">未连接</span></div>'
  +'<button type="button" class="outline" id="hidCloseBtn">关闭</button>'
  +'</div>'
  +(!isSupported()?'<p class="flag hid-compat-note">当前浏览器不支持 Web Bluetooth。请在 Windows 10/11 或安卓端使用 Chrome / Edge，并通过 HTTPS 或本机服务（localhost）打开；苹果 iOS Safari 暂不支持原生网页蓝牙。</p>':'')
  +'<section class="hid-section">'
  +'<h3>蓝牙连接与状态</h3>'
  +'<p id="hidDeviceName" class="source-note">未配对设备（目标：Clinical-Workstation-HID）</p>'
  +'<div class="actions">'
  +'<button type="button" class="primary" id="hidConnectBtn">连接病历键盘</button>'
  +'<button type="button" class="outline" id="hidDisconnectBtn" hidden>断开连接</button>'
  +'<button type="button" class="outline hid-danger" id="hidAbortBtn" hidden>停止传输</button>'
  +'</div>'
  +'<progress id="hidProgress" max="100" value="0" hidden></progress>'
  +'<p id="hidStatusMsg" class="source-note" role="status" aria-live="polite">左侧原生 USB-OTG 口插医院电脑，右侧 CH340 口仅用于烧录/调试。</p>'
  +'</section>'
  +'<section class="hid-section">'
  +'<h3>输入模式切换</h3>'
  +'<div class="hid-modes">'
  +'<label class="hid-mode-card"><input type="radio" name="hidMode" id="hidModeClip" value="clip"><div><strong>模式 1（默认推荐）：剪贴板整段极速粘贴</strong><small>适用于允许 Win+R 的 Windows 电脑，自动分段防运行框截断，彻底免疫乱码，整段上屏。</small></div></label>'
  +'<label class="hid-mode-card"><input type="radio" name="hidMode" id="hidModeRaw" value="raw"><div><strong>模式 2（严苛内网兜底）：纯键盘逐字输入</strong><small>适用于组策略禁用 Win+R / PowerShell 的医院内网电脑，内置完整 GBK 内码与小键盘 Alt 输出，自动开启 NumLock。</small></div></label>'
  +'</div>'
  +'</section>'
  +'<section class="hid-section">'
  +'<h3>老旧 HIS/EMR 保守防丢字速度控制</h3>'
  +'<div class="hid-presets">'
  +'<button type="button" class="outline" data-hid-preset="safe">安全稳妥（默认）</button>'
  +'<button type="button" class="outline" data-hid-preset="slow">极慢老旧机（延迟翻倍）</button>'
  +'<button type="button" class="outline" data-hid-preset="office">普通办公机</button>'
  +'</div>'
  +'<div class="hid-sliders">'
  +sliderRow('keyMs','单次按键按下与弹起间隔',15,80,5)
  +sliderRow('charMs','单个字符/汉字上屏后等待',20,120,5)
  +sliderRow('enterMs','换行符（Enter）额外停顿',50,400,10)
  +sliderRow('winRMs','Win+R 弹出运行框等待',400,1500,50)
  +sliderRow('clipMs','PowerShell 写剪贴板等待',600,2500,50)
  +'</div>'
  +'<p class="source-note">参数自动保存在本机浏览器，每次发送数据前自动同步下发给开发板动态生效。</p>'
  +'</section>'
  +'<section class="hid-section">'
  +'<h3>快捷发送 / 语音转文字上屏区</h3>'
  +'<label class="sr-only" for="hidQuickText">自定义或语音转文字内容</label>'
  +'<textarea id="hidQuickText" placeholder="可直接在此粘贴病历、体格检查、宣教话术，或使用手机/电脑输入法语音转文字后，一键发送到医院病历电脑…"></textarea>'
  +'<div class="actions">'
  +'<button type="button" class="primary" id="hidQuickSend">发送到病历电脑</button>'
  +'<button type="button" class="outline" id="hidQuickClear">清空内容</button>'
  +'</div>'
  +'</section>';
 document.body.appendChild(d);

 $('hidCloseBtn').onclick=()=>d.close();
 d.addEventListener('click',e=>{if(e.target===d)d.close();});
 $('hidConnectBtn').onclick=connect;
 $('hidDisconnectBtn').onclick=disconnect;
 $('hidAbortBtn').onclick=abortTransfer;
 $('hidModeClip').onchange=()=>{config.mode='clip';saveConfig();syncUi();};
 $('hidModeRaw').onchange=()=>{config.mode='raw';saveConfig();syncUi();};
 d.querySelectorAll('[data-hid-preset]').forEach(btn=>{
  btn.onclick=()=>{
   const p=PRESETS[btn.dataset.hidPreset];
   if(!p)return;
   Object.assign(config,{keyMs:p.keyMs,charMs:p.charMs,enterMs:p.enterMs,winRMs:p.winRMs,clipMs:p.clipMs,preset:btn.dataset.hidPreset});
   saveConfig();
   syncUi();
   if(isConnected()&&status!=='sending')syncTimingToBoard().catch(()=>{});
  };
 });
 for(const k of Object.keys(LIMITS)){
  const inp=$('hid_'+k);
  if(inp)inp.oninput=()=>{
   const [lo,hi,fb]=LIMITS[k];
   config[k]=clamp(inp.value,lo,hi,fb);
   saveConfig();
   syncUi();
  };
 }
 $('hidQuickSend').onclick=()=>sendText($('hidQuickText').value,'自定义内容');
 $('hidQuickClear').onclick=()=>{$('hidQuickText').value='';$('hidQuickText').focus();};
 syncUi();
 return d;
}

function sliderRow(key,label,min,max,step){
 return '<div class="hid-slider-row"><div class="hid-slider-meta"><label for="hid_'+key+'">'+label+'</label><span id="hid_val_'+key+'">'+config[key]+' ms</span></div><input type="range" id="hid_'+key+'" min="'+min+'" max="'+max+'" step="'+step+'" value="'+config[key]+'"></div>';
}

function openDialog(prefillText,hintMsg){
 const d=buildDialog();
 if(prefillText!==undefined&&$('hidQuickText'))$('hidQuickText').value=prefillText;
 if(hintMsg)lastProgress=hintMsg;
 syncUi();
 if(!d.open)d.showModal();
}

function initControls(){
 const topBtn=$('hidTopBtn');
 if(topBtn)topBtn.onclick=()=>openDialog();
 const navBtn=$('hidNavBtn');
 if(navBtn)navBtn.onclick=()=>openDialog();
 syncUi();
}

if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',initControls);
else initControls();

g.ClinicalHID={
 connect,
 disconnect,
 abort:abortTransfer,
 sendText,
 openDialog,
 isConnected,
 isSupported,
 getConfig:()=>({...config}),
 getStatus:()=>status,
 _crc32Hex:crc32Hex,
 _slicePackets:slicePayloadPackets
};
})(window);
