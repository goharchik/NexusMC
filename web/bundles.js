const bundleGroups={mods:"Моды",resourcepacks:"Ресурс-паки",shaderpacks:"Шейдеры",saves:"Миры",datapacks:"Датапаки",servers:"Серверы"};
let bundleHosts=[];
const chosenHosts=new Set();
function pickedHosts(){
 return bundleHosts.filter(s=>chosenHosts.has(s.address)).map(s=>({name:(s.name||s.address).replace(/[\x00-\x1f]/g," ").trim().slice(0,128)||s.address,address:s.address}));
}
function updateBundleHostCount(){
 $("bundlePickServers").textContent="Выбрать серверы · "+pickedHosts().length+" из "+bundleHosts.length;
}
let bundlePreview=null,bundleCategory="all",bundleSeq=0,bundleBusy=false;
function bundleSize(n){
 return n<1024?n+" Б":n<1048576?Math.ceil(n/1024)+" КБ":(n/1048576).toLocaleString("ru-RU",{maximumFractionDigits:2})+" МБ";
}
function bundleArgs(){
 return [$("bundleSource").value,Object.fromEntries([...$("bundleGroups").querySelectorAll("input")].map(b=>[b.value,b.checked])),
 {servers:pickedHosts(),name:$("bundleName").value.trim(),author:$("bundleAuthor").value.trim(),description:$("bundleDesc").value.trim()}];
}
function drawBundle(limit=150){
 const data=bundlePreview, m=data?.meta;
 $("bundleFind").placeholder=bundleCategory==="servers"?"Название или адрес сервера…":"Поиск по названию…";
 $("bundleGame").textContent=m?["Minecraft "+m.mc_version,({forge:"Forge",neoforge:"NeoForge",fabric:"Fabric",optifine:"OptiFine",vanilla:"Vanilla"})[m.loader]||"Vanilla",m.loader_version].filter(Boolean).join(" · "):"Нет готовых версий";
 $("bundleTotal").textContent=data?"Файлов в архиве · "+data.count+"  /  "+bundleSize(data.size)+" без сжатия":"Установите версию или откройте файл .nexuspack";
 const items=Object.entries(data?.items||{});
 const hosts=!data?[]:data.token?(m.servers||[]):bundleHosts;
 const visible=hosts.filter(s=>data?.token||bundleCategory==="servers"||chosenHosts.has(s.address));
 updateBundleHostCount();
 const q=$("bundleFind").value.toLowerCase().trim();
 const tabs=$("bundleTabs"),rows=$("bundleEntries");
 tabs.replaceChildren();rows.replaceChildren();
 for(const [key,title] of Object.entries({all:"Все",...bundleGroups})){
   const btn=document.createElement("button");
   btn.className="btn btn-sm "+(bundleCategory===key?"btn-accent":"btn-ghost");
   btn.textContent=title+" "+(key==="servers"?hosts.length:items.filter(([n])=>key==="all"||n.startsWith(key+"/")).length+(key==="all"?hosts.filter(s=>data?.token||chosenHosts.has(s.address)).length:0));
   btn.onclick=()=>{bundleCategory=key;drawBundle()};
   tabs.append(btn);
 }
 const fragment=document.createDocumentFragment();
 if(bundleCategory==="servers"||bundleCategory==="all"){
   for(const host of visible){
     if(![host.name,host.address].join(" ").toLowerCase().includes(q))continue;
     const row=document.createElement("div");
     row.className="bundle-host";
     row.innerHTML='<div class="bundle-icon servers">'+icon("globe")+'</div><span>Сервер</span><div><b></b><small></small></div>';
     row.querySelector("b").textContent=host.name;
     row.querySelector("small").textContent=host.address;
     if(!data?.token){
       const box=document.createElement("input");box.type="checkbox";
       box.setAttribute("aria-label","Включить "+host.name);
       box.checked=chosenHosts.has(host.address);
       box.onchange=()=>{
         if(box.checked)chosenHosts.add(host.address);else chosenHosts.delete(host.address);
         drawBundle();
       };
       row.append(box);row.onclick=e=>{if(e.target!==box)box.click()};
     }
     fragment.append(row);
   }
 }
 let shown=0;
 for(const [path,size] of items){
   const [key,item,pack]=path.split("/");
   const name=key==="datapacks"?pack+" · "+item:item;
   if((bundleCategory!=="all"&&key!==bundleCategory)||!name.toLowerCase().includes(q))continue;
   if(++shown>limit){
     const more=document.createElement("button");
     more.className="btn btn-ghost";more.textContent="Показать ещё";
     more.onclick=()=>drawBundle(limit+150);fragment.append(more);break;
   }
   const row=document.createElement("div");
   const badge=document.createElement("div");
   badge.className="bundle-icon "+key;
   const source=data.icons?.[path];
   if(source){
     const img=document.createElement("img");
     img.alt="";img.loading="lazy";img.src=source;badge.append(img);
   }else badge.innerHTML=icon(({mods:"cube",resourcepacks:"folder",saves:"globe",shaderpacks:"shirt",datapacks:"grid"})[key]);
   row.append(badge);
   for(const value of [bundleGroups[key],name,bundleSize(size)]){
     const label=document.createElement("span"); label.textContent=value;row.append(label);
   }
   fragment.append(row);
 }
 rows.append(fragment);
 if(bundleCategory==="servers"&&!hosts.length){rows.textContent=data?.token?"В этой сборке нет серверов.":"Добавьте адреса для этой версии в разделе «Серверы».";return}
 if(!rows.childElementCount)rows.textContent=q?"Ничего не найдено":items.length?"В этой категории нет файлов":"В выбранных категориях нет файлов.";
}
async function scanBundle(){
 const seq=++bundleSeq;
 $("bundleSave").disabled=true;
 if(!$("bundleSource").value){bundlePreview=null;drawBundle();return}
 $("bundleTotal").textContent="Проверяем файлы…";
 const id=$("bundleSource").value;
 const [r,local]=await Promise.all([state.api.bundle_source(...bundleArgs()),state.api.version_servers(id)]);
 if(seq!==bundleSeq)return;
 bundleHosts=realms(id,(local.servers||[]).map(s=>({...s,versionId:id}))).filter(s=>realmValid(s.address));
 bundlePreview=r.ok?r:null;drawBundle();
 if(!r.ok)$("bundleTotal").textContent=r.error;
 $("bundleSave").disabled=!r.ok;
}
function chooseBundleSource(){
 chosenHosts.clear();bundleHosts=[];
 const p=state.versions.find(v=>v.id===$("bundleSource").value);
 $("bundleName").value=p?.name||"";
 $("bundleAuthor").value=p?.bundle_author||"";
 $("bundleDesc").value=p?.bundle_description||"";
 bundleCategory="all";$("bundleFind").value="";
 scanBundle();
}
function refreshBundles(reset=false){
 if(bundlePreview?.token||bundleBusy)return;
 $("bundleEditor").hidden=false;$("bundleReview").hidden=true;
 $("bundleMode").textContent="НОВАЯ СБОРКА";
 const select=$("bundleSource"),old=select.value;
 select.replaceChildren(...state.versions.filter(v=>v.status==="ready").map(v=>new Option(v.name+" · "+v.mc_version,v.id)));
 const preferred=reset?state.config.selected_version_id:old||state.config.selected_version_id;
 if([...select.options].some(o=>o.value===preferred))select.value=preferred;
 if(!reset&&old&&select.value===old)scanBundle();else chooseBundleSource();
}
async function bundleAction(fn){
 if(bundleBusy)return;
 bundleBusy=true;
 $("bundleSpace").inert=true;
 $("bundleNew").disabled=$("bundleOpen").disabled=true;
 try{await fn()}catch(e){toast("Сборки",String(e),"error")}
 finally{bundleBusy=false;$("bundleSpace").inert=false;$("bundleNew").disabled=$("bundleOpen").disabled=false}
}
function openBundleFile(startup=false){
 return bundleAction(async()=>{
 const r=await state.api.bundle_open(startup);
 if(!r.ok){if(!r.cancelled)toast("Не удалось открыть сборку",r.error,"error");return}
 ++bundleSeq;bundlePreview=r;bundleCategory="all";$("bundleFind").value="";
 $("bundleMode").textContent="ПРОСМОТР · NEXUSPACK";
 $("bundleEditor").hidden=true;$("bundleReview").hidden=false;
 $("bundleTitle").textContent=r.meta.name;$("bundleBy").textContent=r.meta.author?"Автор · "+r.meta.author:"Автор не указан";
 $("bundleAbout").textContent=r.meta.description;
 $("bundleImportLabel").hidden=!r.meta.servers?.length;
 $("bundleImportServers").checked=false;
 drawBundle();
 });
}
function bindBundles(){
 for(const [key,name] of Object.entries(bundleGroups)){
  if(key==="datapacks"||key==="servers")continue;
  const label=document.createElement("label"),box=document.createElement("input");
  box.type="checkbox";box.value=key;box.checked=key!=="saves";box.onchange=scanBundle;
  label.append(box,key==="saves"?"Миры и датапаки":name);$("bundleGroups").append(label);
 }
 $("bundlePickServers").onclick=()=>{bundleCategory="servers";$("bundleFind").value="";drawBundle()};
 $("bundleSource").onchange=chooseBundleSource;
 $("bundleFind").oninput=()=>drawBundle();
 $("bundleOpen").onclick=()=>openBundleFile();
 $("bundleNew").onclick=$("bundleCancel").onclick=async()=>{
  if(bundleBusy)return;
  const token=bundlePreview?.token;
  if(token)await state.api.bundle_close(token);
  bundlePreview=null;
  for(const b of $("bundleGroups").querySelectorAll("input"))b.checked=b.value!=="saves";
  refreshBundles(true);
 };
 $("bundleSave").onclick=()=>bundleAction(async()=>{
  const args=bundleArgs();
  if(!args[2].name)return toast("Введите название сборки","","error");
  if(args[1].saves&&!await askConfirm("Включить миры?","Сохранения могут содержать личные данные игроков. Передавайте их только тем, кому доверяете."))return;
  $("bundleTotal").textContent="Сохранение сборки…";
  const r=await state.api.bundle_export(...args);
  if(r.ok){bundlePreview=r;toast("Сборка сохранена",r.path,"success")}
  else if(!r.cancelled)toast("Ошибка сохранения",r.error,"error");
  drawBundle();
 });
 $("bundleAdd").onclick=async()=>{
  if(!bundlePreview?.token||bundleBusy)return;
  await bundleAction(async()=>{
    $("bundleTotal").textContent="Распаковываем в отдельную папку…";
    const r=await state.api.bundle_add(bundlePreview.token,$("bundleImportServers").checked);
    bundlePreview=null;
    if(!r.ok)return toast("Не удалось добавить сборку",r.error,"error");
    inspectedVersionId=r.version.id;state.versions.push(r.version);
    renderVersionsList();refreshContentVersionSelects();switchView("downloads");
    toast("Установка начата",r.version.name,"success");
  });
  if(!bundlePreview)refreshBundles(true);
 };
}
