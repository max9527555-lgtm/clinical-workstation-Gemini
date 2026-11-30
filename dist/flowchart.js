/* Lossless renderer for emergency clinical flowcharts.
 * Reads original r.raw.lines verbatim without altering source medical data. */
(function(g){
'use strict';
const BOX_SET=new Set('╔═╗║╚╝┌─┐│└┘┬┴↓');
const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function charWidth(ch){
  if(BOX_SET.has(ch))return 1;
  const code=ch.codePointAt(0);
  if(code>=0x1100&&(code<=0x115f||code===0x2329||code===0x232a||(code>=0x2e80&&code<=0x303e)||(code>=0x3040&&code<=0xa4cf)||(code>=0xac00&&code<=0xd7a3)||(code>=0xf900&&code<=0xfaff)||(code>=0xfe10&&code<=0xfe19)||(code>=0xfe30&&code<=0xfe6f)||(code>=0xff00&&code<=0xff60)||(code>=0xffe0&&code<=0xffe6)))return 2;
  return 1;
}
function strWidth(s){let w=0;for(const ch of s)w+=charWidth(ch);return w;}
function leadWidth(s){const m=s.match(/^\s*/);return m?strWidth(m[0]):0;}
function isOnlyArrows(s){const t=s.trim();return !!t&&/^[↓\s]+$/.test(t);}
function isFullBoxTop(s){return /^\s*┌─{24,}┐\s*$/.test(s);}

function splitBareTwoCol(line,splitCol){
  const m=line.match(/^(\s*)(.*)$/);
  const lead=m[1],body=m[2].replace(/\s+$/,'');
  if(!body)return ['',''];
  const lcol=strWidth(lead);
  if(lcol>=splitCol-2)return ['',line];
  const gaps=[];
  let posW=lcol;
  const re=/(\S+|\s+)/g;
  let tok;
  while((tok=re.exec(body))){
    const s=tok[0],tw=strWidth(s);
    if(/^\s+$/.test(s))gaps.push({start:tok.index,end:tok.index+s.length,len:s.length,w0:posW,w1:posW+tw});
    posW+=tw;
  }
  if(!gaps.length)return [line,''];
  const wide=gaps.filter(x=>x.len>=2);
  let chosen=null;
  const dist=x=>Math.abs((x.w0+x.w1)/2-(splitCol-1));
  if(wide.length){
    chosen=wide.reduce((a,b)=>dist(b)<dist(a)?b:a);
  }else if(posW>splitCol-1){
    const cand=gaps.filter(x=>x.w0>=lcol+4&&x.w0<=splitCol+2);
    if(cand.length)chosen=cand.reduce((a,b)=>dist(b)<dist(a)?b:a);
  }
  if(chosen)return [lead+body.slice(0,chosen.start),body.slice(chosen.end)];
  return [line,''];
}

function sliceByCol(line,splitCol,rightEnded){
  if(rightEnded)return [line,''];
  const m2=line.match(/^(\s*[┌│└][^┐│┘]*[┐│┘])\s+([┌│└].*)$/);
  if(m2)return [m2[1],m2[2]];
  const mlb=line.match(/^(\s*[┌│└][^┐│┘]*[┐│┘])(.*)$/);
  if(mlb&&leadWidth(line)<splitCol-2)return [mlb[1],mlb[2]];
  if(/^\s*[┌│└]/.test(line)&&leadWidth(line)>=splitCol-2)return ['',line];
  if(isOnlyArrows(line)){
    let col=0,l='',r='';
    for(const ch of line){const w=charWidth(ch);if(col<splitCol)l+=ch;else r+=ch;col+=w;}
    return [l,r];
  }
  return splitBareTwoCol(line,splitCol);
}

function parseBranch(lines,start){
  let splitCol=17;
  const first=lines[start]||'';
  let col=0;
  for(const ch of first){col+=charWidth(ch);if(ch==='┐'){splitCol=col+1;break;}}
  const leftLines=[],rightLines=[];
  let i=start,merged=false,rightEnded=false;
  while(i<lines.length){
    const ln=lines[i],s=ln.trim();
    if(isFullBoxTop(ln)||s.startsWith('⚠'))break;
    if(/^└─+┬─+┘$/.test(s)){
      const lc=leadWidth(ln),ec=lc+strWidth(s);
      if(lc<splitCol&&splitCol<ec){
        merged=true;
        i++;
        if(i<lines.length&&lines[i].trim()==='↓')i++;
        break;
      }
    }
    const [L,R]=sliceByCol(ln,splitCol,rightEnded);
    leftLines.push(L);
    rightLines.push(R);
    const rs=R.trim();
    if(!rightEnded&&rs.startsWith('└')&&rs.endsWith('┘')&&!rs.includes('┬')){
      const nxt=lines[i+1]||'';
      const [,nextR]=sliceByCol(nxt,splitCol,false);
      if(!nextR.trim())rightEnded=true;
    }
    i++;
  }
  const left=parseFlow(leftLines),right=parseFlow(rightLines);
  const leftOut=!!(left.length&&(left[left.length-1].hasOut||left[left.length-1].type==='branch'));
  const rightOut=!!(right.length&&(right[right.length-1].hasOut||right[right.length-1].type==='branch'));
  return {node:{type:'branch',left,right,merged,leftOut,rightOut},nextIndex:i};
}

function parseFlow(lines){
  const nodes=[];
  let i=0,n=lines.length;
  while(i<n){
    const ln=lines[i],s=ln.trim();
    if(!s){i++;continue;}
    if(s.startsWith('╔')&&s.endsWith('╗')){
      const titleLines=[];i++;
      while(i<n&&!lines[i].trim().startsWith('╚')){
        let t=lines[i].trim();
        if(t.startsWith('║')&&t.endsWith('║'))t=t.slice(1,-1).trim();
        if(t)titleLines.push(t);
        i++;
      }
      i++;
      nodes.push({type:'banner',lines:titleLines});
      continue;
    }
    if(s.startsWith('⚠')){nodes.push({type:'warning',text:s});i++;continue;}
    if(isOnlyArrows(s)||/^└─+┬─+┘$/.test(s)){i++;continue;}
    if(/^┌─+┴─+┐$/.test(s)){
      i++;
      if(i<n&&isOnlyArrows(lines[i]))i++;
      const res=parseBranch(lines,i);
      nodes.push(res.node);
      i=res.nextIndex;
      continue;
    }
    if(/^┌─+┐$/.test(s)){
      const boxLines=[];i++;
      let bottom='';
      while(i<n){
        const cur=lines[i].trim();
        if(cur.startsWith('└')&&cur.endsWith('┘')){bottom=cur;i++;break;}
        if(cur.startsWith('│')&&cur.endsWith('│')){
          const content=cur.slice(1,-1).trim();
          if(content)boxLines.push(content);
        }else if(cur){
          boxLines.push(cur);
        }
        i++;
      }
      const hasOut=bottom.includes('┬');
      nodes.push({type:'box',lines:boxLines,hasOut});
      if((bottom.match(/┬/g)||[]).length>=2){
        if(i<n&&isOnlyArrows(lines[i]))i++;
        const res=parseBranch(lines,i);
        nodes.push(res.node);
        i=res.nextIndex;
      }
      continue;
    }
    const textLines=[],startI=i;
    while(i<n){
      const cur=lines[i].trim();
      if(!cur||/^[┌╔└⚠]/.test(cur)||isOnlyArrows(cur))break;
      textLines.push(cur);
      i++;
    }
    if(textLines.length){
      let j=i;
      while(j<n&&!lines[j].trim())j++;
      const hasOut=j<n&&lines[j].trim()==='↓';
      nodes.push({type:'step',lines:textLines,hasOut});
    }else if(i===startI){
      i++;
    }
  }
  return nodes;
}

function renderLineHtml(text){
  if(/^【[^】]+】/.test(text)){
    const idx=text.indexOf('】')+1;
    return '<span class="flow-tag">'+esc(text.slice(0,idx))+'</span>'+esc(text.slice(idx));
  }
  return esc(text);
}

function renderLines(arr){
  return arr.map(t=>'<div class="flow-line">'+renderLineHtml(t)+'</div>').join('');
}

const ARROW_HTML='<div class="flow-arrow" aria-hidden="true"><span></span></div>';

function renderSequence(nodes,inBranch,parentContinues){
  let html='';
  for(let idx=0;idx<nodes.length;idx++){
    const nd=nodes[idx],next=nodes[idx+1];
    if(nd.type==='banner'){
      html+='<div class="flow-banner">'+nd.lines.map(esc).join('<br>')+'</div>';
      continue;
    }
    if(nd.type==='warning'){
      html+='<div class="flow-warning">'+esc(nd.text)+'</div>';
      continue;
    }
    if(nd.type==='box'){
      html+='<div class="flow-card">'+renderLines(nd.lines)+'</div>';
      if(next&&next.type==='branch'){
        // Branch renders its own split connector directly underneath
      }else if(next&&next.type!=='warning'){
        html+=ARROW_HTML;
      }
      continue;
    }
    if(nd.type==='step'){
      html+='<div class="flow-step">'+renderLines(nd.lines)+'</div>';
      if(next&&next.type!=='warning')html+=ARROW_HTML;
      continue;
    }
    if(nd.type==='branch'){
      const hasNextFlow=!!(next&&next.type!=='warning')||(!!parentContinues&&idx===nodes.length-1);
      const cls='flow-branch'+(inBranch?' nested':'');
      let joinHtml='';
      if(hasNextFlow){
        const stemCls=inBranch&&!next?'stem no-head':'stem';
        if(nd.merged){
          joinHtml='<div class="flow-join both" aria-hidden="true"><span class="bar"></span><span class="'+stemCls+'"></span></div>';
        }else if(nd.leftOut&&!nd.rightOut){
          joinHtml='<div class="flow-join from-left" aria-hidden="true"><span class="elbow"></span><span class="'+stemCls+'"></span></div>';
        }else if(nd.rightOut&&!nd.leftOut){
          joinHtml='<div class="flow-join from-right" aria-hidden="true"><span class="elbow"></span><span class="'+stemCls+'"></span></div>';
        }else{
          joinHtml=ARROW_HTML;
        }
      }
      const leftContinues=hasNextFlow&&(nd.merged||nd.leftOut);
      const rightContinues=hasNextFlow&&(nd.merged||nd.rightOut);
      const leftDrop=leftContinues?' has-tail':'';
      const rightDrop=rightContinues?' has-tail':'';
      html+='<div class="'+cls+'">'
        +'<div class="flow-split" aria-hidden="true"><span class="stem"></span><span class="bar"></span><span class="drop-l"></span><span class="drop-r"></span></div>'
        +'<div class="flow-cols">'
        +'<div class="flow-col'+leftDrop+'"><div class="flow-col-inner">'+renderSequence(nd.left,true,leftContinues)+'</div><div class="flow-tail" aria-hidden="true"></div></div>'
        +'<div class="flow-col'+rightDrop+'"><div class="flow-col-inner">'+renderSequence(nd.right,true,rightContinues)+'</div><div class="flow-tail" aria-hidden="true"></div></div>'
        +'</div>'
        +joinHtml
        +'</div>';
    }
  }
  return html;
}

function render(lines){
  if(!Array.isArray(lines)||!lines.length)return '';
  try{
    const tree=parseFlow(lines);
    if(!tree.length)return '<pre class="flow-text">'+esc(lines.join('\n'))+'</pre>';
    return '<div class="flow-chart">'+renderSequence(tree,false,false)+'</div>';
  }catch(e){
    return '<pre class="flow-text">'+esc(lines.join('\n'))+'</pre>';
  }
}

const PRINT_CSS='.flow-chart{display:flex;flex-direction:column;align-items:center;max-width:680px;margin:0 auto;font:14px/1.65 "Microsoft YaHei","PingFang SC",sans-serif;color:#202b35;-webkit-print-color-adjust:exact;print-color-adjust:exact}'
  +'.flow-banner{width:100%;max-width:560px;background:#eef8e9;border:1.5px solid #45af2a;color:#1d4f12;border-radius:10px;padding:10px 20px;font-size:17px;font-weight:700;text-align:center;margin-bottom:14px;break-inside:avoid}'
  +'.flow-card{width:100%;max-width:560px;background:#fff;border:1.5px solid #c5d4c8;border-radius:9px;padding:11px 16px;text-align:left;break-inside:avoid}'
  +'.flow-step{width:100%;max-width:560px;background:#f7faf7;border:1.5px dashed #8eb694;border-radius:8px;padding:9px 14px;text-align:center;font-weight:500;break-inside:avoid}'
  +'.flow-line+.flow-line{margin-top:2px}.flow-tag{color:#286a19;font-weight:700}'
  +'.flow-arrow{position:relative;width:24px;height:24px;flex:none}'
  +'.flow-arrow span{position:absolute;left:50%;top:0;bottom:6px;width:2px;margin-left:-1px;background:#4d7a55}'
  +'.flow-arrow::after{content:"";position:absolute;left:50%;bottom:0;margin-left:-5px;border-left:5px solid transparent;border-right:5px solid transparent;border-top:7px solid #4d7a55}'
  +'.flow-branch{width:100%;display:flex;flex-direction:column;align-items:stretch}'
  +'.flow-branch.nested{width:100%}'
  +'.flow-split{position:relative;width:100%;height:30px;flex:none}'
  +'.flow-split .stem{position:absolute;left:50%;top:0;height:14px;width:2px;margin-left:-1px;background:#4d7a55}'
  +'.flow-split .bar{position:absolute;left:calc(25% - 1px);right:calc(25% - 1px);top:13px;height:2px;background:#4d7a55}'
  +'.flow-split .drop-l,.flow-split .drop-r{position:absolute;top:13px;bottom:6px;width:2px;margin-left:-1px;background:#4d7a55}'
  +'.flow-split .drop-l{left:25%}.flow-split .drop-r{left:75%}'
  +'.flow-split .drop-l::after,.flow-split .drop-r::after{content:"";position:absolute;left:50%;bottom:-6px;margin-left:-5px;border-left:5px solid transparent;border-right:5px solid transparent;border-top:7px solid #4d7a55}'
  +'.flow-cols{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);width:100%;align-items:stretch}'
  +'.flow-col{padding:0 8px;display:flex;flex-direction:column;align-items:center;min-width:0}'
  +'.flow-col-inner{width:100%;display:flex;flex-direction:column;align-items:center}'
  +'.flow-col .flow-card,.flow-col .flow-step{max-width:100%}'
  +'.flow-tail{display:none;flex:1;min-height:12px;width:2px;background:#4d7a55}'
  +'.flow-col.has-tail .flow-tail{display:block}'
  +'.flow-join{position:relative;width:100%;height:30px;flex:none}'
  +'.flow-join.both .bar{position:absolute;left:calc(25% - 1px);right:calc(25% - 1px);top:0;height:2px;background:#4d7a55}'
  +'.flow-join .stem{position:absolute;left:50%;top:0;bottom:6px;width:2px;margin-left:-1px;background:#4d7a55}'
  +'.flow-join .stem.no-head{bottom:0}'
  +'.flow-join .stem::after{content:"";position:absolute;left:50%;bottom:-6px;margin-left:-5px;border-left:5px solid transparent;border-right:5px solid transparent;border-top:7px solid #4d7a55}'
  +'.flow-join .stem.no-head::after{display:none}'
  +'.flow-join.from-left .elbow{position:absolute;left:calc(25% - 1px);right:calc(50% - 1px);top:0;height:12px;border-left:2px solid #4d7a55;border-bottom:2px solid #4d7a55}'
  +'.flow-join.from-left .stem{top:10px}'
  +'.flow-join.from-right .elbow{position:absolute;left:calc(50% - 1px);right:calc(25% - 1px);top:0;height:12px;border-right:2px solid #4d7a55;border-bottom:2px solid #4d7a55}'
  +'.flow-join.from-right .stem{top:10px}'
  +'.flow-warning{width:100%;max-width:560px;margin-top:16px;background:#fff4e4;border:1.5px solid #e6b86a;border-left:4px solid #c97a16;color:#7a4508;border-radius:8px;padding:11px 16px;font-weight:600;break-inside:avoid}';

g.ClinicalFlowchart={parseFlow,render,PRINT_CSS};
})(typeof window==='undefined'?globalThis:window);
