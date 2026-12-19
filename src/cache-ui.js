// Dashboard markup for the "Cache manager" tab. Spliced into the manager page, which is itself a template literal:
// so no backticks, no dollar-brace and no backslashes may appear below. Song and artist names come from Telegram and are
// only ever written with textContent, never innerHTML. Nothing on this tab can delete or edit the song index.

const css = `
#cachemgr,#cacheOverview{font-family:-apple-system,BlinkMacSystemFont,"SF Pro Display","Inter","Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased;color:#1d1d1f}
#cacheOverview .co-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px;margin-top:14px}
#cacheOverview .co-kpis>div{padding:10px 12px;border-radius:12px;background:#f5f5f7}
#cacheOverview .co-kpis b{display:block;font-size:19px;font-weight:650;font-variant-numeric:tabular-nums;letter-spacing:-.01em}
#cacheOverview .co-kpis span{font-size:11.5px;color:#6e6e73}
#cacheOverview .co-tiers{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:14px;margin-top:16px}
#cacheOverview .co-th{display:flex;align-items:center;gap:8px}
#cacheOverview .co-th b{margin-left:auto;font-size:17px;font-variant-numeric:tabular-nums}
#cacheOverview .co-dot{width:9px;height:9px;border-radius:50%}
#cacheOverview .co-dot.hot,#cacheOverview .co-bar i.hot{background:#ff6a3d}
#cacheOverview .co-dot.warm,#cacheOverview .co-bar i.warm{background:#f5a524}
#cacheOverview .co-dot.cold,#cacheOverview .co-bar i.cold{background:#7f9cc7}
#cacheOverview .co-bar{height:8px;border-radius:99px;background:#ececf0;margin:8px 0 4px;overflow:hidden}
#cacheOverview .co-bar i{display:block;height:100%;width:0;border-radius:99px;transition:width .5s}
#cacheOverview .co-pct{font-size:11.5px;color:#6e6e73}
#cacheOverview .co-tier p{margin:6px 0 0;font-size:12.5px;line-height:1.45;color:#515154}
#cacheOverview .co-note{margin:14px 0 0;font-size:12.5px;color:#6e6e73}
.cm-badge{display:inline-flex;align-items:center;gap:6px;border-radius:99px;padding:4px 12px;font-size:12px;font-weight:600;background:#f5f5f7;color:#6e6e73}
.cm-badge:before{content:"";width:7px;height:7px;border-radius:50%;background:currentColor}
.cm-normal{background:#eaf7ee;color:#248a3d}.cm-elevated{background:#fff6e5;color:#b25000}
.cm-pressure{background:#fff0e0;color:#c93400}.cm-critical{background:#fff0ef;color:#d70015}
.cm-tag{font-size:10px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;border-radius:99px;padding:2px 8px;margin-left:6px;vertical-align:middle}
.cm-measured{background:#eef4ff;color:#0066cc}.cm-estimated{background:#f5eeff;color:#8944ab}
.cm-h{margin:44px 0 12px;display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.cm-h strong{font-size:21px;font-weight:600;letter-spacing:-.01em}
.cm-hero{background:#fff;border-radius:28px;padding:44px 40px 32px;margin-top:8px}
.cm-head{font-size:32px;font-weight:600;line-height:1.14;letter-spacing:-.022em;margin:0 0 14px;max-width:760px}
.cm-strip{display:flex;flex-wrap:wrap;margin:34px 0 8px}
.cm-strip>div{flex:1 1 150px;padding:0 20px 14px 0}
.cm-strip b{display:block;font-size:40px;font-weight:600;letter-spacing:-.03em;line-height:1.05}
.cm-strip span{display:block;margin-top:6px;font-size:13px;color:#6e6e73}
.cm-stack{display:flex;height:8px;border-radius:99px;overflow:hidden;background:#e8e8ed;margin:22px 0 14px}
.cm-stack i{display:block;height:100%}
.cm-hot{background:#ff453a}.cm-warm{background:#ff9f0a}.cm-cold{background:#d2d2d7}
.cm-legend{font-size:14px;line-height:1.45}
.cm-legend>div{display:flex;gap:10px;align-items:baseline;padding:5px 0}
.cm-legend em{display:inline-block;width:8px;height:8px;border-radius:50%;flex:none}
.cm-legend b{min-width:96px;font-weight:600}.cm-legend b span{font-weight:400;color:#6e6e73;margin-left:4px}.cm-legend>div>span{color:#6e6e73}
.cm-note{font-size:12px;color:#86868b;margin-top:10px}
.cm-form{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:18px 24px}
.cm-two{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:28px}
.cm-cols{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 48px}
.cm-rows{display:block;margin:4px 0 10px}
.cm-rows>div{display:flex;justify-content:space-between;gap:16px;padding:10px 0;border-bottom:1px solid #e8e8ed;font-size:14px}
.cm-rows>div:last-child{border-bottom:0}
.cm-rows span{color:#6e6e73}.cm-rows b{font-weight:500;text-align:right}.cm-rows i{font-style:normal;color:#86868b;font-size:12px;margin-left:6px}
.cm-compact>div{padding:5px 0;font-size:13px}
.cm-sub{display:flex;align-items:center;gap:6px;margin:6px 0 4px;font-size:14px}.cm-sub .cm-tag{margin-left:0}
.cm-panel{background:#fff;border:0;border-radius:22px;padding:8px 28px 22px;box-shadow:0 0 0 1px #e8e8ed}
.cm-panel label.label{font-size:12px;color:#6e6e73;font-weight:500}
.cm-det{margin-top:0;border:0;border-top:1px solid #d2d2d7;border-radius:0;padding:4px 0;background:transparent}
.cm-det>summary{cursor:pointer;font-weight:600;font-size:19px;letter-spacing:-.01em;padding:18px 0;list-style:none}
.cm-det>summary::-webkit-details-marker{display:none}
.cm-det>summary:after{content:"+";float:right;font-weight:300;font-size:26px;line-height:1;color:#86868b}
.cm-det[open]>summary:after{content:"–"}
.cm-ev td{font-size:12px}.cm-ev td:first-child{white-space:nowrap;color:#86868b}
@media(max-width:700px){.cm-hero{padding:28px 22px 22px;border-radius:22px}.cm-head{font-size:25px}.cm-strip b{font-size:30px}.cm-form,.cm-two,.cm-cols{grid-template-columns:1fr}}
`;

const sectionHtml = `
<section id="cachemgr" class="view"><div class="sectionhead"><div><strong>Cache manager</strong><p class="sub" id="cmLabel">Loading…</p></div><div class="toolbar"><button id="cmToggle" class="quiet" aria-pressed="true" disabled>Cache manager: &#8212;</button><button type="button" id="cmHelp" class="info" aria-label="Cache behaviour and benchmark comparison" aria-expanded="false" data-info-html="&lt;div class=&quot;cm-help&quot;&gt;&lt;h3&gt;How cache ON and OFF work&lt;/h3&gt;&lt;p&gt;&lt;b&gt;ON&lt;/b&gt; checks Hot RAM, then Warm RAM. A hit can return quickly from memory. If a song is in neither tier, ON falls back to the saved SQLite index.&lt;/p&gt;&lt;p&gt;&lt;b&gt;OFF&lt;/b&gt; bypasses Hot and Warm and queries that same SQLite index directly. For a Cold song, both modes do essentially the same index lookup and should take roughly the same time to prepare. ON can add a small cache-check overhead, so timings may not be exactly identical.&lt;/p&gt;&lt;p&gt;OFF does not mean zero RAM: SQLite and the operating system can still cache database pages.&lt;/p&gt;&lt;h3&gt;Your reported benchmark&lt;/h3&gt;&lt;div class=&quot;cm-help-chart&quot;&gt;&lt;div class=&quot;cm-help-chart-title&quot;&gt;Idle RAM · lower is better&lt;/div&gt;&lt;div class=&quot;cm-help-bar-row&quot;&gt;&lt;span&gt;ON&lt;/span&gt;&lt;div class=&quot;cm-help-track&quot;&gt;&lt;i style=&quot;width:70.2%&quot;&gt;&lt;/i&gt;&lt;/div&gt;&lt;b&gt;17.4%&lt;/b&gt;&lt;/div&gt;&lt;div class=&quot;cm-help-bar-row off&quot;&gt;&lt;span&gt;OFF&lt;/span&gt;&lt;div class=&quot;cm-help-track&quot;&gt;&lt;i style=&quot;width:100%&quot;&gt;&lt;/i&gt;&lt;/div&gt;&lt;b&gt;24.8%&lt;/b&gt;&lt;/div&gt;&lt;/div&gt;&lt;table class=&quot;cm-help-table&quot;&gt;&lt;thead&gt;&lt;tr&gt;&lt;th&gt;Measure&lt;/th&gt;&lt;th&gt;Cache ON&lt;/th&gt;&lt;th&gt;Cache OFF&lt;/th&gt;&lt;/tr&gt;&lt;/thead&gt;&lt;tbody&gt;&lt;tr&gt;&lt;td&gt;Idle RAM (512 MB)&lt;/td&gt;&lt;td&gt;17.4%&lt;/td&gt;&lt;td&gt;24.8%&lt;/td&gt;&lt;/tr&gt;&lt;tr&gt;&lt;td&gt;Hot search time&lt;/td&gt;&lt;td&gt;0.02 ms&lt;/td&gt;&lt;td&gt;2.25 ms&lt;/td&gt;&lt;/tr&gt;&lt;tr&gt;&lt;td&gt;CPU at 10 searches/sec&lt;/td&gt;&lt;td&gt;0.14%&lt;/td&gt;&lt;td&gt;26%&lt;/td&gt;&lt;/tr&gt;&lt;/tbody&gt;&lt;/table&gt;&lt;div class=&quot;cm-help-takeaway&quot;&gt;&lt;b&gt;What this means&lt;/b&gt;&lt;ul&gt;&lt;li&gt;About 30% less idle RAM with ON in this test.&lt;/li&gt;&lt;li&gt;About 99.1% lower Hot-search latency with ON.&lt;/li&gt;&lt;li&gt;About 99.5% lower CPU use in the reported test.&lt;/li&gt;&lt;/ul&gt;&lt;/div&gt;&lt;p class=&quot;cm-help-foot&quot;&gt;These are results from your reported test, not a guarantee. Results depend on workload and environment. Turning cache OFF clears temporary Hot/Warm memory only; songs, the SQLite index, backups and snapshots are not deleted. Cache memory is managed automatically when memory is tight.&lt;/p&gt;&lt;/div&gt;">>i</button><button id="cmRefresh" class="quiet">&#8635; Refresh</button></div></div>

<div class="cm-hero">
<div id="cmHeadline" class="cm-head">Loading…</div>
<div class="sub"><span id="cmState" class="cm-badge">&#8212;</span> <span id="cmStateNote"></span></div>
<div id="cmKey" class="cm-strip"></div>
<div class="cm-stack" id="cmStack" style="margin-top:14px"></div>
<div class="cm-legend">
<div><em class="cm-hot"></em><b>Hot <span id="cmTHot">&#8212;</span></b><span>Songs you play again and again. Kept in memory for the fastest answers.</span></div>
<div><em class="cm-warm"></em><b>Warm <span id="cmTWarm">&#8212;</span></b><span>Searched or played recently. Kept in memory for a while.</span></div>
<div><em class="cm-cold"></em><b>Cold <span id="cmTCold">&#8212;</span></b><span>Everything else. Always safe in the saved index and found on demand.</span></div>
</div>
<div class="sub" id="cmStackLabel" style="margin-top:6px"></div>
<div class="cm-note">Clearing or evicting Hot and Warm never removes a song from your library.</div>
</div>

<div class="cm-h"><strong>Settings</strong></div>
<div class="cm-panel formcard">
<div class="cm-form">
<div><label class="label" for="cmEnabled">Automatic cache management</label><select id="cmEnabled" class="input"><option value="true">On</option><option value="false">Off (every search goes to the index)</option></select></div>
<div><label class="label" for="cmSafety">Memory kept free (% of RAM)</label><input id="cmSafety" class="input" type="number" min="5" max="50" step="1"></div>
<div><label class="label" for="cmMax">Largest cache size (MB)</label><input id="cmMax" class="input" type="number" min="1" max="512" step="1"></div>
</div>
<details class="cm-det"><summary>Advanced settings</summary>
<div class="cm-form" style="padding-bottom:10px">
<div><label class="label" for="cmHotOk">Hot: successful-stream score needed</label><input id="cmHotOk" class="input" type="number" min="1" step="1"></div>
<div><label class="label" for="cmHotScore">Hot: overall score needed</label><input id="cmHotScore" class="input" type="number" min="1" step="1"></div>
<div><label class="label" for="cmDemote">Hot: keep until score falls below (share)</label><input id="cmDemote" class="input" type="number" min="0.1" max="1" step="0.05"></div>
<div><label class="label" for="cmPromote">Songs promoted to Warm per search</label><input id="cmPromote" class="input" type="number" min="1" max="10" step="1"></div>
<div><label class="label" for="cmHalf">Popularity half-life (hours)</label><input id="cmHalf" class="input" type="number" min="1" step="1"></div>
<div><label class="label" for="cmRetain">Keep usage statistics (days)</label><input id="cmRetain" class="input" type="number" min="1" max="365" step="1"></div>
</div></details>
<div class="toolbar" style="margin-top:14px"><button id="cmSave" class="primary">Save settings</button><button id="cmClear" class="quiet">Clear Hot and Warm memory</button><button id="cmClearStats" class="quiet">Reset usage statistics</button></div>
<div id="cmStatus" class="status"></div>
<div class="sub">The song index cannot be changed or deleted from this page.</div>
</div>

<div class="cm-h"><strong>Most played</strong></div>
<div class="cm-two">
<div><strong>Songs</strong><div class="tmp-scroll"><table class="tmp-table"><thead><tr><th>Song</th><th>Plays</th><th>Tier</th></tr></thead><tbody id="cmSongs"></tbody></table></div></div>
<div><strong>Most searched artists</strong><div class="tmp-scroll"><table class="tmp-table"><thead><tr><th>Artist</th><th>Demand</th><th>Songs</th></tr></thead><tbody id="cmArtists"></tbody></table></div></div>
</div>

<div class="cm-h" style="margin-bottom:0"><strong>Details</strong></div>
<details class="cm-det"><summary>Speed and activity <span class="cm-tag cm-measured">measured</span></summary>
<div class="cm-cols"><div id="cmCat" class="cm-rows"></div><div id="cmPerf" class="cm-rows"></div></div>
<div class="tmp-scroll" style="margin-top:10px"><table class="tmp-table"><thead><tr><th>Search answered by</th><th>Searches</th><th>Average</th><th>Median</th><th>95th percentile</th><th>Slowest</th></tr></thead><tbody id="cmLat"></tbody></table></div>
<div class="sub" id="cmCatSrc" style="padding-bottom:10px"></div>
</details>

<details class="cm-det"><summary>Memory details</summary>
<div class="cm-cols" style="padding-bottom:8px">
<div><div class="cm-sub"><strong>Process and container</strong><span class="cm-tag cm-measured">measured</span></div><div id="cmMemM" class="cm-rows cm-compact"></div></div>
<div><div class="cm-sub"><strong>Cache memory</strong><button type="button" class="info" aria-label="More information" aria-expanded="false" data-info="Render&#39;s limit covers the whole container, not just the JavaScript heap. Cache figures come from a per-record cost model, not a heap snapshot.">i</button><span class="cm-tag cm-estimated">estimated</span></div><div id="cmMemE" class="cm-rows cm-compact"></div><div class="cm-stack" id="cmBudget" style="height:6px;margin:6px 0 2px"></div><div class="sub" id="cmBudgetLabel" style="font-size:11px"></div></div>
</div>

</details>

<details class="cm-det"><summary>Cache events and evictions</summary>
<div style="padding-bottom:6px"><select id="cmType" class="input" style="width:auto"><option value="">All events</option><option value="hot_hit">Hot hits</option><option value="warm_hit">Warm hits</option><option value="cold_lookup">Cold lookups</option><option value="promotion">Promotions</option><option value="demotion">Demotions</option><option value="eviction">Evictions</option><option value="memory_pressure">Memory pressure</option><option value="cache_warmed">Cache warming</option><option value="search_failed">Failed searches</option><option value="cache_invalidated">Invalidations</option></select></div>
<div class="tmp-scroll" style="max-height:360px;overflow:auto"><table class="tmp-table cm-ev"><thead><tr><th>Time</th><th>Event</th><th>Details</th></tr></thead><tbody id="cmEvents"></tbody></table></div>
</details>
</section>`;

const overviewHtml = `<div class="card panel" id="cacheOverview" aria-label="Cache manager overview"><div class="sectionhead"><div><strong>Cache manager</strong><p class="sub" id="coHeadline">Loading&hellip;</p></div><button class="quiet" data-goto="cachemgr">Open tab &rarr;</button></div><div class="co-kpis"><div><b id="coTotal">&mdash;</b><span>Songs indexed</span></div><div><b id="coCached">&mdash;</b><span>Kept in memory</span></div><div><b id="coRate">&mdash;</b><span>Answered instantly</span></div><div><b id="coMedian">&mdash;</b><span>Typical search &middot; median</span></div><div><b id="coDisk">&mdash;</b><span>Saved index on disk</span></div></div><div class="co-tiers"><div class="co-tier"><div class="co-th"><span class="co-dot hot"></span><strong>Hot</strong><b id="coHot">&mdash;</b></div><div class="co-bar"><i id="coHotBar" class="hot"></i></div><span class="co-pct" id="coHotPct">&nbsp;</span><p>Frequently played songs, prioritized for fastest access.</p></div><div class="co-tier"><div class="co-th"><span class="co-dot warm"></span><strong>Warm</strong><b id="coWarm">&mdash;</b></div><div class="co-bar"><i id="coWarmBar" class="warm"></i></div><span class="co-pct" id="coWarmPct">&nbsp;</span><p>Recently searched or played songs.</p></div><div class="co-tier"><div class="co-th"><span class="co-dot cold"></span><strong>Cold</strong><b id="coCold">&mdash;</b></div><div class="co-bar"><i id="coColdBar" class="cold"></i></div><span class="co-pct" id="coColdPct">&nbsp;</span><p>Remaining songs, safely stored in the saved index and found on demand.</p></div></div><p class="co-note">Evicting Hot and Warm never removes songs from your library.</p></div>`;

const js = `
(function(){
var CM={busy:false};
function el(tag,props,kids){var n=document.createElement(tag);if(props)for(var k in props){var v=props[k];if(v==null)continue;if(k==="text")n.textContent=v;else if(k==="class")n.className=v;else if(k.slice(0,2)==="on")n[k]=v;else n.setAttribute(k,v)}(kids||[]).forEach(function(c){if(c!=null)n.appendChild(typeof c==="string"?document.createTextNode(c):c)});return n}
function jpost(path,body){return api(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body||{})})}
function num(n){return n==null?"—":Number(n).toLocaleString()}
function fb(n){if(n==null)return "—";var u=["B","KB","MB","GB"],i=0,v=Number(n);while(v>=1024&&i<3){v/=1024;i++}return (i===0?v.toFixed(0):v.toFixed(1))+" "+u[i]}
function ms(n){return n==null?"—":(n<10?n.toFixed(2):n.toFixed(1))+" ms"}
function fill(id,items){var g=$(id);g.textContent="";var strip=g.classList.contains("cm-strip");items.forEach(function(s){
  if(strip)g.appendChild(el("div",null,[el("b",{text:s[1]}),el("span",{text:s[0]+(s[2]?" · "+s[2]:"")})]));
  else g.appendChild(el("div",null,[el("span",{text:s[0]}),el("b",null,[s[1],s[2]?el("i",{text:s[2]}):null])]))})}
function row(cells){return el("tr",null,cells.map(function(c){return el("td",{text:c==null?"—":String(c)})}))}
function empty(tb,cols,text){tb.textContent="";var td=el("td",{colspan:String(cols),class:"sub",text:text});tb.appendChild(el("tr",null,[td]))}

function typical(p){var l=p.latencyMs;var h=(l.hot.count+l.warm.count),c=l.cold.count;var pick=h>=c&&h>0?(l.warm.count>l.hot.count?l.warm:l.hot):l.cold;return pick.p50Ms}
function headline(c){
  var m=c.memory,p=c.performance;
  if(!c.enabled)return "The cache is off. Every search reads the saved index directly.";
  if(m.state==="critical")return "Memory is very tight. The cache has shrunk to protect streaming.";
  if(m.state==="pressure")return "Memory is getting full. The cache is dropping rarely used songs.";
  if(m.state==="elevated")return "Memory is fairly full. The cache has stopped growing.";
  if(p.searches<5)return "Cache is on \u00b7 "+num(c.catalogue.cached)+" of "+num(c.catalogue.totalIndexedFiles)+" songs kept in memory.";
  return "Working well. "+(p.hitRate==null?"":p.hitRate+"% of searches are answered instantly from memory.");
}
function overview(c,head){
  var o=document.getElementById("cacheOverview");if(!o)return;
  var cat=c.catalogue,p=c.performance,t=Math.max(1,cat.totalIndexedFiles);
  $("#coHeadline").textContent=head;
  $("#coTotal").textContent=num(cat.totalIndexedFiles);
  $("#coCached").textContent=num(cat.cached)+" \u00b7 "+cat.cachedPercent+"%";
  $("#coRate").textContent=p.hitRate==null?"\u2014":p.hitRate+"%";
  $("#coMedian").textContent=ms(typical(p));
  $("#coDisk").textContent=fb(cat.indexFileBytes);
  [["Hot",cat.hot],["Warm",cat.warm],["Cold",cat.cold]].forEach(function(r){
    var pct=r[1]/t*100;
    $("#co"+r[0]).textContent=num(r[1]);
    $("#co"+r[0]+"Pct").textContent=pct.toFixed(pct>0&&pct<10?1:0)+"% of library";
    $("#co"+r[0]+"Bar").style.width=(r[1]?Math.max(1.5,pct):0)+"%";
  });
}
function render(c){
  var cat=c.catalogue,p=c.performance,m=c.memory;
  $("#cmLabel").textContent=(c.enabled?"Automatic cache management is on":"Automatic cache management is off")+" · index store: "+c.store+(c.indexFeatures&&c.indexFeatures.fts?" with full-text index":" (no full-text index)");
  syncToggle(c);
  var head=headline(c);$("#cmHeadline").textContent=head;
  fill("#cmKey",[["Songs indexed",num(cat.totalIndexedFiles),"whole library"],["Kept in memory",num(cat.cached),cat.cachedPercent+"% of library"],["Answered instantly",p.hitRate==null?"—":p.hitRate+"%","of searches"],["Typical search",ms(typical(p)),"median"]]);
  $("#cmTHot").textContent=num(cat.hot);$("#cmTWarm").textContent=num(cat.warm);$("#cmTCold").textContent=num(cat.cold);
  overview(c,head);
  $("#cmCatSrc").textContent="total read from the "+cat.source;
  fill("#cmCat",[["Indexed audio files",num(cat.totalIndexedFiles),"all tiers"],["Distinct songs",num(cat.distinctSongs)],["Audio variants",num(cat.audioVariants)],["In Hot",num(cat.hot)],["In Warm",num(cat.warm)],["In Cold only",num(cat.cold)],["Cached in RAM",num(cat.cached)],["Share cached",cat.cachedPercent+"%"]]);
  var t=Math.max(1,cat.totalIndexedFiles),st=$("#cmStack");st.textContent="";
  st.appendChild(el("i",{class:"cm-hot",style:"width:"+Math.max(cat.hot?0.5:0,cat.hot/t*100)+"%"}));st.appendChild(el("i",{class:"cm-warm",style:"width:"+Math.max(cat.warm?0.5:0,cat.warm/t*100)+"%"}));
  $("#cmStackLabel").textContent="Saved index size on disk: "+fb(cat.indexFileBytes);
  fill("#cmPerf",[["Hot hits",num(p.hotHits)],["Warm hits",num(p.warmHits)],["Known misses",num(p.negativeHits)],["Cold index lookups",num(p.coldLookups)],["Cache hit rate",p.hitRate==null?"—":p.hitRate+"%"],["Failed cold lookups",num(p.failedColdLookups)],["Promotions",num(p.promotions),num(p.promotionsToHot)+" to Hot"],["Demotions",num(p.demotions)],["Evictions",num(p.evictions)],["Invalidations",num(p.invalidations)],["Shared identical searches",num(p.singleFlightShared)],["Streams counted",num(p.streams.successful),num(p.streams.failed)+" failed · "+num(p.streams.partial)+" partial"]]);
  var lb=$("#cmLat");lb.textContent="";[["Hot","hot"],["Warm","warm"],["Known miss","negative"],["Cold index","cold"]].forEach(function(r){var s=p.latencyMs[r[1]];lb.appendChild(row([r[0],num(s.count),ms(s.avgMs),ms(s.p50Ms),ms(s.p95Ms),ms(s.maxMs)]))});
  var ab=$("#cmArtists");ab.textContent="";if(!p.topArtists.length)empty(ab,3,"No artist searches yet.");p.topArtists.forEach(function(a){ab.appendChild(row([a.name,a.score,a.songs]))});
  var sb=$("#cmSongs");sb.textContent="";if(!p.topSongs.length)empty(sb,3,"No successful streams recorded yet.");p.topSongs.forEach(function(s){sb.appendChild(row([(s.title||("#"+s.id))+(s.artist?" — "+s.artist:""),s.streams,s.tier]))});
  var stt=$("#cmState");stt.textContent=m.state;stt.className="cm-badge cm-"+m.state;
  $("#cmStateNote").textContent=({normal:"Cache may grow within its budget.",elevated:"Cache growth is paused.",pressure:"Evicting low-value cache entries.",critical:"Cache is shrunk to the minimum; background indexing is slowed.",unmonitored:"Memory limit not detected; a conservative fixed budget is used."})[m.state]||"";
  var x=m.measured,e=m.estimated;
  fill("#cmMemM",[["Process RSS",fb(x.rssBytes)],["Heap used",fb(x.heapUsedBytes),"limit "+fb(x.heapLimitBytes)],["External",fb(x.externalBytes)],["ArrayBuffers",fb(x.arrayBuffersBytes)],["Container in use",fb(x.containerWorkingSetBytes)],["Container limit",fb(x.containerLimitBytes),x.limitSource||"not detected"],["Safe limit",fb(x.safeLimitBytes),(c.safetyPercent||"?")+"% free"],["Free before limit",fb(x.headroomBytes)]]);
  fill("#cmMemE",[["Hot tier",fb(e.hotBytes)],["Warm tier",fb(e.warmBytes)],["Remembered queries",fb(e.queryMemoBytes)],["Usage statistics",fb(e.usageStatsBytes)],["Cache total",fb(e.cacheTotalBytes)],["Stream buffers",fb(e.streamBuffersBytes),num(e.activeStreams)+" active, separate"],["Telegram client","in RSS"]]);
  var used=e.cacheTotalBytes,cap=m.budget.allowedBytes||1,bar=$("#cmBudget");bar.textContent="";bar.appendChild(el("i",{class:used/cap>0.85?"cm-warm":"cm-hot",style:"width:"+Math.min(100,used/cap*100)+"%;background:"+(used/cap>0.85?"#f5a524":"#34a853")}));
  $("#cmBudgetLabel").textContent="Cache uses "+fb(used)+" of its "+fb(cap)+" budget";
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
function syncToggle(c){var t=$("#cmToggle");if(!t)return;var locked=Boolean(c.settings&&c.settings.lockedByEnvironment);t.textContent="Cache manager: "+(c.enabled?"ON":"OFF");t.setAttribute("aria-pressed",c.enabled?"true":"false");t.disabled=locked;t.title=locked?"Turned off by the CACHE_MANAGER environment setting. Change it in Render to turn it on.":"";CM.enabled=Boolean(c.enabled)}
$("#cmToggle").onclick=async function(){
  var t=this,turnOn=!CM.enabled;
  if(!turnOn&&!window.confirm("Turn the cache manager off? Hot and Warm memory is cleared and every search reads the saved index directly. The song index, backups and snapshots are not affected."))return;
  t.disabled=true;say(turnOn?"Turning on…":"Turning off…");
  try{await jpost("cache/settings",{enabled:turnOn});CM.filled=false;say("Cache manager is now "+(turnOn?"on.":"off."));await loadCache()}
  catch(e){say(e.message);t.disabled=false}
};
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
setInterval(function(){if(document.hidden)return;var v=document.getElementById("cachemgr"),o=document.getElementById("overview");if((v&&v.classList.contains("active"))||(o&&o.classList.contains("active")))loadCache()},15000);
loadCache();
})();
`;

export const CACHE_UI = { css, sectionHtml, overviewHtml, js, tabButton: '<button class="tab" data-tab="cachemgr">Cache manager</button>' };
