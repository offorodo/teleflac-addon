import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createApp } from "../src/app.js";

const SECRET = "dashboard-test-secret-123";
const makeRecord = (id, peerId, msgId, title, fileName, size, duration, date, artist = "Test Artist") => ({
  id, peerId, msgId, title, artist, album: "Test Album", fileName,
  mime: fileName.endsWith(".flac") ? "audio/flac" : "application/octet-stream",
  size, duration, date, hay: title.toLowerCase()
});

function fixture() {
  const records = new Map([
    ["1_1", makeRecord("1_1","1",1,"Alpha","01-alpha.flac",100,10,1000)],
    ["1_2", makeRecord("1_2","1",2,"Beta","02-beta.xyz",200,20,2000)],
    ["1_3", makeRecord("1_3","1",3,"Gamma","03-gamma.wav",300,30,3000)],
    ["2_1", makeRecord("2_1","2",1,"Alpha","alpha-copy.flac",100,10,1100)],
    ["2_2", makeRecord("2_2","2",2,"Delta","delta.mp3",400,40,4000)],
    ["2_3", makeRecord("2_3","2",3,"Epsilon","epsilon.unknown",500,50,5000)]
  ]);
  let scanCalls = 0;
  const channels = [
    {ref:"@demoone",peerId:"1",telegramId:"-1001",title:"Demo One",username:"demoone"},
    {ref:"@demotwo",peerId:"2",telegramId:"-1002",title:"Demo Two",username:"demotwo"}
  ];
  const source = {
    ready:true, records, channels, client:{connected:true}, scanProgress:{active:false,percent:100,message:"Complete"},
    snapshotSaved:true, snapshotRestored:true, snapshotImportBytes:1234,
    get size(){return records.size;},
    get totalBytes(){return [...records.values()].reduce((n,r)=>n+r.size,0);},
    listChannels(){return channels;},
    async search(q){return [...records.values()].filter(r=>r.title.toLowerCase().includes(q.toLowerCase()));},
    async get(id){return records.get(id)||null;},
    async *stream(id,start,end){const rec=records.get(id);if(!rec)return;yield Buffer.alloc(Math.max(0,Math.min(end-start+1,rec.size)),7);},
    async deleteIndexed(ids){let removed=0;for(const id of ids){if(records.delete(id))removed++;}return {removed,indexedSongsRemaining:records.size};},
    async reindexRecords(ids){return {indexed:ids.length,missing:0,indexedSongs:records.size};},
    async addChannel(ref,initialMode){return {added:true,ref,peerId:"3",title:"Added Channel",initialMode};},
    async removeChannel(ref){return {removed:true,ref,removedSongs:0,indexedSongsRemaining:records.size};},
    indexAll(){scanCalls++;return Promise.resolve();},
    get scanCalls(){return scanCalls;}
  };
  return source;
}

const source = fixture();
const app = createApp(source,{secret:SECRET,mediaSecret:"m".repeat(32),publicUrl:""});
let server,base;
test.before(async()=>{await new Promise(resolve=>(server=app.listen(0,resolve)));base="http://127.0.0.1:"+server.address().port;});
test.after(()=>server.close());
const url=(path)=>base+"/"+SECRET+"/admin/"+path;

test("dashboard page and stats endpoint load",async()=>{
  const page=await fetch(base+"/"+SECRET+"/manage");
  assert.equal(page.status,200);
  const html=await page.text();
  for(const id of ["songSearch","songFormat","songSource","songSort","clearSongFilters","selectPage","reindexSelected","deleteSelected","findDuplicates","exportSongs","exportSongsJson","deleteFormat"]) assert.ok(html.includes('id="'+id+'"'),"missing UI control "+id);
  const stats=await fetch(url("stats")).then(r=>r.json());
  assert.equal(stats.indexedSongs,6);
  assert.equal(stats.indexedBytes,1600);
  assert.equal(stats.telegramConnected,true);
  assert.equal(stats.snapshotSaved,true);
  assert.equal(stats.snapshotRestored,true);
  assert.equal(stats.snapshotImportBytes,1234);
  assert.equal(stats.indexSource,"Saved Messages export");
  assert.equal(typeof stats.renderResources.cpuPercent,"number");
  assert.ok(stats.renderResources.memoryUsedBytes>0);
});

test("dashboard favicon and deployment monitor endpoints are present",async()=>{
  const favicon=await fetch(base+"/favicon.svg");
  assert.equal(favicon.status,200);
  assert.match(favicon.headers.get("content-type")||"",/image\/svg\+xml/);
  assert.match(await favicon.text(),/<svg/);
  const page=await fetch(base+"/"+SECRET+"/manage").then(r=>r.text());
  assert.ok(page.includes('rel="icon"'));
  assert.ok(page.includes('data-tab="deployments"'));
  assert.ok(page.includes('data-tab="activity"'),"Activity & logs has its own dashboard navigation tab");
  assert.ok(!page.includes('data-tab="settings"'),"Usage settings is removed from dashboard navigation");
  assert.ok(page.includes('id="renderDeployLogs"'));
  assert.ok(page.includes('id="deplexoDeployLogs"'));
  assert.ok(page.includes("function readableDeplexoLine(raw)"),"Deplexo logs have a readable formatter");
  assert.ok(page.includes('logsId==="#deplexoDeployLogs"'),"readable formatting is applied only to Deplexo logs");
  assert.ok(page.includes('parsed.message||parsed.msg||parsed.event'),"JSON log messages are extracted for readability");
  assert.ok(page.includes('STREAM STARTED · '),"Deplexo stream-start lines are translated into readable events");
  assert.ok(page.includes('TRANSFER COMPLETE · '),"Deplexo completion lines are translated into readable events");
  assert.ok(page.includes('PLAYER STOPPED REQUEST · '),"player-cancelled transfers are explained");
  assert.ok(page.includes('TELEGRAM CONNECTION · Sender stalled; reconnecting to Telegram'),"Telegram reconnect messages are explained");
  assert.ok(page.includes('TELEGRAM CONNECTION WARNING · Telegram update loop timed out'),"Telegram timeout messages are explained");
  assert.ok(page.includes('Bandwidth used this month'),"provider usage has its own section");
  assert.ok(page.includes('Audio delivery · local counters'),"local counters are labelled as local");
  assert.ok(page.includes('id="deplexoBandwidthUsed"'));
  assert.ok(page.includes('id="renderBandwidthUsed"'));
  assert.ok(page.includes('function renderTelemetry(j)'));
  assert.ok(!page.includes('const roots=[A.usage,A.liveStats]'),"live RAM stats must not be mistaken for account bandwidth");
  const deployments=await fetch(url("deployments")).then(r=>r.json());
  assert.equal(deployments.render.configured,false);
  assert.equal(deployments.deplexo.configured,false);
  assert.ok(deployments.checkedAt);
});

test("deployment monitor merges Render and Deplexo build/runtime logs",async()=>{
  const previous={key:process.env.RENDER_API_KEY,service:process.env.RENDER_SERVICE_ID,owner:process.env.RENDER_OWNER_ID,fetch:globalThis.fetch};
  process.env.RENDER_API_KEY="render-test-key";
  process.env.RENDER_SERVICE_ID="render-service-test";
  process.env.RENDER_OWNER_ID="render-owner-test";
  globalThis.fetch=async(input)=>{
    const target=String(input);
    if(target.includes("/v1/services/render-service-test/deploys"))return new Response(JSON.stringify([{deploy:{id:"render-deploy-1",status:"live",commit:{id:"abc123",message:"Render test"}}}]),{status:200,headers:{"content-type":"application/json"}});
    if(target.includes("api.render.com/v1/logs"))return new Response(JSON.stringify({logs:[{message:"Render build completed"},{message:"Render app ready"}]}),{status:200,headers:{"content-type":"application/json"}});
    if(target.includes("/apps/deplexo-app-test/deployments"))return new Response(JSON.stringify({data:[{id:"deplexo-deploy-1",status:"success",commitSha:"def456"}]}),{status:200,headers:{"content-type":"application/json"}});
    if(target.includes("/deployments/deplexo-deploy-1/logs"))return new Response(JSON.stringify({status:"success",buildLogs:["Deplexo build completed"]}),{status:200,headers:{"content-type":"application/json"}});
    if(target.includes("/apps/deplexo-app-test/logs/runtime"))return new Response(JSON.stringify({lines:[{message:"Deplexo runtime ready"}]}),{status:200,headers:{"content-type":"application/json"}});
    throw new Error("Unexpected mocked URL: "+target);
  };
  const local=createApp(fixture(),{secret:SECRET,mediaSecret:"m".repeat(32),deplexoApi:{token:"deplexo-test-token",appId:"deplexo-app-test"}});
  const srv=await new Promise(resolve=>{const x=local.listen(0,()=>resolve(x));});
  try{
    const root="http://127.0.0.1:"+srv.address().port+"/"+SECRET+"/admin/deployments";
    const out=await previous.fetch(root).then(r=>r.json());
    assert.equal(out.render.status,"live");
    assert.equal(out.render.latest.commit,"abc123");
    assert.ok(out.render.logs.includes("Render build completed"));
    assert.equal(out.deplexo.status,"success");
    assert.equal(out.deplexo.latest.commit,"def456");
    assert.ok(out.deplexo.logs.includes("Deplexo build completed"));
    assert.ok(out.deplexo.logs.includes("Deplexo runtime ready"));
  }finally{
    await new Promise(resolve=>srv.close(resolve));
    globalThis.fetch=previous.fetch;
    for(const [key,value] of [["RENDER_API_KEY",previous.key],["RENDER_SERVICE_ID",previous.service],["RENDER_OWNER_ID",previous.owner]]){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  }
});

test("Render redeploy button is wired and queues the latest connected-branch commit",async()=>{
  const previous={key:process.env.RENDER_API_KEY,service:process.env.RENDER_SERVICE_ID,fetch:globalThis.fetch};
  process.env.RENDER_API_KEY="render-deploy-test-key";
  process.env.RENDER_SERVICE_ID="render-deploy-service";
  let request=null;
  globalThis.fetch=async(input,options={})=>{
    request={url:String(input),options};
    return new Response(JSON.stringify({id:"deploy-queued-123",status:"created"}),{status:201,headers:{"content-type":"application/json"}});
  };
  const local=createApp(fixture(),{secret:SECRET,mediaSecret:"m".repeat(32)});
  const srv=await new Promise(resolve=>{const x=local.listen(0,()=>resolve(x));});
  try{
    const page=await previous.fetch("http://127.0.0.1:"+srv.address().port+"/"+SECRET+"/manage").then(r=>r.text());
    assert.ok(page.includes('id="deployRender"'));
    assert.match(page,/Deploy latest Render commit/);
    const response=await previous.fetch("http://127.0.0.1:"+srv.address().port+"/"+SECRET+"/admin/deploy-render",{method:"POST"});
    const out=await response.json();
    assert.equal(response.status,202);
    assert.equal(out.accepted,true);
    assert.equal(out.id,"deploy-queued-123");
    assert.match(request.url,/services\/render-deploy-service\/deploys$/);
    assert.equal(request.options.method,"POST");
    assert.equal(request.options.headers.Authorization,"Bearer render-deploy-test-key");
    assert.deepEqual(JSON.parse(request.options.body),{clearCache:"do_not_clear"});
  }finally{
    await new Promise(resolve=>srv.close(resolve));
    globalThis.fetch=previous.fetch;
    for(const [key,value] of [["RENDER_API_KEY",previous.key],["RENDER_SERVICE_ID",previous.service]]){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  }
});

test("source list shows resolved names and per-source counts",async()=>{
  const out=await fetch(url("channels")).then(r=>r.json());
  assert.equal(out.channels.length,2);
  assert.equal(out.channels[0].title,"Demo One");
  assert.equal(out.channels[0].songs,3);
  assert.equal(out.channels[1].bytes,1000);
});

test("library supports search, source, size, duration, and format filters",async()=>{
  const search=await fetch(url("songs?q=alpha")).then(r=>r.json());
  assert.equal(search.total,2);
  assert.equal(search.indexSource,"Saved Messages export");
  assert.equal(search.snapshotRestored,true);
  assert.equal(search.songs.some(row=>Object.hasOwn(row,"rec")),false);
  const sourceFilter=await fetch(url("songs?source=1")).then(r=>r.json());
  assert.equal(sourceFilter.total,3);
  const sizeFilter=await fetch(url("songs?minSize=250&maxSize=450")).then(r=>r.json());
  assert.deepEqual(sizeFilter.songs.map(r=>r.id),["2_2","1_3"]);
  const durationFilter=await fetch(url("songs?minDuration=30")).then(r=>r.json());
  assert.equal(durationFilter.total,3);
  const flac=await fetch(url("songs?format=flac")).then(r=>r.json());
  assert.equal(flac.total,2);
  const other=await fetch(url("songs?format=other")).then(r=>r.json());
  assert.deepEqual(other.songs.map(r=>r.id),["1_2","2_3"]);
});

test("library sorting and pagination work, including filename sort",async()=>{
  const newest=await fetch(url("songs?sort=newest&page=1&limit=2")).then(r=>r.json());
  assert.equal(newest.total,6);
  assert.equal(newest.pages,3);
  assert.deepEqual(newest.songs.map(r=>r.id),["2_3","2_2"]);
  const oldest=await fetch(url("songs?sort=oldest&page=1&limit=2")).then(r=>r.json());
  assert.deepEqual(oldest.songs.map(r=>r.id),["1_1","2_1"]);
  const filename=await fetch(url("songs?sort=filename")).then(r=>r.json());
  assert.equal(filename.songs[0].fileName,"01-alpha.flac");
});

test("song details and Telegram message link resolve",async()=>{
  const details=await fetch(url("songs/1_1")).then(r=>r.json());
  assert.equal(details.source,"Demo One");
  assert.equal(details.format,"flac");
  assert.equal(details.telegramMessageUrl,"https://t.me/demoone/1");
});

test("stream test checks Telegram bytes and reports missing songs",async()=>{
  const ok=await fetch(url("songs/1_1/test"),{method:"POST"}).then(r=>r.json());
  assert.equal(ok.ok,true);
  assert.equal(ok.bytesTested,100);
  assert.equal((await fetch(url("songs/missing/test"),{method:"POST"})).status,404);
});

test("duplicate finder returns candidates without deleting entries",async()=>{
  const out=await fetch(url("duplicates")).then(r=>r.json());
  assert.equal(out.totalGroups,1);
  assert.equal(out.totalEntries,2);
  assert.equal(source.size,6);
});

test("selected and format deletion remove only requested index entries",async()=>{
  const one=await fetch(url("songs"),{method:"DELETE",headers:{"content-type":"application/json"},body:JSON.stringify({ids:["1_2"]})}).then(r=>r.json());
  assert.equal(one.removed,1);
  assert.equal(source.records.has("1_2"),false);
  const byFormat=await fetch(url("songs"),{method:"DELETE",headers:{"content-type":"application/json"},body:JSON.stringify({format:"other"})}).then(r=>r.json());
  assert.equal(byFormat.removed,1);
  assert.equal(source.records.has("2_3"),false);
  assert.equal(source.records.has("1_1"),true);
});

test("re-index, scan, add source and remove source actions are wired",async()=>{
  const reindex=await fetch(url("songs/reindex"),{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({ids:["1_1","2_1"]})}).then(r=>r.json());
  assert.equal(reindex.indexed,2);
  const scan=await fetch(url("scan"),{method:"POST"}).then(r=>r.json());
  assert.equal(scan.started,true);
  assert.equal(source.scanCalls,1);
  const add=await fetch(url("channels"),{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({channel:"@added",initialMode:"all"})});
  assert.equal(add.status,201);
  assert.equal((await add.json()).added,true);
  const remove=await fetch(url("channels/3"),{method:"DELETE"}).then(r=>r.json());
  assert.equal(remove.removed,true);
});

test("invalid credentials are rejected and oversized re-index requests are bounded",async()=>{
  assert.equal((await fetch(base+"/wrong/admin/songs")).status,404);
  const tooMany=await fetch(url("songs/reindex"),{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({ids:Array.from({length:501},(_,i)=>String(i))})});
  assert.equal(tooMany.status,400);
});

test("library advertises every supported audio format",async()=>{
  const out=await fetch(url("songs")).then(r=>r.json());
  assert.deepEqual(out.formats,["all","flac","aac","wav","mp3","opus","m4a","ogg","wma","aif","aiff","other"]);
});

test("manager browser script parses and CSV uses real row separators",async()=>{
  const html=await fetch(base+"/"+SECRET+"/manage").then(r=>r.text());
  const start=html.indexOf("<script>")+8;
  const end=html.indexOf("</script>",start);
  const script=html.slice(start,end);
  assert.ok(start>=8 && end>start,"manager script exists");
  assert.doesNotThrow(()=>new Function(script));
  assert.ok(script.includes('.join("\\n")'),"CSV rows are separated by newline characters");
  assert.ok(script.includes('function schedulePoll()')&&script.includes('if(!document.hidden)await refresh()'),"manager data polls on a self-scheduling timer that pauses while the tab is hidden");
  assert.ok(script.includes('const apiInflight=new Map()'),"identical dashboard GET requests are de-duplicated");
  assert.ok(script.includes('Dashboard render error'),"dashboard render failures are distinguished from API failures");
});

test("each supported audio format filter returns only its own format",async()=>{
  const src=fixture();
  for(const [i,ext] of ["aac","opus","m4a","ogg","wma","aif","aiff"].entries()){
    const id="1_"+(100+i);
    src.records.set(id,makeRecord(id,"1",100+i,"Format "+ext,"track."+ext,600+i,60+i,6000+i));
  }
  const local=createApp(src,{secret:SECRET,mediaSecret:"m".repeat(32),publicUrl:""});
  const srv=await new Promise(resolve=>{const x=local.listen(0,()=>resolve(x));});
  try{
    const root="http://127.0.0.1:"+srv.address().port+"/"+SECRET+"/admin/songs?format=";
    for(const ext of ["flac","aac","wav","mp3","opus","m4a","ogg","wma","aif","aiff"]){
      const out=await fetch(root+ext).then(r=>r.json());
      assert.ok(out.total>0,ext+" should return records");
      assert.ok(out.songs.every(song=>song.format===ext),ext+" filter must not leak other formats");
    }
  }finally{await new Promise(resolve=>srv.close(resolve));}
});

test("home banner holds the live streaming panel and the activity tab shows Deplexo events",async()=>{
  const html=await fetch(base+"/"+SECRET+"/manage").then(r=>r.text());
  const serverSource=await readFile(new URL("../src/app.js",import.meta.url),"utf8");
  assert.ok(serverSource.includes('const storageRecords=$("#storageRecords");if(storageRecords)storageRecords.textContent=num(j.indexedSongs);'),"Overview tolerates the removed storage-records card");
  const hero=html.slice(html.indexOf('<section class="hero'),html.indexOf("</section>",html.indexOf('<section class="hero')));
  assert.match(hero,/id="currentTracks"/);
  assert.match(hero,/Scan for new songs/);
  assert.match(hero,/Export report/);
  const overview=html.slice(html.indexOf('<section id="overview"'),html.indexOf('<section id="library"'));
  assert.doesNotMatch(overview,/id="currentTracks"/);
  assert.doesNotMatch(overview,/Service &amp; storage|id="telegram"|id="snapshot"|id="searches"|id="uptime"/,"service diagnostics and counters must not clutter Overview");
  const library=html.slice(html.indexOf('<section id="library"'),html.indexOf('<section id="deployments"'));
  for(const id of ["storageAudio"])assert.ok(library.includes('id="'+id+'"'),"library must show "+id);
  const deployments=html.slice(html.indexOf('<section id="deployments"'),html.indexOf('<section id="activity"'));
  assert.ok(!deployments.includes('id="uptime"'),"the Render uptime counter was removed from Deployments & logs");
  assert.ok(overview.includes('id="backupOverview"'),"Overview includes the compact backup summary beside audio delivery");
  for(const id of ["bkOverviewStatus","bkOverviewCount","bkOverviewVerified","bkOverviewMissing","bkOverviewSnapshot","bkOverviewRecovery"])assert.ok(overview.includes('id="'+id+'"'),"backup overview exposes "+id);
  const activity=html.slice(html.indexOf('<section id="activity"'),html.indexOf('<section id="settings"'));
  for(const id of ["diagTelegram","diagSnapshot"])assert.ok(activity.includes('id="'+id+'"'),"diagnostics must show "+id);
  assert.ok(activity.includes("Saved Messages snapshot"),"recovery status must be labelled clearly");
  assert.match(activity,/<strong>System activity <button type="button" class="info"[^>]*data-info="Shows recent activity/,"System activity must explain event sources, severity and recovery labels");

  for(const id of ["totalAudioBytes","deliveryBytes","deliveryStreams","sent","streams"])assert.ok(deployments.includes('id="'+id+'"'),"advanced delivery counters live in the reachable Deployments & logs tab: "+id);
  assert.doesNotMatch(overview,/id="totalAudioBytes"/,"raw delivery counters are not on Overview");
  assert.doesNotMatch(overview,/id="renderCpu"|id="deplexoCpu"|CPU &amp; RAM usage/);
  for(const id of ["songs","librarySize","sourceCount","played","scanBar","recent"])assert.match(overview,new RegExp('id="'+id+'"'),id);
  for(const id of ["renderCpu","renderRam","deplexoCpu","deplexoRam","renderDeployLogs","deplexoDeployLogs"])assert.ok(deployments.includes('id="'+id+'"'),"missing deployments control "+id);
  assert.ok(html.includes('function renderTelemetry(j)'));
  assert.ok(serverSource.includes('createRenderFetchers('),"Render usage is read through the provider telemetry module");
  assert.ok(html.includes('n.toFixed(2)+"%"'),"resource percentages use two decimal places");

  for(const id of ["renderCpuDetail","renderRamDetail","deplexoCpuDetail","deplexoRamDetail","renderBandwidthUsed","deplexoBandwidthUsed"])assert.ok(html.includes('id="'+id+'"'),"missing compact metric detail "+id);
  const telemetryFn=html.slice(html.indexOf("function renderTelemetry(j)"),html.indexOf("function renderStats(j)"));
  assert.equal((html.match(/function renderTelemetry\(j\)/g)||[]).length,1,"telemetry renderer must have a single definition");
  assert.ok(telemetryFn.includes('const el=$("#"+id)'),"telemetry renderer must resolve bare element IDs");
  assert.ok(telemetryFn.includes('set("renderBandwidthUsed"')&&telemetryFn.includes('set("deplexoBandwidthUsed"'),"telemetry renderer must update both providers");
  assert.ok(!/bytesServed|bytesOut/.test(telemetryFn),"telemetry renderer must not read local audio counters");
  assert.ok(html.includes('s%=3600;let m=Math.floor(s/60);s%=60;return'),"uptime formatter must normalize seconds");
  assert.ok(!html.includes('id="completed"')&&!html.includes('id="interrupted"')&&!html.includes('id="indexState"')&&!html.includes('id="searches"'),"Activity & logs must not show stream/index/search counter cards");
  assert.ok(!html.includes('id="allActivity"'),"duplicate Recent events panel must be removed");
  assert.ok(html.includes('new URLSearchParams({limit:"400"})'),"System activity must request the full retained activity window");
  assert.ok(html.includes('j.events.slice().reverse()'),"System activity must render every returned event");
  assert.ok(html.includes(".activity{max-height:none;overflow:visible}"),"all activity events must use normal page scrolling, not an inner scroll box");
  assert.ok(html.includes("ON: checks Hot RAM, then Warm RAM."),"Cache help must explain the Hot/Warm lookup order in plain language");
  assert.ok(html.includes("For a Cold song, both modes do essentially the same index lookup"),"Cache help must explain Cold fallback versus Cache OFF");
  assert.ok(html.includes("17.4% ON vs 24.8% OFF"),"Cache help must include the reported idle RAM comparison");
  assert.ok(html.includes("0.02 ms vs 2.25 ms OFF"),"Cache help must include the reported search comparison");
  assert.ok(html.includes("0.14% vs 26%"),"Cache help must include the reported CPU comparison");
  assert.ok(html.includes('id="cmHelp"')&&html.includes("cm-help-table"),"Cache help must show a comparison table");
  assert.ok(html.includes("cm-help-chart")&&html.includes("cm-help-track"),"Cache help must show a visual RAM comparison");
  assert.ok(html.includes("pop.innerHTML=b.dataset.infoHtml"),"the authored cache help layout must render in the info popover");
});
