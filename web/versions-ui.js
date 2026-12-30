let inspectedVersionId=null,unfinishedKey="";
const versionStatus=v=>pausedInstalls.has(v.id)?"На паузе":v.status==="error"&&(v.interrupted||/прервана|остановлена|паузе/i.test(v.issues?.[0]||""))?"Приостановлена":
  ({ready:"Готова к игре",installing:"Установка",error:"Ошибка",paused:"На паузе",incomplete:"Не завершена"})[v.status]||"Не завершена";
function versionImage(v){
  const art=["image1.webp","image2.jpg","image3.jfif","image4.jfif","image5.jpg","image6.jfif"];
  const hash=[...v.id].reduce((n,c)=>n+c.charCodeAt(0),0);
  return "art/"+art[hash%art.length];
}
function versionAction(parent,label,action,type="ghost"){
  const b=document.createElement("button");b.className="btn btn-sm btn-"+type;b.textContent=label;
  b.onclick=async()=>{b.disabled=true;try{await action()}catch(e){toast("Ошибка",String(e),"error")}finally{b.disabled=false}};
  parent.append(b);return b;
}
function renderVersionsList(){
  const list=$("versionsList"),fav=favorites(),scroll=list.scrollTop;
  const fragment=document.createDocumentFragment();
  list.replaceChildren();
  if(!state.versions.length)list.innerHTML='<p class="muted">Нажмите «Новая версия», чтобы создать сборку.</p>';
  for(const v of orderedVersions($("libraryOrder").value)){
    const row=document.createElement("button");row.className="version-row-card";row.dataset.id=v.id;
    row.innerHTML='<span class="library-art"></span><span class="library-name"><strong></strong><small></small></span><i></i>';
    const art=row.firstElementChild;
    art.style.backgroundImage='url("'+versionImage(v)+'")';
    const src=LOADER_ICON_FILES[v.loader];
    if(src){const img=document.createElement("img");img.src=src;img.alt="";art.append(img)}
    row.querySelector("strong").textContent=(fav.has(v.id)?"★ ":"")+v.name;
    row.querySelector("small").textContent=versionShortLabel(v);
    row.title=v.name+" · "+versionStatus(v);
    row.dataset.status=v.status;
    row.onclick=()=>{inspectedVersionId=v.id;inspectVisibleVersion();$("versionInspector").scrollTop=0};
    fragment.append(row);
  }
  list.append(fragment);
  filterVersions();list.scrollTop=scroll;paintInstallDock();
}
function versionMenu(bar,cover,label,symbol){
  const menu=document.createElement("div"),toggle=document.createElement("button");
  menu.className="version-menu";menu.setAttribute("popover","auto");
  menu.setAttribute("role","group");menu.setAttribute("aria-label",label);
  toggle.className="btn btn-ghost btn-sm";
  toggle.type="button";toggle.innerHTML=icon(symbol)+label;
  toggle.popoverTargetElement=menu;toggle.setAttribute("aria-expanded","false");
  bar.append(toggle);cover.append(menu);
  function position(){
    const r=toggle.getBoundingClientRect();
    const below=innerHeight-r.bottom-14,above=r.top-14;
    const up=below<menu.scrollHeight+2&&above>below;
    menu.style.maxHeight=Math.max(80,up?above:below)+"px";
    menu.style.left=Math.max(8,Math.min(innerWidth-menu.offsetWidth-8,r.left))+"px";
    menu.style.top=(up?r.top-menu.offsetHeight-6:r.bottom+6)+"px";
  }
  const resize=()=>menu.hidePopover();
  menu.ontoggle=()=>{
    const open=menu.matches(":popover-open");
    toggle.setAttribute("aria-expanded",String(open));
    if(open){
      position();window.addEventListener("resize",resize);
      $("versionInspector").addEventListener("scroll",resize);
    }else{
      window.removeEventListener("resize",resize);
      $("versionInspector").removeEventListener("scroll",resize);
    }
  };
  menu.onkeydown=e=>{
    if(!["ArrowUp","ArrowDown","Home","End"].includes(e.key))return;
    e.preventDefault();
    const items=[...menu.querySelectorAll("button:enabled")],i=items.indexOf(document.activeElement);
    const next=e.key==="Home"?0:e.key==="End"?items.length-1:(i+(e.key==="ArrowUp"?-1:1)+items.length)%items.length;
    items[next]?.focus();
  };
  toggle.onkeydown=e=>{
    if(e.key!=="ArrowDown")return;
    e.preventDefault();if(!menu.matches(":popover-open"))menu.showPopover();
    position();menu.querySelector("button:enabled")?.focus();
  };
  return (name,ic,fn)=>{
    const b=versionAction(menu,name,()=>{menu.hidePopover();return fn()});
    b.insertAdjacentHTML("afterbegin",icon(ic));return b;
  };
}
function inspectVisibleVersion(){
  const visible=[...$("versionsList").querySelectorAll(".version-row-card:not(.hidden)")];
  const selected=visible.find(b=>b.dataset.id===inspectedVersionId)||visible.find(b=>b.dataset.id===state.config.selected_version_id)||visible[0];
  const box=$("versionInspector");
  box.classList.toggle("hidden",!selected);
  if(!selected){box.replaceChildren();return}
  inspectedVersionId=selected.dataset.id;
  for(const btn of visible)btn.setAttribute("aria-pressed",String(btn===selected));
  const v=packById(inspectedVersionId),id=v.id,st=_versionStats[id],pin=favorites().has(id);
  const oldScroll=box.dataset.id===id?box.scrollTop:0;
  box.dataset.id=id;
  box.innerHTML='<header class="inspect-cover"><small></small><h2></h2><div class="inspect-buttons"></div></header><div class="inspect-body version-row-main"><div class="inspect-grid"></div><div class="inspect-alert" hidden></div></div>';
  const cover=box.firstElementChild,body=box.lastElementChild,primary=cover.lastElementChild;
  cover.style.backgroundImage='linear-gradient(90deg,#090b1be8,#090b1b70),url("'+versionImage(v)+'")';
  cover.querySelector("small").textContent=versionStatus(v)+(state.config.selected_version_id===id?" · На главной":"");
  cover.querySelector("h2").textContent=v.name;
  const star=versionAction(cover,pin?"★":"☆",async()=>{
    const set=favorites();if(pin)set.delete(id);else set.add(id);
    const favorite_versions=[...set];const r=await state.api.set_config({favorite_versions});
    if(!r.ok)throw Error(r.error);
    state.config.favorite_versions=favorite_versions;renderVersionsList();renderHome();
  });
  star.className="version-star";
  star.title=pin?"Убрать из избранного":"В избранное";
  star.setAttribute("aria-label",star.title);
  star.setAttribute("aria-pressed",String(pin));
  function button(label,symbol,fn,type){
    const btn=versionAction(primary,label,fn,type);
    btn.insertAdjacentHTML("afterbegin",icon(symbol));return btn;
  }
  if(v.status==="ready"){
    button("Играть","play",()=>playVersion(id),"accent");
    button("Моды","cube",()=>openPackSection("mods",id));
  }else if(v.status==="installing"){
    button("К загрузкам","download",()=>switchView("downloads"),"accent");
    button("Остановить","pause",()=>cancelInstall(id));
  }else button(versionStatus(v)==="Ошибка"?"Повторить":"Продолжить","refresh",()=>continueInstall(id),"accent");
  const settings=versionMenu(primary,cover,"Настройки","gear");
  settings("Параметры запуска","play",()=>openPackSettings(v));
  settings("Память и окно","edit",async()=>{await openVersionModal(id);setVmStep(2)});
  settings("Выбрать Java","wrench",()=>{state.editingVersionId=id;return openJavaPicker(false)});
  const more=versionMenu(primary,cover,"Ещё","chevron");
  more("Открыть папку","folder",()=>state.api.open_version_folder(id));
  more("Подробнее","info",()=>openVersionDetails(id));
  if(v.status==="ready"){
    if(state.config.selected_version_id!==id)more("На главную","check",async()=>{
      const r=await state.api.select_version(id);if(!r.ok)throw Error(r.error);
      state.config.selected_version_id=id;renderHome();renderVersionsList();
    });
    more("Сохранить миры","download",()=>backupWorlds(id)).disabled=backingUp.has(id);
    if(v.loader!=="optifine")more("Создать с OptiFine","plus",()=>quickOptifine(v));
    more("Восстановить","refresh",()=>repairVersion(id));
  }else more("Удалить версию","trash",()=>removeFailedVersion(id)).classList.add("version-danger");
  const info=[["Minecraft",v.mc_version],["Загрузчик",(LOADER_LABELS[v.loader]||v.loader||"Vanilla")+" "+(v.loader_version||"")],
    ["Память",(v.ram_mb||4096)+" МБ"],["Java",v.java_major||"Автовыбор"],
    ["Размер",st?dataSize(st.size):"—"],["Последняя игра",st?.last_played?humanTimeAgo(st.last_played):"—"]];
  for(const [label,value] of info){
    const cell=document.createElement("div");cell.innerHTML="<small></small><strong></strong>";
    cell.firstChild.textContent=label;cell.lastChild.textContent=value;body.firstChild.append(cell);
  }
  const alert=body.querySelector(".inspect-alert");alert.textContent=(v.issues||[]).join(" ")||v.profile_note||"";alert.hidden=!alert.textContent;
  paintVersionRows();box.scrollTop=oldScroll;
}
async function quickOptifine(v){
  const r=await state.api.get_loader_versions_for_mc(v.mc_version,"optifine");
  if(!r.ok||!r.items?.length)return toast("OptiFine недоступен",r.error||"Для Minecraft "+v.mc_version+" в каталоге нет выпуска.","info");
  const release=r.items[0].version;
  if(!await askConfirm("Создать сборку OptiFine?",release+" будет установлен отдельно. Миры и моды исходной сборки останутся на месте."))return;
  const result=await state.api.create_version_profile({mc_version:v.mc_version,name:"OptiFine "+v.mc_version,loader:"optifine",loader_version:release,ram_mb:v.ram_mb||4096});
  if(!result.ok)throw Error(result.error);
  inspectedVersionId=result.version.id;state.versions.push(result.version);renderVersionsList();refreshContentVersionSelects();switchView("downloads");
}
function paintUnfinished(){
  const items=state.versions.filter(v=>!installs.has(v.id)&&v.status!=="ready");
  const key=JSON.stringify(items.map(v=>[v.id,v.name,v.status,v.issues,v.interrupted]));
  if(key===unfinishedKey)return items.length;
  unfinishedKey=key;$("unfinishedBox").classList.toggle("hidden",!items.length);
  const el=$("unfinishedList");el.replaceChildren();
  for(const v of items){
    const row=document.createElement("article");row.className="queue-card";
    row.innerHTML="<header><h2></h2><strong></strong></header><p></p><div class='inspect-buttons'></div>";
    row.querySelector("h2").textContent=v.name;row.querySelector("strong").textContent=versionStatus(v);
    row.querySelector("p").textContent=[versionShortLabel(v),...(v.issues||[])].join(" · ");
    if(v.status!=="installing")versionAction(row.lastChild,versionStatus(v)==="Ошибка"?"Повторить":"Продолжить",()=>continueInstall(v.id),"accent");
    versionAction(row.lastChild,"Открыть сборку",()=>{
      $("versionSearch").value="";$("libraryFilter").value="all";inspectedVersionId=v.id;
      switchView("versions");filterVersions();$("versionsList").querySelector('[aria-pressed="true"]')?.scrollIntoView({block:"nearest"});
    });
    versionAction(row.lastChild,"Удалить",()=>removeFailedVersion(v.id));
    el.append(row);
  }
  return items.length;
}
