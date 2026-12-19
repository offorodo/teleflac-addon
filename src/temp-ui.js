// Dashboard markup for "Indexing capacity" and "Temporary addons". These strings are spliced into the manager page,
// which is itself a template literal: so no backticks, no dollar-brace and no backslashes may appear below.
// Addon names come from the operator but are still written with textContent, never innerHTML.

const css = `
.tmp-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin:14px 0}
.tmp-stat{background:#f5f5f7;border-radius:14px;padding:14px}
.tmp-stat b{display:block;font-size:22px;letter-spacing:-.04em;overflow-wrap:anywhere}
.tmp-stat span{font-size:11px;color:#6e6e73}
.tmp-table{width:100%;border-collapse:collapse;font-size:13px}
.tmp-table th{text-align:left;font-size:11px;color:#6e6e73;font-weight:650;padding:8px 10px;border-bottom:1px solid #e5e5ea;white-space:nowrap}
.tmp-table td{padding:11px 10px;border-bottom:1px solid #ededf0;vertical-align:middle}
.tmp-scroll{overflow-x:auto}
.tmp-badge{display:inline-block;border-radius:99px;padding:3px 10px;font-size:11px;font-weight:700}
.tmp-active{background:#e6f6ec;color:#1b7a43}.tmp-expired{background:#f2f2f4;color:#6e6e73}
.tmp-exhausted{background:#fff4e0;color:#a15c00}.tmp-terminated{background:#fff1f0;color:#c9342b}
.tmp-mini{height:6px;background:#e8e8ed;border-radius:99px;overflow:hidden;min-width:90px;margin-top:5px}
.tmp-mini i{display:block;height:100%;background:linear-gradient(90deg,#0071e3,#63a8ff)}
.tmp-mini i.hot{background:#e5484d}
.tmp-row-actions{display:flex;gap:6px;flex-wrap:wrap}
.tmp-row-actions button{padding:6px 11px;font-size:12px}
.tmp-form{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px 14px}
.tmp-url{word-break:break-all;background:#0b121e;color:#d7e8ff;border-radius:12px;padding:12px 14px;font:12px ui-monospace,monospace;margin:10px 0}
.tmp-warn{background:#fff8e6;border:1px solid #ffe3a3;color:#7a5300;border-radius:14px;padding:12px 14px;font-size:12px;margin:12px 0}
@media(max-width:700px){.tmp-grid,.tmp-form{grid-template-columns:repeat(2,minmax(0,1fr))}}

.ovgrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;margin-top:14px;align-items:stretch}
.ovgrid>.card{margin-top:0;height:100%}
.ovcard{display:flex;flex-direction:column;gap:12px}
.ovhead{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap}
.ovhead strong{font-size:15px}
.ovpill{display:inline-flex;align-items:center;gap:7px;font-size:13px;font-weight:500;color:#1d1d1f;white-space:nowrap;border:0;background:none;padding:0}
.ovpill::before{content:"";width:8px;height:8px;border-radius:50%;background:#86868b;flex:none}
.tone-ok::before{background:#30d158}.tone-run::before{background:#0071e3}.tone-wait::before,.tone-warn::before{background:#ff9f0a}.tone-pause::before{background:#af52de}.tone-bad::before{background:#ff453a}.tone-idle::before{background:#aeaeb2}
.tone-bad{color:#d70015}
.ovbig{font-size:34px;font-weight:800;letter-spacing:-.04em;line-height:1.05;overflow-wrap:anywhere}
.ovbiglabel{font-size:12px;color:#6e6e73}
.ovstats{display:grid;grid-template-columns:repeat(auto-fit,minmax(104px,1fr));gap:10px}
.ovstat{background:#f5f5f7;border:1px solid #ededf0;border-radius:12px;padding:11px 12px;min-width:0}
.ovstat b{display:block;font-size:20px;letter-spacing:-.03em;overflow-wrap:anywhere}
.ovstat span{display:block;font-size:11px;color:#6e6e73;margin-top:2px}
.ovstat small{display:block;font-size:10px;color:#86868b;margin-top:3px}
.ovbar{height:10px;background:#e8e8ed;border-radius:99px;overflow:hidden;display:flex}
.ovbar i{display:block;height:100%;background:linear-gradient(90deg,#6599e6,#b1d5ff);transition:width .3s}
.ovbar i.seg-active{background:#34c27a}
.ovbar i.seg-expired{background:repeating-linear-gradient(45deg,#c7c7cc,#c7c7cc 4px,#aeaeb2 4px,#aeaeb2 8px)}
.ovbar i.seg-revoked{background:#e5484d}
.ovlegend{display:flex;gap:14px;flex-wrap:wrap;font-size:11px;color:#6e6e73}
.ovrows{display:grid;gap:0}
.ovrow{display:flex;justify-content:space-between;gap:12px;padding:8px 0;border-bottom:1px solid #ededf0;font-size:12px}
.ovrow:last-child{border:0}
.ovrow span{color:#6e6e73}
.ovrow strong{text-align:right;overflow-wrap:anywhere}
.ovlinks{margin-top:auto;display:flex;gap:10px;flex-wrap:wrap}
.ovempty{border:1px dashed #d2d2d7;border-radius:12px;padding:14px;color:#6e6e73;font-size:12px}
.ovloading{color:#6e6e73;font-size:12px}
.ovissues{margin:8px 0 0;padding:0;list-style:none;font-size:12px}
.ovissues li{padding:5px 0;border-top:1px solid #ededf0}
.ovhealthlist{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 28px;margin-top:6px}
.ovhrow{display:flex;flex-direction:column;gap:2px;padding:12px 0;border-top:1px solid #ededf0}
#ovHealthCard{margin-bottom:14px}
.ovhdetail{font-size:12px;color:#6e6e73;padding-left:15px}
@media(max-width:700px){.ovhealthlist{grid-template-columns:1fr}}
.ovhelp{font-size:12px;color:#4b627f;background:#f0f6ff;border:1px solid #dceaff;border-radius:10px;padding:10px 12px;margin-top:8px}
.info{border-radius:99px;width:22px;height:22px;padding:0;line-height:1;font-size:12px;vertical-align:middle;margin-left:6px}
.bkstage{padding:12px 0;border-bottom:1px solid #ededf0}
.bkstage:last-child{border:0}
.bkstagehead{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:center}
.bkstagemeta{font-size:12px;color:#6e6e73;margin-top:6px}
.bkctl{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px}
.bkctl>div{background:#f5f5f7;border:1px solid #ededf0;border-radius:12px;padding:12px;display:flex;flex-direction:column;gap:8px}
.bkctl>div[hidden]{display:none}
.bkctl p{margin:0;font-size:11px;color:#6e6e73}
.bkexplain{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin:12px 0}
.bkexplain>div{background:#f5f5f7;border:1px solid #ededf0;border-radius:12px;padding:11px 12px;font-size:12px;color:#4b627f}
.bkevent{display:flex;gap:10px;padding:10px 0;border-bottom:1px solid #ededf0;font-size:13px}
.bkevent:last-child{border:0}
.bkevent .ovpill{align-self:flex-start;min-width:84px}
.bkevent details{margin-top:4px;font-size:11px;color:#6e6e73}
.bkdanger{border:1px solid #ffc9c5;background:#fff6f5;border-radius:12px;padding:14px;margin-top:16px}
.bkadv>summary{cursor:pointer;font-weight:700;list-style:none}
.bkadv>summary::before{content:"▸ ";color:#0071e3}
.bkadv[open]>summary::before{content:"▾ "}
.field-bad{border-color:#e5484d!important}
.fielderr{color:#c9342b;font-size:11px;min-height:16px}
.srOnly{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)}
@media(max-width:900px){.ovgrid{grid-template-columns:1fr}.bkexplain{grid-template-columns:1fr}}
@media(max-width:600px){.ovbig{font-size:28px}}
`;

const capacityHtml = `
<div class="card" id="capCard" style="margin-bottom:14px"><div class="sectionhead"><div><strong>Indexing capacity</strong><p class="sub" id="capLabel">Measuring…</p></div><button id="capRefresh" class="quiet">↻ Refresh</button></div>
<div id="capGrid" class="tmp-grid"></div>
<div class="track"><div id="capBar" class="bar"></div></div>
<div class="toolbar"><label class="label" style="margin:0;align-self:center" for="capSafety">Safety margin</label><input id="capSafety" class="input budget" type="number" min="5" max="50" step="1"><span class="sub" style="align-self:center">% of the RAM limit kept free</span><button id="capSave">Save margin</button></div>
<div id="capNote" class="note"></div></div>`;


const overviewHtml = `
<div class="card panel ovcard" id="tmpOverview" aria-label="Temporary addons overview"><div class="ovhead"><div><strong>Temporary addons<button type="button" class="info" aria-label="More information" aria-expanded="false" data-info="Guest links with their own expiry and bandwidth allowance.">i</button></strong></div><span id="tmpOvStatus" class="ovpill tone-idle">Loading…</span></div>
<div><div class="ovbig" id="tmpOvActive">—</div><div class="ovbiglabel">Active now</div></div>
<div class="ovstats"><div class="ovstat"><b id="tmpOvTotal">—</b><span>Generated</span><small>all time</small></div><div class="ovstat"><b id="tmpOvExpired">—</b><span>Expired</span><small id="tmpOvExpiredNote">ended or used up</small></div><div class="ovstat"><b id="tmpOvRevoked">—</b><span>Revoked</span><small>terminated by you</small></div><div class="ovstat"><b id="tmpOvBytes">—</b><span>Bandwidth used</span><small id="tmpOvBytesNote">all time</small></div></div>
<div><div class="ovbar" id="tmpOvBar" role="img" aria-label="Active, expired and revoked addons"></div><div class="ovlegend" id="tmpOvLegend"></div></div>
<div class="ovrows"><div class="ovrow"><span>This month</span><strong id="tmpOvMonth">—</strong></div><div class="ovrow"><span>Newest addon</span><strong id="tmpOvLatest">—</strong></div><div class="ovrow"><span>Next expiry</span><strong id="tmpOvNext">—</strong></div></div>
<div id="tmpOvNote" class="ovempty" hidden></div>
<div class="ovlinks"><button class="quiet" data-goto="temporary">Manage Temporary Addons →</button></div></div>`;

const sectionHtml = `
<section id="temporary" class="view"><div class="sectionhead"><div><strong>Temporary addons<button type="button" class="info" aria-label="More information" aria-expanded="false" data-info="Separate, revocable addon links for guests. Each has its own token, expiry, bandwidth allowance and device limit. Your main addon link is never shared.">i</button></strong></div><button id="tmpGen" class="primary">+ Generate Temporary Addon</button></div>
<div id="tmpMode" class="note"></div>
<div id="tmpSummary" class="tmp-grid"></div>
<div id="tmpFormCard" class="card formcard" hidden><strong>New temporary addon</strong>
<div class="tmp-form">
<div><label class="label" for="tmpName">Name</label><input id="tmpName" class="input" maxlength="60" placeholder="Guest Music Addon"></div>
<div><label class="label" for="tmpService">Service</label><select id="tmpService" class="input"><option value="bitchord">BitChord</option><option value="mochy">Mochy</option><option value="lastwave">LastWave</option><option value="eclipse">Eclipse Music</option><option value="revera">Revera (Myspoti)</option></select></div>
<div><label class="label" for="tmpResourceMode">Resources</label><select id="tmpResourceMode" class="input"><option value="limited">Limited resources</option><option value="full">Full resources (no addon caps)</option></select></div>
<div><label class="label" for="tmpExpiryMode">Access duration</label><select id="tmpExpiryMode" class="input"><option value="temporary">Temporary · expires automatically</option><option value="permanent">No expiry · until revoked</option></select></div>
<div id="tmpExpiryField"><label class="label" for="tmpExp">Expires</label><input id="tmpExp" class="input" type="datetime-local"></div>
<div id="tmpLimits"><div><label class="label" for="tmpBw">Bandwidth allowance</label><div class="toolbar"><input id="tmpBw" class="input" type="number" min="1" step="any" value="2" style="flex:1"><select id="tmpUnit" class="input" style="width:90px"><option value="1048576">MB</option><option value="1073741824" selected>GB</option></select></div></div>
<div><label class="label" for="tmpDev">Device limit (0 = unlimited)</label><input id="tmpDev" class="input" type="number" min="0" max="50" step="1" value="3"></div></div>
</div>
<div class="toolbar" style="margin-top:14px"><button id="tmpCreate" class="primary">Generate</button><button id="tmpCancel" class="quiet">Cancel</button></div><div id="tmpFormStatus" class="status"></div></div>
<div id="tmpResult" class="card" hidden></div>
<div class="card section"><div class="tmp-scroll"><table class="tmp-table"><thead><tr><th>Name</th><th>Service</th><th>Resources</th><th>Status</th><th>Expires</th><th>Limit</th><th>Used</th><th>Remaining</th><th>Devices</th><th>Actions</th></tr></thead><tbody id="tmpRows"><tr><td colspan="8" class="sub">Loading…</td></tr></tbody></table></div></div>
<div id="tmpDetail" class="card section" hidden></div></section>`;

// Plain concatenation only (see the note at the top).
const js = `
(function(){
var TA={urls:{},addons:[],mode:"estimated",open:null};
function el(tag,props,kids){var n=document.createElement(tag);if(props)for(var k in props){var v=props[k];if(v==null)continue;if(k==="text")n.textContent=v;else if(k==="class")n.className=v;else if(k.slice(0,2)==="on")n[k]=v;else n.setAttribute(k,v)}(kids||[]).forEach(function(c){if(c!=null)n.appendChild(typeof c==="string"?document.createTextNode(c):c)});return n}
function jpost(path,body,method){return api(path,{method:method||"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body||{})})}
function when(ms){return ms?new Date(ms).toLocaleString():"never"}
function stat(label,value,sub){return el("div",{class:"tmp-stat"},[el("b",{text:value}),el("span",{text:label+(sub?" · "+sub:"")})])}
function pct(a){return a.bandwidth.limit?Math.min(100,a.bandwidth.used/a.bandwidth.limit*100):0}
function bar(a){return el("div",{class:"tmp-mini"},[el("i",{class:pct(a)>=90?"hot":"",style:"width:"+pct(a)+"%"})])}
function copy(text,btn){var done=function(){var t=btn.textContent;btn.textContent="Copied";setTimeout(function(){btn.textContent=t},1500)};if(navigator.clipboard&&navigator.clipboard.writeText)navigator.clipboard.writeText(text).then(done,function(){window.prompt("Copy this URL",text)});else window.prompt("Copy this URL",text)}


/* ---- Overview card: one small read-only request; no Telegram or index work ---- */
function ago(ms){var d=ms-Date.now();var a=Math.abs(d),m=Math.round(a/60000);var t=m<1?"under a minute":m<90?m+" min":m<2880?Math.round(m/60)+" h":Math.round(m/1440)+" days";return d>=0?"in "+t:t+" ago"}
async function loadTempOverview(){
  var set=function(id,v){var n=$(id);if(n)n.textContent=v};
  try{
    var d=await api("temporary/summary"),s=d.summary||{};
    var pill=$("#tmpOvStatus"),note=$("#tmpOvNote");
    if(!d.ready){ovPill(pill,"wait","Starting");note.hidden=false;note.textContent="Temporary addon storage is still loading from Telegram. Numbers will appear in a moment.";ovHealth("temp","wait","Temporary addons starting","Temporary addon storage is still loading.");return}
    var ended=s.expired+s.exhausted,soon=s.nearestExpiryAt&&s.nearestExpiryAt-Date.now()<86400000;
    set("#tmpOvActive",num(s.active));set("#tmpOvTotal",num(s.total));set("#tmpOvExpired",num(ended));set("#tmpOvExpiredNote",s.exhausted?num(s.exhausted)+" used up their allowance":"past their expiry time");set("#tmpOvRevoked",num(s.terminated));
    set("#tmpOvBytes",fmt(s.bytesUsed));set("#tmpOvBytesNote",d.mode==="measured"?"all time · measured":"all time · estimated");
    set("#tmpOvMonth","Not tracked yet");set("#tmpOvLatest",s.latestCreatedAt?s.latestName+" · "+ago(s.latestCreatedAt):"None yet");
    set("#tmpOvNext",s.nearestExpiryAt?when(s.nearestExpiryAt)+" ("+ago(s.nearestExpiryAt)+")":"No active addon");
    var bar=$("#tmpOvBar");bar.textContent="";var tot=Math.max(1,s.total);
    [["seg-active",s.active],["seg-expired",ended],["seg-revoked",s.terminated]].forEach(function(x){if(x[1])bar.appendChild(el("i",{class:x[0],style:"width:"+(x[1]/tot*100)+"%"}))});
    var lg=$("#tmpOvLegend");lg.textContent="";[["Active",s.active],["Expired",ended],["Revoked",s.terminated]].forEach(function(x){lg.appendChild(el("span",{text:x[0]+": "+num(x[1])}))});
    if(!s.total){ovPill(pill,"idle","None created");note.hidden=false;note.textContent="No temporary addons yet. Open Manage Temporary Addons and choose Generate to create a guest link.";ovHealth("temp","ok","No temporary addons","")}
    else if(!s.active){ovPill(pill,"idle","None active");note.hidden=true;ovHealth("temp","ok","No active temporary addons","")}
    else if(soon){ovPill(pill,"warn","Expiring soon");note.hidden=true;ovHealth("temp","warn",num(s.active)+" active, one expires within 24 hours","The next temporary addon expires "+ago(s.nearestExpiryAt)+".")}
    else{ovPill(pill,"ok",num(s.active)+" active");note.hidden=true;ovHealth("temp","ok",num(s.active)+" temporary addons active","")}
  }catch(e){ovPill($("#tmpOvStatus"),"warn","Unavailable");var n=$("#tmpOvNote");n.hidden=false;n.textContent="Could not load temporary addons: "+e.message;ovHealth("temp","warn","Temporary addons unavailable","Could not load temporary addons: "+e.message)}
}
loadTempOverview();

/* ---- indexing capacity ---- */
async function loadCapacity(){
  try{
    var c=await api("capacity");
    var g=$("#capGrid");g.textContent="";
    [["Render RAM limit",c.limitBytes==null?"unknown":fmt(c.limitBytes),c.limitSource||""],
     ["Current RAM usage",fmt(c.usedBytes),c.usedScope==="container"?"container working set":"process only"],
     ["Current indexed songs",num(c.indexedSongs),""],
     ["Estimated additional songs",c.available?num(c.additionalSongs):"n/a",c.available?c.label:c.label||""],
     ["Estimated maximum library",c.available?num(c.maxLibrarySongs):"n/a",c.available?c.label:""],
     ["Remaining RAM",c.remainingBytes==null?"unknown":fmt(c.remainingBytes),"after safety margin"]].forEach(function(r){g.appendChild(stat(r[0],r[1],r[2]))});
    var used=c.limitBytes?Math.min(100,c.usedBytes/c.limitBytes*100):0;$("#capBar").style.width=used+"%";
    $("#capLabel").textContent=c.limitBytes?(c.overBudget?"Over the safety margin: new scans and channel additions are blocked.":"Within the safety margin."):"RAM limit not detected.";
    $("#capNote").textContent=c.note||"";
    if(document.activeElement!==$("#capSafety"))$("#capSafety").value=c.safetyPercent;
  }catch(e){$("#capLabel").textContent="Capacity unavailable: "+e.message}
}
$("#capRefresh").onclick=loadCapacity;
$("#capSave").onclick=async function(){try{await jpost("capacity/safety",{percent:Number($("#capSafety").value)});await loadCapacity()}catch(e){$("#capLabel").textContent=e.message}};

/* ---- temporary addons ---- */
function badge(s){return el("span",{class:"tmp-badge tmp-"+s,text:s==="exhausted"?"Exhausted":s==="terminated"?"Terminated":s==="expired"?"Expired":"Active"})}
async function loadTemp(){
  try{
    var d=await api("temporary");TA.addons=d.addons;TA.mode=d.mode;
    $("#tmpMode").textContent=d.ready?(d.mode==="measured"?"Bandwidth is MEASURED: this service delivers the audio, so every byte sent to a guest is counted and the stream stops at the allowance.":"Bandwidth is ESTIMATED: audio is delivered by Deplexo, which does not report per-addon bytes. Each stream link issued is charged the track's full size, links expire within the hour, and a track already downloading cannot be cut mid-stream. Expiry, termination and device limits are still enforced on every request to this service."):"Temporary addon storage is not available yet"+(d.loadError?": "+d.loadError:"")+". Retrying.";
    var s=d.summary,g=$("#tmpSummary");g.textContent="";
    [["Generated",num(s.total),""],["Active",num(s.active),""],["Expired",num(s.expired+s.exhausted),"incl. "+num(s.exhausted)+" exhausted"],["Terminated",num(s.terminated),""],["Bandwidth used",fmt(s.bytesUsed),d.mode],["Connected devices",num(s.connectedDevices),"approximate"]].forEach(function(r){g.appendChild(stat(r[0],r[1],r[2]))});
    renderRows();if(TA.open)showDetail(TA.open,true);
  }catch(e){$("#tmpMode").textContent="Could not load temporary addons: "+e.message}
}
function renderRows(){
  var tb=$("#tmpRows");tb.textContent="";
  if(!TA.addons.length){tb.appendChild(el("tr",null,[el("td",{colspan:"10",class:"sub",text:"No temporary addons yet."})]));return}
  TA.addons.forEach(function(a){
    var acts=el("div",{class:"tmp-row-actions"},[
      el("button",{text:"Copy URL",disabled:TA.urls[a.id]?null:"disabled",title:TA.urls[a.id]?"Copy the private manifest URL":"The URL is shown only once. Open Manage, then New link, to get a fresh one.",onclick:function(ev){copy(TA.urls[a.id],ev.target)}}),
      el("button",{text:"Manage",onclick:function(){showDetail(a.id)}}),
      el("button",{class:"danger",text:"Terminate",disabled:a.status==="terminated"?"disabled":null,onclick:function(){terminate(a)}})]);
    tb.appendChild(el("tr",null,[
      el("td",{text:a.name}),el("td",{text:a.service==="mochy"?"Mochy":a.service==="lastwave"?"LastWave":a.service==="eclipse"?"Eclipse Music":a.service==="revera"?"Revera":"BitChord"}),el("td",{text:a.resourceMode==="full"?"Full":"Limited"}),el("td",null,[badge(a.status)]),el("td",{text:when(a.expiresAt)}),el("td",{text:a.bandwidth.limit==null?"Unlimited":fmt(a.bandwidth.limit)}),
      el("td",null,[el("div",{text:fmt(a.bandwidth.used)+(a.bandwidth.percent==null?"":" ("+Math.round(pct(a))+"%)")}),bar(a)]),
      el("td",{text:a.bandwidth.remaining==null?"—":fmt(a.bandwidth.remaining)}),el("td",{text:a.devices.active+(a.devices.limit?" / "+a.devices.limit:"")}),el("td",null,[acts])]));
  });
}
async function terminate(a){
  if(!window.confirm('Terminate "'+a.name+'"? Its link stops working immediately and this cannot be undone. Its usage history is kept.'))return;
  try{await jpost("temporary/"+encodeURIComponent(a.id)+"/terminate",{confirm:true});delete TA.urls[a.id];await loadTemp()}catch(e){window.alert(e.message)}
}
async function showDetail(id,quiet){
  TA.open=id;var box=$("#tmpDetail");
  try{
    var a=(await api("temporary/"+encodeURIComponent(id))).addon;box.hidden=false;box.textContent="";
    var live=a.status!=="terminated";
    box.appendChild(el("div",{class:"sectionhead"},[el("div",null,[el("strong",{text:a.name}),el("p",{class:"sub",text:(a.service==="mochy"?"Mochy":a.service==="lastwave"?"LastWave":a.service==="eclipse"?"Eclipse Music":"BitChord")+" · "+(a.resourceMode==="full"?"Full resources":"Limited resources")+" · Created "+when(a.createdAt)+" · expires "+when(a.expiresAt)})]),el("div",{class:"toolbar"},[
      el("button",{text:"New link",disabled:live?null:"disabled",title:"Revoke the current link and create a new one",onclick:function(){regen(a)}}),
      el("button",{class:"danger",text:"Terminate",disabled:live?null:"disabled",onclick:function(){terminate(a)}}),
      el("button",{text:"Delete record",disabled:a.status==="active"?"disabled":null,title:"Only for ended addons. History is lost.",onclick:function(){removeRec(a)}}),
      el("button",{class:"quiet",text:"Close",onclick:function(){TA.open=null;box.hidden=true}})])]));
    var g=el("div",{class:"tmp-grid"});
    [["Status",a.status,""],["Allowance",a.bandwidth.limit==null?"Unlimited":fmt(a.bandwidth.limit),""],["Consumed",fmt(a.bandwidth.used)+(a.bandwidth.percent==null?"":" ("+a.bandwidth.percent+"%)"),a.bandwidth.mode],["Remaining",a.bandwidth.remaining==null?"—":fmt(a.bandwidth.remaining),""],
     ["Streaming requests",num(a.requests.streams),""],["Successful",num(a.requests.successful),a.bandwidth.mode==="estimated"?"links issued":"completed"],["Failed",num(a.requests.failed),"rejected or interrupted"],["Last activity",when(a.lastActivityAt),""],
     ["Connected devices",num(a.devices.active)+(a.devices.limit?" of "+a.devices.limit:""),"approximate"],["Unique devices",num(a.devices.unique),""],["Last connection",when(a.devices.lastConnectionAt),""],["Activity window",a.devices.activeWindowMinutes+" min",""]].forEach(function(r){g.appendChild(stat(r[0],String(r[1]),r[2]))});
    box.appendChild(g);box.appendChild(bar(a));
    box.appendChild(el("p",{class:"sub",text:"Devices are counted from requests to this service and told apart by a salted hash of network address and app identity; no addresses are stored or shown. A device counts as connected for "+a.devices.activeWindowMinutes+" minutes after its last request."}));
    if(a.devices.list&&a.devices.list.length){var t=el("table",{class:"tmp-table"},[el("thead",null,[el("tr",null,[el("th",{text:"Device"}),el("th",{text:"First seen"}),el("th",{text:"Last seen"}),el("th",{text:"State"})])])]);var b=el("tbody");a.devices.list.forEach(function(d){b.appendChild(el("tr",null,[el("td",{text:d.label}),el("td",{text:when(d.firstSeen)}),el("td",{text:when(d.lastSeen)}),el("td",{text:d.active?"Active":"Idle"})]))});t.appendChild(b);box.appendChild(el("div",{class:"tmp-scroll"},[t]))}
    if(!quiet)box.scrollIntoView({behavior:"smooth",block:"nearest"});
  }catch(e){box.hidden=false;box.textContent=e.message}
}
async function regen(a){
  if(!window.confirm('Replace the link for "'+a.name+'"? The old link stops working immediately. Usage and limits are kept.'))return;
  try{var r=await jpost("temporary/"+encodeURIComponent(a.id)+"/regenerate",{confirm:true});TA.urls[a.id]=r.manifestUrl;showResult(r,"New link");await loadTemp()}catch(e){window.alert(e.message)}
}
async function removeRec(a){
  if(!window.confirm('Delete the record for "'+a.name+'"? Its usage history will be lost.'))return;
  try{await jpost("temporary/"+encodeURIComponent(a.id),{},"DELETE");TA.open=null;$("#tmpDetail").hidden=true;await loadTemp()}catch(e){window.alert(e.message)}
}
function showResult(r,title){
  var a=r.addon,box=$("#tmpResult");box.hidden=false;box.textContent="";
  box.appendChild(el("strong",{text:title+": "+a.name}));
  box.appendChild(el("div",{class:"tmp-url",text:r.manifestUrl}));
  var b=el("button",{class:"primary",text:"Copy URL"});b.onclick=function(){copy(r.manifestUrl,b)};
  box.appendChild(b);
  box.appendChild(el("p",{class:"sub",text:(a.service==="mochy"?"Mochy":a.service==="lastwave"?"LastWave":a.service==="eclipse"?"Eclipse Music":a.service==="revera"?"Revera (Myspoti)":"BitChord")+" · "+(a.resourceMode==="full"?"Full resources":"Limited resources")+" · Expires "+when(a.expiresAt)+" · allowance "+(a.bandwidth.limit==null?"unlimited":fmt(a.bandwidth.limit))+" · "+(a.devices.limit?a.devices.limit+" devices":"no device limit")}));
  if(a.service==="revera"){var help=el("div",{class:"tmp-warn",text:"Install the TeleFLAC Revera extension, then paste this Manifest URL into its secret setting. Move TeleFLAC above your streaming-service source in Revera Playback settings."});box.appendChild(help);var guide=el("a",{href:"https://github.com/offorodo/teleflac-addon/tree/feat/revera-temporary-addon/revera-extension",target:"_blank",rel:"noopener noreferrer",text:"Revera extension setup guide"});box.appendChild(guide);}
  box.appendChild(el("div",{class:"tmp-warn",text:"This URL is a private access credential. Share it only with people you trust. It is shown only now: just a fingerprint is stored, so it cannot be displayed again. If it is lost or leaked, use New link or Terminate."}));
}
function syncTempForm(){var full=$("#tmpResourceMode").value==="full";$("#tmpLimits").hidden=full;$("#tmpExpiryField").hidden=$("#tmpExpiryMode").value==="permanent"}
$("#tmpResourceMode").onchange=syncTempForm;$("#tmpExpiryMode").onchange=syncTempForm;
$("#tmpGen").onclick=function(){var f=$("#tmpFormCard");f.hidden=!f.hidden;if(!f.hidden&&!$("#tmpExp").value){var d=new Date(Date.now()+7*86400000);d.setMinutes(d.getMinutes()-d.getTimezoneOffset());$("#tmpExp").value=d.toISOString().slice(0,16)}syncTempForm()};
$("#tmpCancel").onclick=function(){$("#tmpFormCard").hidden=true};
$("#tmpCreate").onclick=async function(){
  var st=$("#tmpFormStatus"),btn=$("#tmpCreate");st.textContent="";
  var permanent=$("#tmpExpiryMode").value==="permanent",full=$("#tmpResourceMode").value==="full";
  var exp=!permanent&&$("#tmpExp").value?new Date($("#tmpExp").value).toISOString():"";
  btn.disabled=true;
  try{
    var payload={name:$("#tmpName").value,service:$("#tmpService").value,resourceMode:full?"full":"limited",noExpiry:permanent,expiresAt:exp,deviceLimit:full?0:Number($("#tmpDev").value||0)};
    if(!full)payload.bandwidthBytes=Math.round(Number($("#tmpBw").value)*Number($("#tmpUnit").value));
    var r=await jpost("temporary",payload);
    TA.urls[r.addon.id]=r.manifestUrl;showResult(r,"Created");$("#tmpFormCard").hidden=true;$("#tmpName").value="";await loadTemp();
  }catch(e){st.textContent=e.message}finally{btn.disabled=false}
};
document.querySelector(".tabs").addEventListener("click",function(e){var b=e.target.closest("button[data-tab]");if(!b)return;if(b.dataset.tab==="overview"||b.dataset.tab==="temporary")loadTempOverview();if(b.dataset.tab==="temporary")loadTemp();if(b.dataset.tab==="sources"){var d=document.getElementById("capDetails");if(d&&d.open)loadCapacity()}});
document.getElementById("capDetails").addEventListener("toggle",function(e){if(e.target.open)loadCapacity()});
setInterval(function(){if(document.hidden)return;var o=document.getElementById("overview");if(o&&o.classList.contains("active"))loadTempOverview()},30000);
setInterval(function(){if(document.hidden)return;var v=document.getElementById("temporary");if(v&&v.classList.contains("active"))loadTemp();var s=document.getElementById("sources"),d=document.getElementById("capDetails");if(s&&s.classList.contains("active")&&d&&d.open)loadCapacity()},15000);
})();
`;

export const TEMP_UI = { css, capacityHtml, overviewHtml, sectionHtml, js, tabButton: '<button class="tab" data-tab="temporary">Temporary addons</button>' };
