/* Hospital medicine: upstream DrugCore/DrugCrypto, original encrypted seed, station UI. */
(function(g){
'use strict';
const C=DrugCore,$=id=>document.getElementById(id),PAGE=18,SEED_URL='medication/seed.js?v=20261201-r3',PINYIN_URL='vendor/pinyin-pro.js';
const database='ClinicalWorkstation-medication-v1:'+new URL('./',location.href).pathname;
let databasePromise,storage=null,storageWarning='',payload=null,key=null,envelope=null,index=[],records=[],recordMap=new Map(),revision=0,generation=0,failure='',excelPromise,depsPromise,searchSignature=null;
let selected=new Set(),query='',category='',form='',page=0,filtered=[],candidate=null,importSequence=0,saving=false;
function element(tag,text,cls){const e=document.createElement(tag);if(text!=null)e.textContent=text;if(cls)e.className=cls;return e;}
function message(text){if($('drugStatus'))$('drugStatus').textContent=text;}
function loadScript(src){return new Promise((resolve,reject)=>{const s=element('script');s.src=src;s.onload=()=>{s.remove();resolve();};s.onerror=()=>{s.remove();reject(Error('无法加载药品组件，请检查网络或保留完整离线文件后重试'));};document.head.append(s);});}
function loadDeps(){if(g.HospitalMedicineSeed&&g.pinyinPro)return Promise.resolve();if(!depsPromise){const tasks=[];if(!g.pinyinPro)tasks.push(loadScript(PINYIN_URL));if(!g.HospitalMedicineSeed)tasks.push(loadScript(SEED_URL));depsPromise=Promise.all(tasks).then(()=>{if(!g.HospitalMedicineSeed||!g.pinyinPro)throw Error('药品组件加载不完整，请刷新后重试');}).catch(err=>{depsPromise=null;throw err;});}return depsPromise;}
function preload(){loadDeps().catch(()=>{});}
function openDatabase(){if(!databasePromise)databasePromise=new Promise((resolve,reject)=>{let r,settled=false;const timer=setTimeout(()=>fail(Error('浏览器未及时允许保存药品更新')),4000);function fail(error){if(settled)return;settled=true;clearTimeout(timer);reject(error);}try{r=indexedDB.open(database,1);}catch(error){fail(error);return;}r.onupgradeneeded=()=>{if(settled){r.transaction.abort();return;}r.result.createObjectStore('vault',{keyPath:'id'});};r.onsuccess=()=>{if(settled){r.result.close();return;}settled=true;clearTimeout(timer);r.result.onversionchange=()=>{r.result.close();databasePromise=null;storage=null;};resolve(r.result);};r.onerror=()=>fail(r.error);r.onblocked=()=>fail(Error('请关闭其他工作站窗口后重新解锁'));}).catch(error=>{databasePromise=null;throw error;});return databasePromise;}
function validateEnvelope(value){if(!value||typeof value.salt!=='string'||typeof value.iv!=='string'||typeof value.cipher!=='string'||value.salt!==g.HospitalMedicineSeed.salt||value.iterations!==g.HospitalMedicineSeed.iterations)throw Error('药品加密资料格式或参数不正确');return value;}
function loadExcel(){if(g.XLSX)return Promise.resolve();if(!excelPromise)excelPromise=new Promise((resolve,reject)=>{const script=element('script'),embedded=$('hospitalExcelSource');function fail(){excelPromise=null;script.remove();reject(Error('Excel组件无法读取，请保留完整离线文件或联网准备网页缓存后重试'));}if(embedded){try{script.textContent=JSON.parse(embedded.textContent);document.head.append(script);script.remove();if(!g.XLSX)throw Error('Excel组件不完整');resolve();}catch(error){fail();}}else{script.src='vendor/xlsx.full.min.js';script.onload=()=>{script.remove();g.XLSX?resolve():fail();};script.onerror=fail;document.head.append(script);}}).catch(error=>{excelPromise=null;throw error;});return excelPromise;}
async function unlock(password){
 const token=++generation;let saved;failure='';try{
 if(!g.crypto||!g.crypto.subtle)throw Error('当前访问地址未启用安全加密环境（需 HTTPS、localhost 或本地文件），无法解锁药品密文。');
 storageWarning='';
 await loadDeps();
 if(token!==generation)throw Error('药品解锁已取消');
 try{storage=await openDatabase();saved=await K.req(storage.transaction('vault').objectStore('vault').get('current'));}
 catch(e){storage=null;storageWarning='当前浏览器无法保存药品更新。本次可查阅内嵌资料，请保留原始 Excel；需要保存时请允许浏览器本地存储。';}
 const source=validateEnvelope(saved||g.HospitalMedicineSeed),derived=await DrugCrypto.derive(password,source.salt,source.iterations);
 let next;try{next=await DrugCrypto.open(derived,source);}catch(e){throw Error('本院药品解锁失败：密码不正确或本机密文损坏，请勿清理现有资料。');}
 C.validatePayload(next);const prepared=C.prepare(next.drugs,pinyinPro.pinyin);
 if(token!==generation)throw Error('药品解锁已取消');
 key=derived;payload=next;envelope=saved||source;index=prepared;selected.clear();category='';form='';page=0;revision++;rebuildRecords();
 return {drugs:payload.drugs.length,rules:payload.rules.length,persistent:!!storage};
 }catch(error){if(token===generation)failure=error.message;throw error;}
}
function lock(){generation++;importSequence++;key=null;payload=null;envelope=null;index=[];records=[];recordMap.clear();selected.clear();filtered=[];candidate=null;query='';category='';form='';page=0;revision++;failure='';searchSignature=null;const dialog=$('drugDataDialog');if(dialog){if(dialog.open)dialog.close();dialog.remove();}}
function rebuildRecords(){
 records=index.map(d=>({id:'hospital-drug-'+d.id,key:'hospital-drug:'+d.id,module:'drugs',moduleKey:'hospital-'+revision+'|drugs',version:'hospital-'+revision,title:d.fields['通用名'],category:d.fields['类别']||'',raw:d.fields,locator:{file:payload.meta.drugs.name,sheet:payload.meta.drugs.sheet||'首个工作表',excelRow:Number(d.id)+2},missingDetails:!['成分','性状','主要功效','适应病症','用法用量','不良反应','禁忌','药物相互作用'].some(k=>d.fields[k]),pinyin:d.pinyin.join(' '),initials:d.pinyin.join(' '),quickFields:['通用名','商品名','别名','拼音全拼','拼音首字母','关键词','主要功效','适应病症','规格','剂型'].map(k=>[k,d.fields[k]||'',['主要功效','适应病症'].includes(k)?60:30])}));
 recordMap=new Map(records.map(r=>[r.key,r]));
}
function filters(id,field,label,value){const select=$(id);select.replaceChildren(new Option(label,''));for(const v of [...new Set(index.map(d=>d.fields[field]).filter(Boolean))].sort((a,b)=>a.localeCompare(b,'zh-CN')))select.add(new Option(v,v));select.value=value;}
function mount(host,initialQuery){
 if(!payload){const warning=element('section',null,'empty');warning.append(element('h1','本院药品暂时无法解锁'),element('p',failure||'请锁定后重新解锁工作站。'),element('p','本机药品资料已保留，请勿清理浏览器数据。其他临床栏目仍可使用。'));const retry=element('button','锁定后重试','outline');retry.type='button';retry.onclick=()=>$('topLock').click();warning.append(retry);host.replaceChildren(warning);return;}
 query=initialQuery||'';page=0;
 host.innerHTML='<div class="welcome"><div><p class="eyebrow">用药查询与核对</p><h1>本院药品</h1><p>药名、拼音、规格，或症状与诊断，使用上方搜索框。</p></div><div class="medicine-header-actions"><button class="outline" id="drugManage" type="button">更新药品 Excel</button><button class="outline" id="drugRuleManage" type="button">更新核对规则</button></div></div><div class="medicine-layout"><section class="medicine-library"><div class="filters" id="filters"><label>类别<select id="drugCategory"></select></label><label>剂型<select id="drugForm"></select></label><button class="text-btn" type="button" id="drugReset">重置筛选</button></div><p class="source-note">症状与诊断仅匹配“主要功效”和“适应病症”，名称匹配优先。详情保留原表字段。</p><div class="result-meta" id="resultMeta" role="status"></div><div id="results"></div><div class="pagination" id="pages"></div></section><aside class="panel medicine-review"><div class="medicine-review-heading"><h2>药品自动核对</h2><span id="drugSelectedCount" class="badge">0 / 5</span><button class="outline" type="button" id="drugToggleCheck" aria-expanded="false" aria-controls="drugCheckBody">展开核对</button></div><div id="drugCheckBody"><p>勾选已开药品，自动核对医院药房规则。</p><div id="drugSelected"></div><button class="text-btn" type="button" id="drugClearSelected">清空已选</button><div id="drugCheckResults" aria-live="polite"></div><p class="source-note">仅核对已导入规则。未命中不代表可以合用；剂量、途径、患者情况与临床指征仍需核实。</p><p class="source-note" id="drugRulesSummary"></p></div></aside></div><p id="drugStatus" class="medicine-status" role="status" aria-live="polite"></p><p id="drugDataSummary" class="source-note"></p>';
 filters('drugCategory','类别','全部类别',category);filters('drugForm','剂型','全部剂型',form);
 $('drugCategory').onchange=e=>{category=e.target.value;page=0;renderResults();};$('drugForm').onchange=e=>{form=e.target.value;page=0;renderResults();};
 $('drugReset').onclick=()=>{query='';category='';form='';page=0;$('searchInput').value='';if($('searchClear'))$('searchClear').hidden=true;$('drugCategory').value='';$('drugForm').value='';renderResults();};
 $('drugManage').onclick=()=>showImport('drugs');$('drugRuleManage').onclick=()=>showImport('rules');$('drugClearSelected').onclick=()=>{selected.clear();renderResults();review();};
 $('drugToggleCheck').onclick=()=>{const expanded=$('drugToggleCheck').getAttribute('aria-expanded')!=='true';$('drugToggleCheck').setAttribute('aria-expanded',String(expanded));$('drugCheckBody').classList.toggle('expanded',expanded);$('drugToggleCheck').textContent=expanded?'收起核对':'展开核对';};
 $('drugDataSummary').textContent=payload.drugs.length+' 条药品资料 · '+payload.meta.drugs.name+' · '+payload.rules.length+' 条药房规则 · '+payload.meta.rules.name+'（'+(envelope===g.HospitalMedicineSeed?'当前使用运行包内置资料':'当前使用本机导入更新')+'）。导入更新加密保存在当前浏览器；不会写回运行包，请保留原 Excel。';
 message(storageWarning);renderResults();review();
}
function search(text){query=text||'';page=0;renderResults();}
function renderResults(){
 if(!payload||!$('results')||!$('drugCategory'))return;
 const signature=JSON.stringify([revision,query,category,form]);if(signature!==searchSignature){filtered=C.search(index,query,category,form);searchSignature=signature;}const pages=Math.ceil(filtered.length/PAGE);page=Math.max(0,Math.min(page,Math.max(0,pages-1)));
 $('resultMeta').textContent='共 '+filtered.length+' 条'+(query?'匹配结果':'资料')+' / '+index.length+' 条药品 · 每页 '+PAGE+' 条';
 const list=element('div',null,'result-list');
 for(const hit of filtered.slice(page*PAGE,(page+1)*PAGE)){
  const d=hit.drug,f=d.fields,card=element('article',null,'medicine-card'+(selected.has(d.id)?' selected':''));const detail=element('button',null,'result');detail.type='button';detail.dataset.record='hospital-drug:'+d.id;
  const top=element('div',null,'result-top');top.append(element('strong',f['通用名']),element('span','查看详情 ↗'));detail.append(top,element('small','商品名：'+(f['商品名']||'原表未提供')+' · '+(f['规格']||'原表未提供规格')),element('small',[f['类别'],f['剂型']].filter(Boolean).join(' / ')));
  if(hit.fields.length){const matched=hit.fields.find(k=>['主要功效','适应病症'].includes(k))||hit.fields[0];detail.append(element('p','命中'+matched+'：'+(f[matched]||hit.label).slice(0,180),'hit'));}
  card.append(detail);const row=element('div',null,'medicine-choice'),choose=element('label'),box=element('input');box.type='checkbox';box.checked=selected.has(d.id);box.setAttribute('aria-label','核对 '+f['通用名']+' '+(f['规格']||''));
  box.onchange=()=>{if(box.checked&&selected.size>=5){box.checked=false;message('最多同时核对 5 种药品，请先移除一项。');return;}box.checked?selected.add(d.id):selected.delete(d.id);card.classList.toggle('selected',box.checked);message(storageWarning);const hits=review();if(hits&&innerWidth<=900){$('drugCheckBody').classList.add('expanded');$('drugToggleCheck').setAttribute('aria-expanded','true');$('drugToggleCheck').textContent='收起核对';}};
  box.dataset.drugId=String(d.id);choose.append(box,document.createTextNode('加入核对'));row.append(choose);card.append(row);list.append(card);
 }
 $('results').replaceChildren(filtered.length?list:element('div','没有找到匹配资料，请缩短关键词或重置筛选。','empty'));
 if(!filtered.length){$('pages').replaceChildren();return;}
 const prev=element('button','上一页','outline'),next=element('button','下一页','outline');prev.type=next.type='button';prev.id='drugPrev';next.id='drugNext';prev.disabled=page===0;next.disabled=page+1>=pages;prev.onclick=()=>{page--;renderResults();};next.onclick=()=>{page++;renderResults();};$('pages').replaceChildren(prev,element('span','第 '+(pages?page+1:0)+' / '+pages+' 页'),next);
}
function review(){
 if(!payload||!$('drugSelected'))return 0;const drugs=index.filter(d=>selected.has(d.id));$('drugSelectedCount').textContent=drugs.length+' / 5';$('drugSelected').replaceChildren();
 for(const d of drugs){const row=element('div',null,'medicine-selected'),name=element('div',d.fields['通用名']);name.append(element('small',d.fields['规格']));const remove=element('button','移除','text-btn');remove.type='button';remove.setAttribute('aria-label','移除 '+d.fields['通用名']);remove.onclick=()=>{selected.delete(d.id);renderResults();review();};row.append(name,remove);$('drugSelected').append(row);}
 const hits=C.check(drugs,payload.rules),area=$('drugCheckResults');area.replaceChildren();
 const panel=area.closest('.medicine-review');panel.classList.toggle('has-rule-hits',hits.length>0);
 let notice=$('drugHitNotice');if(!notice){notice=element('p',null,'medicine-hit-notice');notice.id='drugHitNotice';notice.setAttribute('role','status');panel.insertBefore(notice,$('drugCheckBody'));}notice.hidden=!hits.length;notice.textContent=hits.length?'⚠ 命中 '+hits.length+' 条药品核对规则，请核对下方红色提醒。':'';
 if(drugs.length<2)area.append(element('p','选择 2～5 种药品后，此处自动显示核对结果。','source-note'));
 else if(!hits.length)area.append(element('p','本次未命中已导入规则。这不是合用安全结论；未覆盖的成分、药品或条件仍需人工核查。','flag'));
 for(const hit of hits){const r=hit.rule,section=element('section',null,'medicine-alert');section.append(element('strong','⚠ '+r.type+' · 需核对'),element('p',hit.drugs.map(d=>d.fields['通用名']+'（'+(d.fields['规格']||'')+'）').join(' ＋ ')),element('p','文档原因：'+r.reason));if(r.condition)section.append(element('p','条件 / 范围：'+r.condition));section.append(element('p',payload.meta.rules.name+' · '+r.source+' · '+r.id,'source-note'));const details=element('details');details.append(element('summary','查看文档原文'),element('p',r.quote));section.append(details);area.append(section);}
 $('drugRulesSummary').textContent='当前 '+payload.rules.length+' 条规则 · '+hits.length+' 条命中';return hits.length;
}
function showImport(focusSection){
 if(!payload)return;let dialog=$('drugDataDialog');if(!dialog){dialog=element('dialog');dialog.id='drugDataDialog';dialog.setAttribute('aria-labelledby','drugImportTitle');dialog.innerHTML='<div class="medicine-dialog-heading"><h2 id="drugImportTitle">更新本地药品与核对规则</h2><button class="outline" type="button" id="drugImportClose">关闭</button></div><section id="drugSectionExcel"><h3>药品 Excel 更新</h3><p id="drugVersion"></p><p>读取首个工作表（.xlsx / .xls），支持别名、拼音全拼、拼音首字母及关键词。</p><label>选择药品 Excel<input type="file" id="drugImportFile" accept=".xlsx,.xls"></label><button class="text-btn" id="drugExportExcel" type="button">下载当前药品表</button></section><section id="drugSectionRule"><h3>核对规则 Excel 更新</h3><p id="drugRuleVersion"></p><p>先预览，再整体替换；药品资料和核对规则分别独立更新。</p><label>选择规则 Excel<input type="file" id="drugRuleFile" accept=".xlsx,.xls"></label><button class="text-btn" id="drugRuleTemplate" type="button">下载当前规则表</button></section><div id="drugImportPreview" hidden><h3 id="drugPreviewTitle"></h3><div id="drugPreviewBody"></div><div class="actions"><button type="button" class="outline" id="drugCancelImport">取消预览</button><button type="button" class="primary" id="drugCommitImport">确认更新</button></div></div><p id="drugImportMessage" role="status" aria-live="polite"></p><p class="source-note">药品与规则加密保存在当前浏览器。清理浏览器数据、换浏览器或移动文件夹可能需要重新导入；运行包内的初始资料不改变。</p>';document.body.append(dialog);
  $('drugImportClose').onclick=()=>{if(!saving){cancelImport();dialog.close();}};dialog.addEventListener('cancel',e=>{if(saving)e.preventDefault();else cancelImport();});$('drugCancelImport').onclick=cancelImport;$('drugCommitImport').onclick=commitImport;
  $('drugImportFile').onchange=e=>{preview(e.target.files[0],'drugs');e.target.value='';};$('drugRuleFile').onchange=e=>{preview(e.target.files[0],'rules');e.target.value='';};$('drugExportExcel').onclick=exportDrugs;$('drugRuleTemplate').onclick=exportRules;
 }
 if(!$('drugEncryptedBackup')){const tools=element('section');tools.innerHTML='<h3>药品与规则加密备份</h3><p>备份包含当前药品及规则，保留原访问密码。移动文件夹或更换浏览器前请先导出。</p><div class="actions"><button class="outline" type="button" id="drugEncryptedBackup">导出药品加密备份</button><button class="text-btn" type="button" id="drugResetSeed" hidden>恢复运行包内置资料</button></div><label>恢复药品加密备份<input type="file" id="drugRestoreBackup" accept=".json,application/json"></label>';dialog.insertBefore(tools,$('drugImportPreview'));$('drugEncryptedBackup').onclick=()=>{if(!payload||saving)return;const url=URL.createObjectURL(new Blob([JSON.stringify(encryptedBackup())],{type:'application/json'})),a=element('a');a.href=url;a.download='本院药品与规则-加密备份.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),30000);};$('drugRestoreBackup').onchange=e=>{previewBackup(e.target.files[0]);e.target.value='';};$('drugResetSeed').onclick=previewResetSeed;}
 cancelImport();$('drugImportMessage').textContent=storageWarning||'原始资料在确认成功前保持不变。';versions();
 if($('drugSectionExcel'))$('drugSectionExcel').classList.toggle('active-section',focusSection==='drugs');
 if($('drugSectionRule'))$('drugSectionRule').classList.toggle('active-section',focusSection==='rules');
 dialog.showModal();
 const target=focusSection==='rules'?$('drugSectionRule'):focusSection==='drugs'?$('drugSectionExcel'):null;if(target)target.scrollIntoView({block:'nearest'});
}
function versions(){const date=m=>m.date?' · '+new Date(m.date).toLocaleString('zh-CN'):'';$('drugVersion').textContent=payload.drugs.length+' 条 · '+payload.meta.drugs.name+date(payload.meta.drugs);$('drugRuleVersion').textContent=payload.rules.length+' 条 · '+payload.meta.rules.name+date(payload.meta.rules);if($('drugResetSeed'))$('drugResetSeed').hidden=envelope===g.HospitalMedicineSeed;}
function cancelImport(){importSequence++;candidate=null;if($('drugImportPreview')){$('drugImportPreview').hidden=true;$('drugPreviewBody').replaceChildren();}}
async function preview(file,type){
 if(!file||!payload||saving)return;cancelImport();const token=generation,serial=importSequence;$('drugImportMessage').textContent='正在读取文件…';
 try{if(!/\.xlsx?$/i.test(file.name))throw Error('请选择 .xlsx 或 .xls 文件');const [bytes]=await Promise.all([file.arrayBuffer(),loadExcel()]);if(token!==generation||serial!==importSequence||!payload)return;const parsed=type==='drugs'?C.parseDrugs(XLSX,bytes):C.parseRules(XLSX,bytes);candidate={type,parsed,name:file.name};$('drugPreviewTitle').textContent=type==='drugs'?'将替换为 '+parsed.drugs.length+' 条药品资料':'将替换为 '+parsed.length+' 条核对规则';const body=$('drugPreviewBody');body.replaceChildren();
  if(type==='drugs'){const missing=parsed.drugs.filter(d=>!d.fields['主要功效']&&!d.fields['适应病症']).length;body.append(element('p','工作表：'+parsed.sheet+'；字段：'+parsed.headers.join('、')),element('p',missing+' 条缺少功效和病症，无法按症状检索。'),element('p','示例：'+parsed.drugs.slice(0,3).map(d=>d.fields['通用名']).join('、')));}
  else{const absent=parsed.filter(r=>!index.some(d=>C.matches(d,r.a))||(r.b.length&&!index.some(d=>C.matches(d,r.b)))).length;body.append(element('p',absent+' 条规则的某一组在当前药品表中没有匹配项；规则仍保留。请核对以下全部规则。'));for(const r of parsed){const row=element('section',null,'medicine-preview-rule');row.append(element('h4',r.id+' · '+r.type),element('p',r.a.join(' | ')+(r.b.length?' ＋ '+r.b.join(' | '):'（至少 '+r.min+' 项）')),element('p',r.reason),element('p',r.condition),element('p',r.source+'：'+r.quote));body.append(row);}}
  $('drugImportPreview').hidden=false;$('drugImportMessage').textContent='确认后仅整体替换当前资料，另一类资料保持不变。';
 }catch(e){if(token===generation&&serial===importSequence&&$('drugImportMessage'))$('drugImportMessage').textContent='读取失败：'+e.message+'。原数据未更改。';}
}
async function writeEncrypted(stored,expected,token){
 if(!storage)throw Error('当前浏览器未允许本地存储，无法保存；请保留 Excel 后允许站点存储再试');
 const t=storage.transaction('vault','readwrite'),done=K.done(t),vault=t.objectStore('vault');let conflict=false;
 const r=vault.get('current');r.onsuccess=()=>{const old=r.result;if(token!==generation||(old&&(old.cipher!==expected.cipher||old.iv!==expected.iv))||(!old&&expected!==g.HospitalMedicineSeed)){conflict=true;t.abort();return;}if(stored===null)vault.delete('current');else vault.put({...stored,id:'current'});};
 try{await done;}catch(e){if(conflict)throw Error('资料已在另一个窗口更新或会话已锁定，请重新解锁再导入');throw e;}
}
async function commitImport(){
 if(!candidate||!payload||!key||saving)return;saving=true;const token=generation,p=candidate,expected=envelope,currentKey=key;
 const controls=['drugCommitImport','drugImportClose','drugImportFile','drugRuleFile','drugCancelImport','drugExportExcel','drugRuleTemplate','drugEncryptedBackup','drugRestoreBackup','drugResetSeed'];
 for(const id of controls)if($(id))$(id).disabled=true;
 $('drugImportMessage').textContent=p.type==='reset-seed'?'正在恢复运行包内置资料…':'正在加密并保存…';
 try{
  if(p.type==='reset-seed'){
   const next=p.parsed;C.validatePayload(next);const prepared=C.prepare(next.drugs,pinyinPro.pinyin);
   if(token!==generation)return;
   if(storage)await writeEncrypted(null,expected,token);
   if(token!==generation)return;
   payload=next;key=currentKey;envelope=g.HospitalMedicineSeed;index=prepared;selected.clear();revision++;rebuildRecords();cancelImport();versions();if($('drugCategory'))mount($('view'),query);$('drugImportMessage').textContent='已恢复为运行包内置的最新药品与规则。';if(g.ClinicalSearch)ClinicalSearch.clear();
  }else{
   const next=p.type==='backup'?p.parsed:{...payload,meta:{...payload.meta,[p.type]:{name:p.name,date:new Date().toISOString(),...(p.type==='drugs'?{sheet:p.parsed.sheet}:{})}}};if(p.type==='drugs'){next.drugs=p.parsed.drugs;next.headers=p.parsed.headers;}else if(p.type==='rules')next.rules=p.parsed;C.validatePayload(next);const prepared=p.type==='rules'?index:C.prepare(next.drugs,pinyinPro.pinyin);const sealed=await DrugCrypto.seal(currentKey,next);if(token!==generation)return;const stored={salt:envelope.salt,iterations:envelope.iterations,...sealed};await writeEncrypted(stored,expected,token);if(token!==generation)return;
   payload=next;key=currentKey;envelope=stored;index=prepared;selected.clear();revision++;rebuildRecords();cancelImport();versions();if($('drugCategory'))mount($('view'),query);$('drugImportMessage').textContent='更新成功，已加密保存。';if(g.ClinicalSearch)ClinicalSearch.clear();
  }
 }catch(e){if(token===generation&&$('drugImportMessage'))$('drugImportMessage').textContent='保存失败：'+e.message+'。原数据未更改。';}
 finally{saving=false;for(const id of controls)if($(id))$(id).disabled=false;}
}
async function previewResetSeed(){
 if(!payload||!key||saving||envelope===g.HospitalMedicineSeed)return;cancelImport();const token=generation,serial=importSequence,currentKey=key;$('drugImportMessage').textContent='正在读取运行包内置资料…';
 try{const next=await DrugCrypto.open(currentKey,g.HospitalMedicineSeed);C.validatePayload(next);if(token!==generation||serial!==importSequence||!payload)return;candidate={type:'reset-seed',parsed:next,name:next.meta.drugs.name};$('drugPreviewTitle').textContent='将恢复运行包内置的 '+next.drugs.length+' 条药品与 '+next.rules.length+' 条规则';$('drugPreviewBody').replaceChildren(element('p','内置药品来源：'+next.meta.drugs.name),element('p','内置规则来源：'+next.meta.rules.name),element('p','确认后将清除本机浏览器此前导入的覆盖资料，改回使用运行包内置版本。'));$('drugImportPreview').hidden=false;$('drugImportMessage').textContent='请确认是否恢复为运行包内置资料；当前资料在确认前保持不变。';}catch(e){if(token===generation&&serial===importSequence&&$('drugImportMessage'))$('drugImportMessage').textContent='读取内置资料失败：'+e.message;}
}
async function previewBackup(file){if(!file||!payload||!key||saving)return;cancelImport();const token=generation,serial=importSequence,currentKey=key;$('drugImportMessage').textContent='正在校验药品加密备份…';try{const b=JSON.parse(await file.text());if(b.format!=='hospital-medicine-encrypted-1')throw Error('不是药品加密备份');const v=validateEnvelope(b.envelope);if(v.salt!==envelope.salt||v.iterations!==envelope.iterations)throw Error('备份加密参数与当前工作站不匹配');const next=await DrugCrypto.open(currentKey,v);C.validatePayload(next);if(token!==generation||serial!==importSequence||!payload)return;candidate={type:'backup',parsed:next,name:file.name};$('drugPreviewTitle').textContent='将恢复 '+next.drugs.length+' 条药品与 '+next.rules.length+' 条规则';$('drugPreviewBody').replaceChildren(element('p','药品来源：'+next.meta.drugs.name),element('p','规则来源：'+next.meta.rules.name));$('drugImportPreview').hidden=false;$('drugImportMessage').textContent='请确认后恢复；当前药品与规则将在保存成功后一起替换。';}catch(e){if(token===generation&&serial===importSequence&&$('drugImportMessage'))$('drugImportMessage').textContent='备份读取失败：'+e.message+'。原数据未更改。';}}
async function exportDrugs(){
 if(!payload||saving)return;const token=generation;try{await loadExcel();if(token!==generation||!payload)return;const headers=Array.isArray(payload.headers)&&payload.headers.length?payload.headers:['通用名','商品名','类别','规格','剂型','成分','性状','主要功效','适应病症','用法用量','不良反应','禁忌','药物相互作用'];const rows=[headers,...payload.drugs.map(d=>headers.map(k=>d.fields[k]||''))],book=XLSX.utils.book_new();XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet(rows),payload.meta.drugs.sheet||'药品信息');const blob=new Blob([XLSX.write(book,{type:'array',bookType:'xlsx'})],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}),url=URL.createObjectURL(blob),link=element('a');link.href=url;link.download='本院药品.xlsx';link.click();setTimeout(()=>URL.revokeObjectURL(url),30000);}catch(error){if(token===generation&&$('drugImportMessage'))$('drugImportMessage').textContent=error.message;}
}
async function exportRules(){
 if(!payload||saving)return;const token=generation;try{await loadExcel();if(token!==generation||!payload)return;const rows=[C.ruleHeaders,...payload.rules.map(r=>[r.id,r.a.join(' | '),r.b.join(' | '),r.min,r.type,r.reason,r.condition,r.source,r.quote])],book=XLSX.utils.book_new();XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet(rows),'核对规则');const blob=new Blob([XLSX.write(book,{type:'array',bookType:'xlsx'})],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}),url=URL.createObjectURL(blob),link=element('a');link.href=url;link.download='核对规则.xlsx';link.click();setTimeout(()=>URL.revokeObjectURL(url),30000);}catch(error){if(token===generation&&$('drugImportMessage'))$('drugImportMessage').textContent=error.message;}
}
function encryptedBackup(){if(!payload||!envelope)throw Error('请先解锁药品资料');return {format:'hospital-medicine-encrypted-1',envelope:{salt:envelope.salt,iterations:envelope.iterations,iv:envelope.iv,cipher:envelope.cipher}};}
async function restoreBackup(backup){
 if(!payload||!key)throw Error('请先解锁药品资料');if(backup?.format!=='hospital-medicine-encrypted-1')throw Error('药品备份格式不正确');const value=validateEnvelope(backup.envelope);if(value.salt!==envelope.salt||value.iterations!==envelope.iterations)throw Error('药品备份的加密参数与当前工作站不匹配');const token=generation,expected=envelope,next=await DrugCrypto.open(key,value);C.validatePayload(next);const prepared=C.prepare(next.drugs,pinyinPro.pinyin);if(token!==generation)throw Error('已锁定，请重新解锁后恢复');await writeEncrypted(value,expected,token);if(token!==generation)return;payload=next;envelope=value;index=prepared;selected.clear();revision++;rebuildRecords();if(g.ClinicalSearch)ClinicalSearch.clear();
}
function isSelected(recordKey){if(!payload||!String(recordKey||'').startsWith('hospital-drug:'))return false;return selected.has(Number(String(recordKey).slice('hospital-drug:'.length)));}
function toggleSelected(recordKey){if(!payload||!String(recordKey||'').startsWith('hospital-drug:'))return {ok:false,selected:false,message:'药品资料未就绪'};const id=Number(String(recordKey).slice('hospital-drug:'.length));if(selected.has(id)){selected.delete(id);renderResults();review();return {ok:true,selected:false,count:selected.size};}if(selected.size>=5)return {ok:false,selected:false,message:'最多同时核对 5 种药品，请先移除一项。'};selected.add(id);renderResults();const hits=review();return {ok:true,selected:true,count:selected.size,hits};}
g.HospitalDrugs={unlock,lock,mount,search,preload,isSelected,toggleSelected,encryptedBackup,restoreBackup,record:id=>payload?recordMap.get(id)||null:null,records:()=>payload?records:[],get ready(){return !!payload;},get revision(){return revision;},get stats(){return payload?{drugs:payload.drugs.length,rules:payload.rules.length,persistent:!!storage}:null;}};
})(window);
