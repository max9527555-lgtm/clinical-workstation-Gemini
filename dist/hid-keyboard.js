/* Clinical Workstation Web Bluetooth -> ESP32-S3 3-in-1 (USB-MSC + USB-CDC + USB-HID) controller (v5). */
(function(g){
'use strict';

const NUS_SERVICE='6e400001-b5a3-f393-e0a9-e50e24dcca9e';
const NUS_RX_CHAR='6e400002-b5a3-f393-e0a9-e50e24dcca9e';
const NUS_TX_CHAR='6e400003-b5a3-f393-e0a9-e50e24dcca9e';
const STORAGE_KEY='clinical-hid-config-v5';
const MAX_BLE_PACKET=180;

const PRESETS={
 safe:{label:'安全稳妥（默认）',keyMs:25,charMs:35,enterMs:150},
 slow:{label:'极慢老旧机（翻倍）',keyMs:50,charMs:70,enterMs:300},
 fast:{label:'极速现代机',keyMs:15,charMs:20,enterMs:80}
};

const LIMITS={
 keyMs:[10,80,25],
 charMs:[15,120,35],
 enterMs:[50,400,150]
};

const enc=new TextEncoder();
const dec=new TextDecoder();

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

function clamp(v,lo,hi,fb){
 const n=Number(v);
 if(!Number.isFinite(n))return fb;
 return Math.max(lo,Math.min(hi,Math.round(n)));
}

function detectPreset(c){
 for(const [id,p] of Object.entries(PRESETS)){
  if(c.keyMs===p.keyMs&&c.charMs===p.charMs&&c.enterMs===p.enterMs)return id;
 }
 return 'custom';
}

function loadConfig(){
 const base={mode:'auto',helperType:false,preset:'safe',keyMs:25,charMs:35,enterMs:150};
 try{
  const raw=localStorage.getItem(STORAGE_KEY)||localStorage.getItem('clinical-hid-config-v4')||localStorage.getItem('clinical-hid-config-v3')||'null';
  const saved=JSON.parse(raw);
  if(saved&&typeof saved==='object'){
   base.mode=saved.mode==='gbk'?'gbk':'auto';
   base.helperType=Boolean(saved.helperType);
   for(const k of Object.keys(LIMITS)){
    const [lo,hi,fb]=LIMITS[k];
    base[k]=clamp(saved[k],lo,hi,fb);
   }
   base.preset=detectPreset(base);
  }
 }catch(e){}
 return base;
}

function saveConfig(){
 config.preset=detectPreset(config);
 try{localStorage.setItem(STORAGE_KEY,JSON.stringify(config));}catch(e){}
}

let config=loadConfig();
let device=null,server=null,rxChar=null,txChar=null;
let status='disconnected';
let msgSeq=1;
let pendingAck=null;
let pendingDone=null;
let lastProgress='';
let rafPending=false;
let pendingPct=null;

function $(id){return document.getElementById(id);}
function notifyToast(msg){
 const n=$('notice');
 if(!n)return;
 n.textContent=msg;
 n.style.display='block';
 clearTimeout(notifyToast._t);
 notifyToast._t=setTimeout(()=>{n.style.display='none';},4500);
}

function openDialogEl(d){
 if(!d||d.open)return;
 if(typeof d.showModal==='function')d.showModal();
 else{d.setAttribute('open','');d.classList.add('dialog-fallback-open');}
}

function closeDialogEl(d){
 if(!d)return;
 if(typeof d.close==='function'){if(d.open)d.close();}
 else{d.removeAttribute('open');d.classList.remove('dialog-fallback-open');}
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

function scheduleProgressDom(msg,pct){
 lastProgress=msg;
 pendingPct=pct;
 if(rafPending)return;
 rafPending=true;
 requestAnimationFrame(()=>{
  rafPending=false;
  const statusMsg=$('hidStatusMsg');
  if(statusMsg)statusMsg.textContent=lastProgress;
  const bar=$('hidProgress');
  if(bar&&pendingPct!==null)bar.value=pendingPct;
 });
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
 const testBtn=$('hidTestBtn');
 if(testBtn){testBtn.hidden=!isConnected();testBtn.disabled=status==='sending';}
 const abortBtn=$('hidAbortBtn');
 if(abortBtn)abortBtn.hidden=status!=='sending';
 const quickSend=$('hidQuickSend');
 if(quickSend)quickSend.disabled=status==='sending';
 const statusMsg=$('hidStatusMsg');
 if(statusMsg&&lastProgress)statusMsg.textContent=lastProgress;

 const rAuto=$('hidModeAuto'),rGbk=$('hidModeGbk');
 if(rAuto)rAuto.checked=config.mode==='auto';
 if(rGbk)rGbk.checked=config.mode==='gbk';

 const helperSub=$('hidHelperSub');
 if(helperSub)helperSub.hidden=config.mode!=='auto';
 const helperUni=$('hidHelperUnicode');
 if(helperUni)helperUni.checked=!!config.helperType;

 const speedSec=$('hidSpeedSection');
 if(speedSec)speedSec.hidden=config.mode==='auto';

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
  let msg='硬件端返回异常：'+raw;
  if(raw==='ERR:NO_HELPER')msg='未检测到电脑运行「病历键盘助手.exe」。请打开电脑「此电脑」中开发板自带的 CLINICALHID 只读U盘，双击运行里面的「病历键盘助手.exe」，或切到下方「模式 2：纯硬件 GBK 内码」。';
  const err=Error(msg);
  if(pendingAck){const r=pendingAck;pendingAck=null;clearTimeout(r.timer);r.reject(err);}
  else if(pendingDone){const r=pendingDone;pendingDone=null;clearTimeout(r.timer);r.reject(err);}
 }
}

function onDisconnected(){
 if(txChar){try{txChar.removeEventListener('characteristicvaluechanged',onTxNotify);}catch(e){}}
 rxChar=null;txChar=null;server=null;
 settleWaiters(Error('蓝牙连接已断开'));
 setStatus('disconnected','蓝牙已断开（开发板恢复红色呼吸灯），请重新点击“连接病历键盘”。');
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
 const cmd=`CFG:${config.keyMs},${config.charMs},${config.enterMs}\n`;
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
   txChar.removeEventListener('characteristicvaluechanged',onTxNotify);
   txChar.addEventListener('characteristicvaluechanged',onTxNotify);
   await txChar.startNotifications();
  }catch(e){txChar=null;}
  setStatus('connected','已连接 '+(device.name||'Clinical-Workstation-HID')+'，正在同步参数…');
  if(config.mode!=='auto')await syncTimingToBoard();
  setStatus('connected','已就绪（开发板绿灯呼吸 5 秒后自动熄灭）。所有输入方式均在此页面切换，电脑端绿软无需任何设置。');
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
 if(txChar){try{txChar.removeEventListener('characteristicvaluechanged',onTxNotify);}catch(e){}}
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
 const chars=Array.from(text).length;
 if(config.mode==='auto'){
  return config.helperType?Math.max(15000,Math.ceil(chars*20+6000)):12000;
 }
 const perChar=(config.keyMs*13)+config.charMs+config.enterMs;
 return Math.max(20000,Math.ceil(chars*perChar+10000));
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
  setStatus('sending','正在准备分片数据…');
  if(progressBar){progressBar.hidden=false;progressBar.value=5;}
  if(config.mode!=='auto')await syncTimingToBoard();

  const prefix=config.mode==='auto'?(config.helperType?'TYPE:':'AUTO:'):'GBK:';
  const fullPayload=enc.encode(prefix+text);
  const crcHex=crc32Hex(fullPayload);
  const packets=slicePayloadPackets(id,fullPayload);

  for(let i=0;i<packets.length;i++){
   if(!isConnected())throw Error('传输中途蓝牙已断开');
   await writeChunk(packets[i]);
   const pct=Math.min(85,Math.round(10+(i+1)/packets.length*75));
   scheduleProgressDom(`正在分片传输 ${i+1} / ${packets.length}（单包 ≤ ${MAX_BLE_PACKET}B）…`,pct);
  }

  const endCmd=`E:${id}:${packets.length}:${fullPayload.length}:${crcHex}`;
  const ackPromise=txChar?waitNotification('ack',4000,'等待硬件校验'):null;
  const donePromise=txChar?waitNotification('done',estimateTimeoutMs(text),'等待病历电脑上屏'):null;
  await writeChunk(enc.encode(endCmd));
  if(ackPromise)await ackPromise;

  if(progressBar)progressBar.value=92;
  const modeName=config.mode==='auto'?(config.helperType?'绿软 Unicode 逐字注入':'绿软极速粘贴'):'纯硬件 GBK 内码';
  setStatus('sending',`校验通过，正在以「${modeName}」发送到医院电脑…`);
  notifyToast((sourceLabel?'正在发送「'+sourceLabel+'」':'正在发送到病历电脑'));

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
 const dlLink=location.protocol==='file:'?'':'<a class="outline hid-dl-btn" href="downloads/%E7%97%85%E5%8E%86%E9%94%AE%E7%9B%98%E5%8A%A9%E6%89%8B.exe" download="病历键盘助手.exe">备用下载绿软（14KB）</a>';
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
  +'<h3>蓝牙连接与内置只读U盘说明</h3>'
  +'<p id="hidDeviceName" class="source-note">未配对设备（目标：Clinical-Workstation-HID）</p>'
  +'<div class="actions">'
  +'<button type="button" class="primary" id="hidConnectBtn">连接病历键盘</button>'
  +'<button type="button" class="outline" id="hidTestBtn" hidden>发送测试字（中文测试ABC123）</button>'
  +'<button type="button" class="outline" id="hidDisconnectBtn" hidden>断开连接</button>'
  +'<button type="button" class="outline hid-danger" id="hidAbortBtn" hidden>停止传输</button>'
  +dlLink
  +'</div>'
  +'<progress id="hidProgress" max="100" value="0" hidden></progress>'
  +'<p id="hidStatusMsg" class="source-note" role="status" aria-live="polite">开发板左侧 USB 口插电脑后，打开自动出现的只读U盘「CLINICALHID」双击运行「病历键盘助手.exe」（14KB 零设置后台运行）；灯光：未连蓝牙红灯呼吸 → 连上后 5 秒绿灯呼吸 → 自动熄灭（输入不闪烁）。</p>'
  +'</section>'
  +'<section class="hid-section">'
  +'<h3>输入方式选择（网页端统一控制 · 助手零设置）</h3>'
  +'<div class="hid-modes">'
  +'<div class="hid-mode-group">'
  +'<label class="hid-mode-card"><input type="radio" name="hidMode" id="hidModeAuto" value="auto"><div><strong>模式 1（默认推荐）：内置绿软直传 · 微软拼音/搜狗/Win11记事本全通杀</strong><small>打开开发板自带只读U盘里的「病历键盘助手.exe」（免安装、无任何多余选项），任意中文输入法无需切换，Win7/10/11 全软件 0.1 秒整段秒贴并自动恢复原剪贴板。</small></div></label>'
  +'<label class="hid-sub-check" id="hidHelperSub"><input type="checkbox" id="hidHelperUnicode"><span>若医院老旧 HIS 禁用 Ctrl+V 粘贴，勾选此项改用绿软 Unicode 逐字注入</span></label>'
  +'</div>'
  +'<label class="hid-mode-card"><input type="radio" name="hidMode" id="hidModeGbk" value="gbk"><div><strong>模式 2（严苛内网兜底）：纯硬件免软件 GBK 内码（需切美式键盘）</strong><small>适用于禁止运行任何 exe 的电脑。无需运行U盘程序，直接走纯 USB HID 小键盘输出，将电脑切到「美式英文键盘」后可在 Word、微信、浏览器及传统 HIS 正常输入。</small></div></label>'
  +'</div>'
  +'</section>'
  +'<section class="hid-section" id="hidSpeedSection">'
  +'<h3>模式 2 纯硬件兜底 · 老旧机防丢字速度控制</h3>'
  +'<div class="hid-presets">'
  +'<button type="button" class="outline" data-hid-preset="safe">安全稳妥（默认）</button>'
  +'<button type="button" class="outline" data-hid-preset="slow">极慢老旧机（翻倍）</button>'
  +'<button type="button" class="outline" data-hid-preset="fast">极速现代机</button>'
  +'</div>'
  +'<div class="hid-sliders">'
  +sliderRow('keyMs','单次按键按下与弹起间隔',10,80,5)
  +sliderRow('charMs','单个字符/汉字上屏后等待',15,120,5)
  +sliderRow('enterMs','换行符（Enter）额外停顿',50,400,10)
  +'</div>'
  +'<p class="source-note">参数自动保存在本机浏览器，每次使用模式 2 前自动同步下发给开发板动态生效。</p>'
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

 $('hidCloseBtn').onclick=()=>closeDialogEl(d);
 d.addEventListener('click',e=>{if(e.target===d)closeDialogEl(d);});
 $('hidConnectBtn').onclick=connect;
 $('hidDisconnectBtn').onclick=disconnect;
 $('hidAbortBtn').onclick=abortTransfer;
 $('hidTestBtn').onclick=()=>sendText('中文测试ABC123，。体温38.5℃，BP 126/78mmHg。','测试字');
 $('hidModeAuto').onchange=()=>{config.mode='auto';saveConfig();syncUi();};
 $('hidModeGbk').onchange=()=>{config.mode='gbk';saveConfig();syncUi();};
 $('hidHelperUnicode').onchange=()=>{config.helperType=$('hidHelperUnicode').checked;saveConfig();syncUi();};
 d.querySelectorAll('[data-hid-preset]').forEach(btn=>{
  btn.onclick=()=>{
   const p=PRESETS[btn.dataset.hidPreset];
   if(!p)return;
   Object.assign(config,{keyMs:p.keyMs,charMs:p.charMs,enterMs:p.enterMs,preset:btn.dataset.hidPreset});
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
 openDialogEl(d);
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
