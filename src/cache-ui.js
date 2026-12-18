// Dashboard markup for the "Cache manager" tab. Spliced into the manager page, which is itself a template literal:
// so no backticks, no dollar-brace and no backslashes may appear below. Song and artist names come from Telegram and are
// only ever written with textContent, never innerHTML. Nothing on this tab can delete or edit the song index.

const css = `
.cm-badge{display:inline-block;border-radius:99px;padding:3px 10px;font-size:11px;font-weight:700;background:#f2f2f4;color:#6e6e73}
.cm-normal{background:#e6f6ec;color:#1b7a43}.cm-elevated{background:#fff4e0;color:#a15c00}
.cm-pressure{background:#ffe9d6;color:#b04a00}.cm-critical{background:#fff1f0;color:#c9342b}
.cm-tag{font-size:10px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;border-radius:6px;padding:1px 6px;margin-left:6px;vertical-align:middle}
.cm-measured{background:#e8f1ff;color:#0a58c9}.cm-estimated{background:#f4ecff;color:#6b3fb5}
.cm-h{margin:18px 0 6px;display:flex;align-items:center;flex-wrap:wrap;gap:6px}
.cm-stack{display:flex;height:10px;border-radius:99px;overflow:hidden;background:#e8e8ed;margin:8px 0 4px}
.cm-stack i{display:block;height:100%}
.cm-hot{background:#e5484d}.cm-warm{background:#f5a524}
.cm-form{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:4px 14px}
.cm-two{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}
.cm-ev td{font-size:12px}.cm-ev td:first-child{white-space:nowrap;color:#6e6e73}
@media(max-width:700px){.cm-form,.cm-two{grid-template-columns:repeat(1,minmax(0,1fr))}}
`;

const sectionHtml = `
<section id="cachemgr" class="view"><div class="sectionhead"><div><strong>Cache manager</strong><p class="sub" id="cmLabel">Loading…</p></div><button id="cmRefresh" class="quiet">&#8635; Refresh</button></div>
<div class="note">The complete catalogue lives in the persistent index (Cold). Hot and Warm are small, temporary copies of the records people actually use. Clearing or evicting them never removes a song from the index.</div>

<div class="cm-h"><strong>Catalogue</strong><span class="cm-tag cm-measured">measured</span><span class="sub" id="cmCatSrc"></span></div>
<div id="cmCat" class="tmp-grid"></div>
<div class="cm-stack" id="cmStack"></div><div class="sub" id="cmStackLabel"></div>

<div class="cm-h"><strong>Cache performance</strong><span class="cm-tag cm-measured">measured</span></div>
<div id="cmPerf" class="tmp-grid"></div>
<div class="card section"><div class="tmp-scroll"><table class="tmp-table"><thead><tr><th>Search answered by</th><th>Searches</th><th>Average</th><th>Median</th><th>95th percentile</th><th>Slowest</th></tr></thead><tbody id="cmLat"></tbody></table></div></div>
<div class="cm-two" style="margin-top:14px">
<div class="card"><strong>Most searched artists</strong><div class="tmp-scroll"><table class="tmp-table"><thead><tr><th>Artist</th><th>Demand</th><th>Songs</th></tr></thead><tbody id="cmArtists"></tbody></table></div></div>
<div class="card"><strong>Most successfully streamed</strong><div class="tmp-scroll"><table class="tmp-table"><thead><tr><th>Song</th><th>Streams</th><th>Tier</th></tr></thead><tbody id="cmSongs"></tbody></table></div></div>
</div>

<div class="cm-h"><strong>Memory</strong><span id="cmState" class="cm-badge">&#8212;</span><span class="sub" id="cmStateNote"></span></div>
<div class="sub">Render&#39;s memory limit covers the whole container (Node, SQLite, the Telegram client and stream buffers), not only the JavaScript heap.</div>
<div class="cm-h"><strong>Process and container</strong><span class="cm-tag cm-measured">measured</span></div>
<div id="cmMemM" class="tmp-grid"></div>
<div class="cm-h"><strong>Cache memory</strong><span class="cm-tag cm-estimated">estimated</span><span class="sub">from a per-record cost model, not a heap snapshot</span></div>
<div id="cmMemE" class="tmp-grid"></div>

<div class="cm-h"><strong>Controls</strong></div>
<div class="card formcard">
<div class="cm-form">
<div><label class="label" for="cmEnabled">Automatic cache management</label><select id="cmEnabled" class="input"><option value="true">On</option><option value="false">Off (every search goes to the index)</option></select></div>
<div><label class="label" for="cmSafety">Memory safety limit (% of RAM kept free)</label><input id="cmSafety" class="input" type="number" min="5" max="50" step="1"></div>
<div><label class="label" for="cmMax">Largest cache size (MB)</label><input id="cmMax" class="input" type="number" min="1" max="512" step="1"></div>
<div><label class="label" for="cmHotOk">Hot: successful-stream score needed</label><input id="cmHotOk" class="input" type="number" min="1" step="1"></div>
<div><label class="label" for="cmHotScore">Hot: overall score needed</label><input id="cmHotScore" class="input" type="number" min="1" step="1"></div>
<div><label class="label" for="cmDemote">Hot: keep until score falls below (share)</label><input id="cmDemote" class="input" type="number" min="0.1" max="1" step="0.05"></div>
<div><label class="label" for="cmPromote">Songs promoted to Warm per search</label><input id="cmPromote" class="input" type="number" min="1" max="10" step="1"></div>
<div><label class="label" for="cmHalf">Popularity half-life (hours)</label><input id="cmHalf" class="input" type="number" min="1" step="1"></div>
<div><label class="label" for="cmRetain">Keep usage statistics (days)</label><input id="cmRetain" class="input" type="number" min="1" max="365" step="1"></div>
</div>
<div class="toolbar" style="margin-top:14px"><button id="cmSave" class="primary">Save settings</button><button id="cmClear" class="quiet">Clear Hot and Warm memory</button><button id="cmClearStats" class="quiet">Reset usage statistics</button></div>
<div id="cmStatus" class="status"></div>
<div class="sub">Clearing only empties temporary memory. The song index is not reachable from these buttons.</div>
</div>

<div class="cm-h"><strong>Cache events</strong><select id="cmType" class="input" style="width:auto"><option value="">All events</option><option value="hot_hit">Hot hits</option><option value="warm_hit">Warm hits</option><option value="cold_lookup">Cold lookups</option><option value="promotion">Promotions</option><option value="demotion">Demotions</option><option value="eviction">Evictions</option><option value="memory_pressure">Memory pressure</option><option value="cache_warmed">Cache warming</option><option value="search_failed">Failed searches</option><option value="cache_invalidated">Invalidations</option></select></div>
<div class="card section"><div class="tmp-scroll"><table class="tmp-table cm-ev"><thead><tr><th>Time</th><th>Event</th><th>Details</th></tr></thead><tbody id="cmEvents"></tbody></table></div></div>
</section>`;

const js = `
(function(){
var CM={busy:false};
function el(tag,props,kids){var n=document.createElement(tag);if(props)for(var k in props){var v=props[k];if(v==null)continue;if(k==="text")n.textContent=v;else if(k==="class")n.className=v;else if(k.slice(0,2)==="on")n[k]=v;else n.setAttribute(k,v)}(kids||[]).forEach(function(c){if(c!=null)n.appendChild(typeof c==="string"?document.createTextNode(c):c)});return n}
function jpost(path,body){return api(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body||{})})}
function num(n){return n==null?"—":Number(n).toLocaleString()}
function fb(n){if(n==null)return "—";var u=["B","KB","MB","GB"],i=0,v=Number(n);while(v>=1024&&i<3){v/=1024;i++}return (i===0?v.toFixed(0):v.toFixed(1))+" "+u[i]}
function ms(n){return n==null?"—":(n<10?n.toFixed(2):n.toFixed(1))+" ms"}
function stat(label,value,sub){return el("div",{class:"tmp-stat"},[el("b",{text:value}),el("span",{text:label+(sub?" · "+sub:"")})])}
function fill(id,items){var g=$(id);g.textContent="";items.forEach(function(s){g.appendChild(stat(s[0],s[1],s[2]))})}
function row(cells){return el("tr",null,cells.map(function(c){return el("td",{text:c==null?"—":String(c)})}))}
function empty(tb,cols,text){tb.textContent="";var td=el("td",{colspan:String(cols),class:"sub",text:text});tb.appendChild(el("tr",null,[td]))}

function render(c){
  var cat=c.catalogue,p=c.performance,m=c.memory;
  $("#cmLabel").textContent=(c.enabled?"Automatic cache management is on":"Automatic cache management is off")+" · index store: "+c.store+(c.indexFeatures&&c.indexFeatures.fts?" with full-text index":" (no full-text index)");
  $("#cmCatSrc").textContent="total read from the "+cat.source;
  fill("#cmCat",[["Indexed audio files",num(cat.totalIndexedFiles),"all tiers"],["Distinct songs",num(cat.distinctSongs)],["Audio variants",num(cat.audioVariants)],["In Hot",num(cat.hot)],["In Warm",num(cat.warm)],["In Cold only",num(cat.cold)],["Cached in RAM",num(cat.cached)],["Share cached",cat.cachedPercent+"%"]]);
  var t=Math.max(1,cat.totalIndexedFiles),st=$("#cmStack");st.textContent="";
  st.appendChild(el("i",{class:"cm-hot",style:"width:"+Math.max(cat.hot?0.5:0,cat.hot/t*100)+"%"}));st.appendChild(el("i",{class:"cm-warm",style:"width:"+Math.max(cat.warm?0.5:0,cat.warm/t*100)+"%"}));
  $("#cmStackLabel").textContent="Hot "+num(cat.hot)+" · Warm "+num(cat.warm)+" · the rest of the catalogue is read from the index when needed. Index size on disk: "+fb(cat.indexFileBytes);
  fill("#cmPerf",[["Hot hits",num(p.hotHits)],["Warm hits",num(p.warmHits)],["Known misses",num(p.negativeHits)],["Cold index lookups",num(p.coldLookups)],["Cache hit rate",p.hitRate==null?"—":p.hitRate+"%"],["Failed cold lookups",num(p.failedColdLookups)],["Promotions",num(p.promotions),num(p.promotionsToHot)+" to Hot"],["Demotions",num(p.demotions)],["Evictions",num(p.evictions)],["Invalidations",num(p.invalidations)],["Shared identical searches",num(p.singleFlightShared)],["Streams counted",num(p.streams.successful),num(p.streams.failed)+" failed · "+num(p.streams.partial)+" partial"]]);
  var lb=$("#cmLat");lb.textContent="";[["Hot","hot"],["Warm","warm"],["Known miss","negative"],["Cold index","cold"]].forEach(function(r){var s=p.latencyMs[r[1]];lb.appendChild(row([r[0],num(s.count),ms(s.avgMs),ms(s.p50Ms),ms(s.p95Ms),ms(s.maxMs)]))});
  var ab=$("#cmArtists");ab.textContent="";if(!p.topArtists.length)empty(ab,3,"No artist searches yet.");p.topArtists.forEach(function(a){ab.appendChild(row([a.name,a.score,a.songs]))});
  var sb=$("#cmSongs");sb.textContent="";if(!p.topSongs.length)empty(sb,3,"No successful streams recorded yet.");p.topSongs.forEach(function(s){sb.appendChild(row([(s.title||("#"+s.id))+(s.artist?" — "+s.artist:""),s.streams,s.tier]))});
  var stt=$("#cmState");stt.textContent=m.state;stt.className="cm-badge cm-"+m.state;
  $("#cmStateNote").textContent=({normal:"Cache may grow within its budget.",elevated:"Cache growth is paused.",pressure:"Evicting low-value cache entries.",critical:"Cache is shrunk to the minimum; background indexing is slowed.",unmonitored:"Memory limit not detected; a conservative fixed budget is used."})[m.state]||"";
  var x=m.measured,e=m.estimated;
  fill("#cmMemM",[["Process RSS",fb(x.rssBytes)],["Heap used",fb(x.heapUsedBytes),"limit "+fb(x.heapLimitBytes)],["External",fb(x.externalBytes)],["ArrayBuffers",fb(x.arrayBuffersBytes)],["Container working set",fb(x.containerWorkingSetBytes),x.containerScope],["Container limit",fb(x.containerLimitBytes),x.limitSource||"not detected"],["Safe limit",fb(x.safeLimitBytes),(c.safetyPercent||"?")+"% kept free"],["Free before safe limit",fb(x.headroomBytes)]]);
  fill("#cmMemE",[["Hot tier",fb(e.hotBytes)],["Warm tier",fb(e.warmBytes)],["Remembered queries",fb(e.queryMemoBytes)],["Usage statistics",fb(e.usageStatsBytes)],["Cache total",fb(e.cacheTotalBytes),"budget "+fb(m.budget.allowedBytes)],["Active stream buffers",fb(e.streamBuffersBytes),num(e.activeStreams)+" streams, kept separate"],["Telegram client","in RSS","not measurable alone"]]);
  var s=c.settings;
  if(document.activeElement&&document.activeElement.closest&&!document.activeElement.closest("#cachemgr .formcard")||!CM.filled){
    $("#cmEnabled").value=String(s.enabled);$("#cmEnabled").disabled=Boolean(s.lockedByEnvironment);$("#cmSafety").value=c.safetyPercent;$("#cmMax").value=Math.round(s.maxCacheBytes/1048576);$("#cmHotOk").value=s.hotMinSuccessScore;$("#cmHotScore").value=s.hotMinScore;$("#cmDemote").value=s.hotDemoteRatio;$("#cmPromote").value=s.promotePerSearch;$("#cmHalf").value=s.halfLifeHours;$("#cmRetain").value=s.retentionDays;CM.filled=true;
  }
}
async function loadEvents(){
  try{var d=await api("cache/events?limit=100"+($("#cmType").value?"&type="+encodeURIComponent($("#cmType").value):""));var tb=$("#cmEvents");tb.textContent="";
    if(!d.events.length)empty(tb,3,"No cache events yet.");
    d.events.forEach(function(ev){var bits=[];var song=[ev.title,ev.artist].filter(Boolean).join(" — ");if(song)bits.push(song);else if(ev.id)bits.push("#"+ev.id);if(ev.query)bits.push('query "'+ev.query+'"');if(ev.from&&ev.to)bits.push(ev.from+" → "+ev.to);else if(ev.tier)bits.push(ev.tier);if(ev.count!=null)bits.push(ev.count+" records");if(ev.state)bits.push((ev.prevState?ev.prevState+" → ":"")+ev.state);if(ev.ms!=null)bits.push(ev.ms+" ms");if(ev.reason)bits.push(ev.reason);if(ev.error)bits.push(ev.error);tb.appendChild(row([new Date(ev.at).toLocaleTimeString(),ev.label,bits.join(" · ")]))});
  }catch(e){empty($("#cmEvents"),3,"Events unavailable: "+e.message)}
}
async function loadCache(){
  if(CM.busy)return;CM.busy=true;
  try{var c=await api("cache");if(!c.available){$("#cmLabel").textContent="The cache manager is not available in this build.";return}render(c);await loadEvents()}
  catch(e){$("#cmLabel").textContent="Cache manager unavailable: "+e.message}finally{CM.busy=false}
}
$("#cmRefresh").onclick=loadCache;
$("#cmType").onchange=loadEvents;
function say(t){$("#cmStatus").textContent=t}
$("#cmSave").onclick=async function(){
  say("Saving…");
  try{await jpost("cache/settings",{enabled:$("#cmEnabled").value==="true",safetyPercent:Number($("#cmSafety").value),maxCacheBytes:Math.round(Number($("#cmMax").value)*1048576),hotMinSuccessScore:Number($("#cmHotOk").value),hotMinScore:Number($("#cmHotScore").value),hotDemoteRatio:Number($("#cmDemote").value),promotePerSearch:Number($("#cmPromote").value),halfLifeHours:Number($("#cmHalf").value),retentionDays:Number($("#cmRetain").value)});CM.filled=false;say("Saved.");await loadCache()}
  catch(e){say(e.message)}
};
$("#cmClear").onclick=async function(){try{var r=await jpost("cache/clear",{scope:"cache"});say("Cleared "+r.removed+" cached records. The song index was not changed.");await loadCache()}catch(e){say(e.message)}};
$("#cmClearStats").onclick=async function(){if(!window.confirm("Forget which songs were popular? Hot and Warm memory will be rebuilt from new activity. The song index is not affected."))return;try{await jpost("cache/clear",{scope:"stats",confirm:true});say("Usage statistics reset. The song index was not changed.");await loadCache()}catch(e){say(e.message)}};
document.querySelector(".tabs").addEventListener("click",function(e){var b=e.target.closest("button[data-tab]");if(b&&b.dataset.tab==="cachemgr")loadCache()});
setInterval(function(){if(document.hidden)return;var v=document.getElementById("cachemgr");if(v&&v.classList.contains("active"))loadCache()},10000);
})();
`;

export const CACHE_UI = { css, sectionHtml, js, tabButton: '<button class="tab" data-tab="cachemgr">Cache manager</button>' };
