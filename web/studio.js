let sceneTimer, sceneTimeout;
function hideScene(){
  clearInterval(sceneTimer); clearTimeout(sceneTimeout);
  $("launchScene").classList.add("hidden");
}
function startScene(id){
  hideScene();
  if((packById(id)?.launch_overrides?.launch_scene??state.config.launch_scene)===false)return;
  const v=state.versions.find(v=>v.id===id);
  $("launchName").textContent=v?.name||"Minecraft";
  $("launchMeta").textContent=[v?.loader,v?.mc_version].filter(Boolean).join("  /  ");
  $("launchScene").classList.remove("hidden");
  const start=Date.now();
  $("launchTime").textContent="00:00";
  sceneTimer=setInterval(()=>{$("launchTime").textContent=new Date(Date.now()-start).toISOString().slice(14,19)},1000);
  updateScene(0,"Проверяем файлы");
}
function updateScene(step,message){
  $("launchAction").textContent=message;
  [...$("launchSteps").children].forEach((el,i)=>el.className=i<step||step===5?"done":i===step?"current":"");
}
function finishScene(){updateScene(5,"Minecraft запущен");sceneTimeout=setTimeout(hideScene,1100)}
const recent=[];
function paintRecent(){
  $("recentBox").classList.toggle("hidden",!recent.length);
  const q=$("historyQuery").value.toLowerCase().trim();
  const matches=recent.filter(([name,status])=>(name+" "+status).toLowerCase().includes(q));
  $("recentList").replaceChildren(...matches.map(([name,status,time])=>{
    const row=document.createElement("div");
    const label=document.createElement("strong"), detail=document.createElement("span");
    label.textContent=name;detail.textContent=status+(time?" · "+new Date(time).toLocaleString("ru-RU",{day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"}):"");
    row.append(label,detail);return row;
  }));
  if(!matches.length)$("recentList").textContent="Нет совпадений";
}
function recordTransfer(name,p){
  const success=["done","ready"].includes(p.status);
  for(const file of p.installed?.length?p.installed:[p.filename||name]){
    recent.unshift([file,success?"Готово":p.status==="cancelled"?"Отменено":p.error||p.issues?.[0]||"Ошибка",Date.now()]);
  }
  syncHistory();
}
function modTransfer(p){
  if(["done","error","cancelled"].includes(p.status)){
    recordTransfer(installs.get(p.id)?.title||"Контент",p);
    installs.delete(p.id);pausedInstalls.delete(p.id);
  }else installs.set(p.id,{...p,version_id:p.id,isMod:true});
  paintInstallDock();
}
function setupStudio(){
  $("sceneHide").onclick=hideScene;
  $("sceneLogs").onclick=()=>{hideScene();switchView("logs")};
  $("clearRecent").onclick=()=>{recent.length=0;$("historyQuery").value="";syncHistory();paintQueue()};
  const save=async(key,value)=>{
    const r=await state.api.set_config({[key]:value});
    if(r?.ok)state.config[key]=value;
    else toast("Настройка не сохранена",r?.error||"","error");
  };
  for(const [id,key] of [["discordEnabled","discord_enabled"],["cinemaEnabled","launch_scene"]]){
    $(id).checked=state.config[key]!==false;
    $(id).onchange=()=>save(key,$(id).checked);
  }
  $("downloadThreads").value=state.config.download_threads||4;
  $("downloadThreads").onchange=()=>save("download_threads",Number($("downloadThreads").value));
  const search=$("settingsSearch");
  search.oninput=()=>{
    const q=search.value.trim().toLowerCase();
    const active=document.querySelector(".settings-tab.active");
    $("settingsHeading").textContent=q?"Результаты поиска":active.textContent.trim();
    const gameMatch=q&&["minecraft","майнкрафт","настройки игры","графика",...GO_SCHEMA.flatMap(g=>[g.group,...g.items.map(it=>it.label)])].find(s=>s.toLowerCase().includes(q));
    $("goSearchLink").classList.toggle("hidden",!gameMatch);
    $("goSearchLink").textContent="Minecraft · "+gameMatch+" →";
    $("goSearchLink").onclick=()=>document.querySelector('[data-tab="minecraft"]').click();
    let count=gameMatch?1:0;
    for(const page of document.querySelectorAll(".settings-tab-page")){
      if(page.hidden)continue;
      if(page.id==="settingsTab-minecraft"){page.classList.toggle("filtered",!!q);continue}
      let any=false;
      for(const block of page.children){
        const category=document.querySelector('[data-tab="'+page.id.slice(12)+'"]')?.textContent.trim()||"";
        const hit=(category+" "+block.textContent).toLowerCase().includes(q);
        block.classList.toggle("filtered",!hit);
        if(hit){count++;any=true}
      }
      page.classList.toggle("match",!!q&&any);
      page.classList.toggle("filtered",!!q&&!any);
    }
    $("settingsNothing").classList.toggle("hidden",!!count);
  };
  $("settingsTabs").addEventListener("click",e=>{if(e.target.closest(".settings-tab")){search.value="";search.oninput()}});
  for(const [color,name] of [["#7668e8","Ирис"],["#307ce8","Лазурь"],["#008a74","Хвоя"],["#de6a25","Янтарь"],["#ca437d","Пион"]]){
    const b=document.createElement("button");b.textContent=name;b.style.setProperty("--swatch",color);
    b.onclick=()=>{const c=$("accentColorInput");c.value=color;for(const e of ["input","change"])c.dispatchEvent(new Event(e))};
    $("palettes").append(b);
  }
  const bg=color=>{
    $("view-skins").dataset.bg=color;
    for(const b of $("skinColors").children)b.setAttribute("aria-pressed",b.dataset.color===color);
  };
  bg(state.config.skin_background||"violet");
  for(const b of $("skinColors").children)b.onclick=()=>{bg(b.dataset.color);save("skin_background",b.dataset.color)};
  $("centerSkin").onclick=()=>{
    if(_skinViewer){
      _skinViewer.camera.position.set(0,0,_skinViewer.camera.position.length());
      _skinViewer.controls.update();
    }
    _skinViewer?.playerObject?.rotation.set(0,0,0);
    $("skinZoom").value=100;$("skinZoom").dispatchEvent(new Event("input"));
  };
  $("skinExport").onclick=async()=>{
    const r=await state.api.export_skin(state.skinsAccountId);
    if(!r.cancelled)toast(r.ok?"Скин сохранён":"Ошибка",r.path||r.error,r.ok?"success":"error");
  };
}

let currentWallpaper, wallpaperRequest=0;
async function refreshWallpaper(force=false){
  const cfg=state.config, hour=new Date().getHours();
  let slot=cfg.wall_mode||"auto";
  if(slot==="theme")slot=document.documentElement.dataset.mode==="dark"?"night":"day";
  if(slot==="auto")slot=hour>=7&&hour<19?"day":"night";
  if(!cfg["wallpaper_"+slot])slot=cfg.wallpaper_day?"day":"night";
  if(!force&&currentWallpaper===slot)return;
  currentWallpaper=slot;
  const request=++wallpaperRequest;
  const image=cfg["wallpaper_"+slot]?await state.api.get_wallpaper_image(slot):null;
  if(request===wallpaperRequest)document.documentElement.style.setProperty("--launcher-wallpaper",image?.data_url?'url("'+image.data_url+'")':"none");
}
let preferencesQueue=Promise.resolve();
function persistPreferences(patch){
  Object.assign(state.config,patch);
  preferencesQueue=preferencesQueue.then(async()=>{
    const r=await state.api.set_config(patch);
    if(!r.ok)throw Error(r.error);
  }).catch(err=>toast("Не удалось сохранить",String(err),"error"));
}
function rememberView(view){
  if($("tourDialog").open)return;
  if(state.config.start_page==="last"&&view!==state.config.last_page)persistPreferences({last_page:view});
}
function syncHistory(){
  recent.splice(state.config.history_limit||20);
  if(state.config.keep_history)persistPreferences({history_entries:recent.slice()});
  paintRecent();
}
function setupConvenience(){
  const cfg=state.config;
  const pages=Array.from(document.querySelectorAll(".appbar [data-view],#contentSubnav [data-view]"));
  for(const page of pages){
    if(page.dataset.view!=="home")$("startPage").add(new Option(page.textContent.trim(),page.dataset.view));
  }
  function bind(id,key,fallback,after){
    const el=$(id), toggle=el.type==="checkbox";
    if(toggle)el.checked=cfg[key]??fallback;
    else el.value=cfg[key]??fallback;
    el.onchange=()=>{
      const v=toggle?el.checked:typeof fallback==="number"?Number(el.value):el.value;
      persistPreferences({[key]:v});after?.(v);
    };
  }
  bind("startPage","start_page","home",()=>rememberView(state.currentView));
  bind("notifyVersions","notify_versions",true);
  bind("notifyContent","notify_content",true);
  bind("notifyErrors","notify_errors",true);
  $("testNotification").onclick=async e=>{
    const button=e.currentTarget;
    button.disabled=true;
    try{
      const r=await state.api.test_notification();
      if(!r.ok) throw Error(r.error);
      toast("Проверка","Уведомление передано Windows","success");
    }catch(error){toast("Уведомления Windows",error.message,"error")}
    finally{button.disabled=false}
  };
  bind("newAlerts","new_alerts",true);
  bind("wallMode","wall_mode","auto",()=>refreshWallpaper());
  setInterval(()=>refreshWallpaper(),60000);
  const order=$("libraryOrder");
  const saveSort=()=>persistPreferences({version_sort:cfg.remember_sort?order.value:null});
  bind("rememberSort","remember_sort",false,saveSort);
  order.addEventListener("change",()=>{if(cfg.remember_sort)saveSort()});
  if(cfg.remember_sort&&Array.from(order.options).some(o=>o.value===cfg.version_sort)){
    order.value=cfg.version_sort;renderVersionsList();
  }
  bind("keepHistory","keep_history",false,on=>{
    if(on)syncHistory();else persistPreferences({history_entries:[]});
  });
  bind("historyLimit","history_limit",20,syncHistory);
  if(cfg.keep_history&&Array.isArray(cfg.history_entries)){
    recent.push(...cfg.history_entries.filter(row=>Array.isArray(row)&&typeof row[0]==="string").slice(0,100));
  }
  $("historyQuery").oninput=paintRecent;
  paintRecent();paintQueue();
  setupFinder(pages);
  const view=cfg.start_page==="last"?cfg.last_page:cfg.start_page;
  if(view&&view!=="home"&&pages.some(p=>p.dataset.view===view))switchView(view);
}
function setupFinder(pages){
  const dialog=$("finder"),input=$("finderQuery"),list=$("finderList");
  let selected=0;
  function highlight(index){
    const rows=list.querySelectorAll("button");
    if(!rows.length)return;
    selected=(index+rows.length)%rows.length;
    rows.forEach((b,i)=>b.classList.toggle("chosen",i===selected));
    rows[selected].scrollIntoView({block:"nearest"});
  }
  function refresh(){
    list.replaceChildren();
    const words=input.value.toLowerCase().trim().split(/\s+/);
    function add(label,group,action){
      const text=(label+" "+group).toLowerCase();
      if(!words.every(w=>text.includes(w)))return;
      const button=document.createElement("button"),tag=document.createElement("small");
      tag.textContent=group;button.append(label,tag);
      button.onclick=()=>{dialog.close();action()};
      list.append(button);
    }
    for(const p of pages)add(p.textContent.trim(),"Раздел",()=>switchView(p.dataset.view));
    for(const v of state.versions)add(v.name,"Версия · "+v.mc_version,()=>openVersionDetails(v.id));
    for(const label of document.querySelectorAll(".settings-block :is(.settings-label,.toggle-row)")){
      if(label.closest(".settings-tab-page[hidden]"))continue;
      const name=label.textContent.trim().replace(/\s+/g," ");
      add(name,"Настройка",()=>{
        switchView("settings");
        const tab=label.closest(".settings-tab-page").id.slice("settingsTab-".length);
        document.querySelector('.settings-tab[data-tab="'+tab+'"]').click();
        const block=label.closest(".settings-block");
        block.scrollIntoView({block:"center"});
        block.classList.add("found-setting");setTimeout(()=>block.classList.remove("found-setting"),1800);
      });
    }
    if(!list.children.length)list.textContent="Ничего не найдено";
    highlight(0);
  }
  $("findAnything").onclick=()=>{input.value="";dialog.showModal();refresh();input.focus()};
  $("closeFinder").onclick=()=>dialog.close();
  input.oninput=refresh;
  input.onkeydown=e=>{
    if(["ArrowDown","ArrowUp","Enter"].includes(e.key)){
      e.preventDefault();
      if(e.key==="Enter")list.children[selected]?.click();
      else highlight(selected+(e.key==="ArrowDown"?1:-1));
    }
  };
  document.addEventListener("keydown",e=>{
    if(!e.ctrlKey||e.code!=="KeyP")return;
    e.preventDefault();
    if(dialog.open)dialog.close();
    else if(!document.querySelector(".modal-backdrop:not(.hidden),#launchScene:not(.hidden)"))$("findAnything").click();
  });
}

async function checkLauncher(manual=false){
  const screen=$("bootScreen"), rows=$("bootChecks").children;
  const reports=[];
  screen.classList.remove("hidden");
  $("app").inert=true;
  $("bootClose").classList.add("hidden");
  $("bootWarnings").replaceChildren();
  $("bootHeading").textContent="Подготовка лаунчера";
  $("bootBar").value=0;
  for(const row of rows)row.className="";
  function advance(i,label,warn=false){
    rows[i].className=warn?"warning":"complete";
    rows[i].textContent=label;
    $("bootBar").value=i+1;
    if(rows[i+1])rows[i+1].className="checking";
  }
  advance(0,"Настройки загружены");
  const stages=["storage","profiles","java"];
  for(const [i,key] of stages.entries()){
    const r=await state.api.startup_check(key).catch(err=>({error:String(err)}));
    const issues=r.ok?r.warnings||[]:[r.error||"Проверка не выполнена"];
    reports.push(...issues);
    advance(i+1,r.summary||["Папки","Сборки и аккаунты","Java"][i],issues.length>0);
  }
  if(manual)finish();else return finish;
  function finish(){
    advance(4,"Интерфейс готов");
    $("bootHeading").textContent=reports.length?"Есть замечания":"Всё готово";
    const close=()=>{screen.classList.add("hidden");$("app").inert=false};
    if(manual){
      $("bootWarnings").textContent=reports.join("\n");
      $("bootClose").classList.remove("hidden");$("bootClose").onclick=close;
    }else{
      if(state.config.animations!==false&&!matchMedia("(prefers-reduced-motion: reduce)").matches&&!document.hidden){
        screen.style.pointerEvents="none";
        $("app").inert=false;
        const fade=screen.animate([{opacity:1},{opacity:1,offset:.35},{opacity:0}],{duration:650});
        fade.onfinish=()=>{screen.style.pointerEvents="";close()};
      }else close();
      if(reports.length)toast("Проверка запуска · "+reports.length,reports[0]+" Подробнее в настройках → Диагностика запуска.","info",7500);
    }
  }
}
