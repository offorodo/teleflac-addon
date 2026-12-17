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
`;

const capacityHtml = `
<div class="card" id="capCard" style="margin-bottom:14px"><div class="sectionhead"><div><strong>Indexing capacity</strong><p class="sub" id="capLabel">Measuring…</p></div><button id="capRefresh" class="quiet">↻ Refresh</button></div>
<div id="capGrid" class="tmp-grid"></div>
<div class="track"><div id="capBar" class="bar"></div></div>
<div class="toolbar"><label class="label" style="margin:0;align-self:center" for="capSafety">Safety margin</label><input id="capSafety" class="input budget" type="number" min="5" max="50" step="1"><span class="sub" style="align-self:center">% of the RAM limit kept free</span><button id="capSave">Save margin</button></div>
<div id="capNote" class="note"></div></div>`;

const sectionHtml = `
<section id="temporary" class="view"><div class="sectionhead"><div><strong>Temporary addons</strong><p class="sub">Separate, revocable addon links for guests. Each has its own token, expiry, bandwidth allowance and device limit. Your main addon link is never shared.</p></div><button id="tmpGen" class="primary">+ Generate Temporary Addon</button></div>
<div id="tmpMode" class="note"></div>
<div id="tmpSummary" class="tmp-grid"></div>
<div id="tmpFormCard" class="card formcard" hidden><strong>New temporary addon</strong>
<div class="tmp-form">
<div><label class="label" for="tmpName">Name</label><input id="tmpName" class="input" maxlength="60" placeholder="Guest Music Addon"></div>
<div><label class="label" for="tmpExp">Expires</label><input id="tmpExp" class="input" type="datetime-local"></div>
<div><label class="label" for="tmpBw">Bandwidth allowance</label><div class="toolbar"><input id="tmpBw" class="input" type="number" min="1" step="any" value="2" style="flex:1"><select id="tmpUnit" class="input" style="width:90px"><option value="1048576">MB</option><option value="1073741824" selected>GB</option></select></div></div>
<div><label class="label" for="tmpDev">Device limit (0 = unlimited)</label><input id="tmpDev" class="input" type="number" min="0" max="50" step="1" value="3"></div>
</div>
<div class="toolbar" style="margin-top:14px"><button id="tmpCreate" class="primary">Generate</button><button id="tmpCancel" class="quiet">Cancel</button></div><div id="tmpFormStatus" class="status"></div></div>
<div id="tmpResult" class="card" hidden></div>
<div class="card section"><div class="tmp-scroll"><table class="tmp-table"><thead><tr><th>Name</th><th>Status</th><th>Expires</th><th>Limit</th><th>Used</th><th>Remaining</th><th>Devices</th><th>Actions</th></tr></thead><tbody id="tmpRows"><tr><td colspan="8" class="sub">Loading…</td></tr></tbody></table></div></div>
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
  if(!TA.addons.length){tb.appendChild(el("tr",null,[el("td",{colspan:"8",class:"sub",text:"No temporary addons yet."})]));return}
  TA.addons.forEach(function(a){
    var acts=el("div",{class:"tmp-row-actions"},[
      el("button",{text:"Copy URL",disabled:TA.urls[a.id]?null:"disabled",title:TA.urls[a.id]?"Copy the private manifest URL":"The URL is shown only once. Open Manage, then New link, to get a fresh one.",onclick:function(ev){copy(TA.urls[a.id],ev.target)}}),
      el("button",{text:"Manage",onclick:function(){showDetail(a.id)}}),
      el("button",{class:"danger",text:"Terminate",disabled:a.status==="terminated"?"disabled":null,onclick:function(){terminate(a)}})]);
    tb.appendChild(el("tr",null,[
      el("td",{text:a.name}),el("td",null,[badge(a.status)]),el("td",{text:when(a.expiresAt)}),el("td",{text:fmt(a.bandwidth.limit)}),
      el("td",null,[el("div",{text:fmt(a.bandwidth.used)+" ("+Math.round(pct(a))+"%)"}),bar(a)]),
      el("td",{text:fmt(a.bandwidth.remaining)}),el("td",{text:a.devices.active+(a.devices.limit?" / "+a.devices.limit:"")}),el("td",null,[acts])]));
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
    box.appendChild(el("div",{class:"sectionhead"},[el("div",null,[el("strong",{text:a.name}),el("p",{class:"sub",text:"Created "+when(a.createdAt)+" · expires "+when(a.expiresAt)})]),el("div",{class:"toolbar"},[
      el("button",{text:"New link",disabled:live?null:"disabled",title:"Revoke the current link and create a new one",onclick:function(){regen(a)}}),
      el("button",{class:"danger",text:"Terminate",disabled:live?null:"disabled",onclick:function(){terminate(a)}}),
      el("button",{text:"Delete record",disabled:a.status==="active"?"disabled":null,title:"Only for ended addons. History is lost.",onclick:function(){removeRec(a)}}),
      el("button",{class:"quiet",text:"Close",onclick:function(){TA.open=null;box.hidden=true}})])]));
    var g=el("div",{class:"tmp-grid"});
    [["Status",a.status,""],["Allowance",fmt(a.bandwidth.limit),""],["Consumed",fmt(a.bandwidth.used)+" ("+a.bandwidth.percent+"%)",a.bandwidth.mode],["Remaining",fmt(a.bandwidth.remaining),""],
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
  box.appendChild(el("p",{class:"sub",text:"Expires "+when(a.expiresAt)+" · allowance "+fmt(a.bandwidth.limit)+" · "+(a.devices.limit?a.devices.limit+" devices":"no device limit")}));
  box.appendChild(el("div",{class:"tmp-warn",text:"This URL is a private access credential. Share it only with people you trust. It is shown only now: just a fingerprint is stored, so it cannot be displayed again. If it is lost or leaked, use New link or Terminate."}));
}
$("#tmpGen").onclick=function(){var f=$("#tmpFormCard");f.hidden=!f.hidden;if(!f.hidden&&!$("#tmpExp").value){var d=new Date(Date.now()+7*86400000);d.setMinutes(d.getMinutes()-d.getTimezoneOffset());$("#tmpExp").value=d.toISOString().slice(0,16)}};
$("#tmpCancel").onclick=function(){$("#tmpFormCard").hidden=true};
$("#tmpCreate").onclick=async function(){
  var st=$("#tmpFormStatus"),btn=$("#tmpCreate");st.textContent="";
  var exp=$("#tmpExp").value?new Date($("#tmpExp").value).toISOString():"";
  btn.disabled=true;
  try{
    var r=await jpost("temporary",{name:$("#tmpName").value,expiresAt:exp,bandwidthBytes:Math.round(Number($("#tmpBw").value)*Number($("#tmpUnit").value)),deviceLimit:Number($("#tmpDev").value||0)});
    TA.urls[r.addon.id]=r.manifestUrl;showResult(r,"Created");$("#tmpFormCard").hidden=true;$("#tmpName").value="";await loadTemp();
  }catch(e){st.textContent=e.message}finally{btn.disabled=false}
};
document.querySelector(".tabs").addEventListener("click",function(e){var b=e.target.closest("button[data-tab]");if(!b)return;if(b.dataset.tab==="temporary")loadTemp();if(b.dataset.tab==="sources")loadCapacity()});
setInterval(function(){if(document.hidden)return;var v=document.getElementById("temporary");if(v&&v.classList.contains("active"))loadTemp();var s=document.getElementById("sources");if(s&&s.classList.contains("active"))loadCapacity()},15000);
})();
`;

export const TEMP_UI = { css, capacityHtml, sectionHtml, js, tabButton: '<button class="tab" data-tab="temporary">Temporary addons</button>' };
