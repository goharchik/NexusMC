const realmStatus=new Map();
let realmRun=0,realmEditing=null,realmWriting=false;
let gameRealms=[],realmTarget=null;
const storedRealms=()=>state.config.servers||[];
const activeRealmProfile=()=>$("realmProfile").value;
function syncRealmProfiles(preferred=$("realmProfile").options.length?activeRealmProfile():state.config.selected_version_id){
 const picker=$("realmProfile");
 picker.replaceChildren(...state.versions.filter(v=>v.status==="ready").map(v=>new Option(v.name+" · "+v.mc_version,v.id)),new Option("Общие серверы",""));
 if([...picker.options].some(o=>o.value===preferred))picker.value=preferred;
 return loadServers();
}
function realms(id=activeRealmProfile(),gameRows=gameRealms){
 const byAddress=new Map();
 for(const r of gameRows)if(r.versionId===id)byAddress.set(realmAddress(r.address),r);
 for(const s of storedRealms())if(!s.versionId)byAddress.set(realmAddress(s.address),s);
 for(const s of storedRealms())if(s.versionId===id)byAddress.set(realmAddress(s.address),s);
 return [...byAddress.values()].filter(s=>!s.hidden);
}
function storedWith(s,remove=false){
 const key=realmAddress(s.address);
 const updated=storedRealms().filter(x=>x.id!==s.id&&!(x.hidden&&x.versionId===s.versionId&&realmAddress(x.address)===key));
 if(remove) {
  if(gameRealms.some(x=>x.versionId===s.versionId&&realmAddress(x.address)===key))updated.push({id:s.id,versionId:s.versionId,address:s.address,hidden:true});
 }else{
  const {icon,...fields}=s;
  updated.unshift(fields);
 }
 return updated;
}
const realmAddress=s=>s.toLowerCase().replace(/:25565$/,"");
function realmValid(s){
 const [host,port,...rest]=s.split(":");
 if(!host||rest.length||(port!==undefined&&(!/^\d{1,5}$/.test(port)||+port<1||+port>65535)))return false;
 if(/^[\d.]+$/.test(host)&& (host.split(".").length!==4||host.split(".").some(x=>!x||+x>255)))return false;
 return host.split(".").every(x=>/^[\p{L}\p{N}_-]{1,63}$/u.test(x)&&!x.startsWith("-")&&!x.endsWith("-"));
}
function realmEdit(s){
 realmEditing=s?.id??null;realmTarget=s;
 $("realmTitle").textContent=s?"Изменить сервер":"Добавить сервер";
 $("serverAddressInput").value=s?.address||"";
 $("serverAddressInput").setCustomValidity("");
 $("serverNameInput").value=s?.name||"";
 $("realmDesc").value=s?.description||"";
 const select=$("realmVersion");
 select.replaceChildren(new Option("Общий для всех версий",""),...state.versions.filter(v=>v.status==="ready").map(v=>new Option(v.name+" · "+v.mc_version,v.id)));
 select.value=s?(s.versionId||""):activeRealmProfile();
 if(select.selectedIndex<0)select.selectedIndex=0;
 $("realmDialog").showModal();
}
async function realmSave(items){
 if(realmWriting)return false;
 realmWriting=true;$("realmSave").disabled=true;
 try{
  const r=await state.api.save_servers(items);
  if(!r.ok)throw Error(r.error);
  state.config.servers=r.servers;return true;
 }catch(e){toast("Серверы",String(e),"error");return false}
 finally{realmWriting=false;$("realmSave").disabled=false}
}
function bindServers(){
 $("realmFindProfile").oninput=drawRealmProfiles;
 $("realmOrder").onchange=renderRealms;
 const direct=$("realmDirect");
 direct.oninput=()=>direct.setCustomValidity("");
 $("realmQuick").onsubmit=e=>{
   e.preventDefault();
   const address=direct.value.trim();
   if(!realmValid(address)){direct.setCustomValidity("Введите адрес сервера и при необходимости порт");direct.reportValidity();return}
   joinRealm(address);
 };
 $("serverAddBtn").onclick=()=>{realmEdit();$("serverAddressInput").value=direct.value.trim()};
 $("realmRestore").onclick=async()=>{
   const id=activeRealmProfile();
   if(await realmSave(storedRealms().filter(s=>!s.hidden||s.versionId!==id)))loadServers();
 };
 $("serverAddCancel").onclick=$("realmClose").onclick=()=>$("realmDialog").close();
 $("serversRefreshBtn").onclick=()=>syncRealmProfiles(activeRealmProfile());
 $("realmProfile").onchange=()=>{
   $("realmSearch").value="";$("realmFilter").value="all";loadServers();
 };
 $("realmSearch").oninput=$("realmFilter").onchange=renderRealms;
 const input=$("serverAddressInput");
 $("realmVersion").onchange=input.oninput=()=>input.setCustomValidity("");
 $("serverAddForm").onsubmit=async e=>{
   e.preventDefault();
   const address=input.value.trim();
   const error=!realmValid(address)?"Введите IP или домен и при необходимости порт от 1 до 65535":
     storedRealms().some(s=>!s.hidden&&(s.versionId||"")===$("realmVersion").value&&s.id!==realmEditing&&realmAddress(s.address)===realmAddress(address))?"Такой адрес уже добавлен":"";
   if(error){input.setCustomValidity(error);input.reportValidity();return}
   const old=realmTarget;
   const item={...old,id:old?.id||crypto.randomUUID?.()||String(Date.now()),address,name:$("serverNameInput").value.trim()||address,description:$("realmDesc").value.trim(),versionId:$("realmVersion").value};
   if(!await realmSave(storedWith(item)))return;
   direct.value="";$("realmDialog").close();$("realmProfile").value=item.versionId;$("realmSearch").value="";$("realmFilter").value="all";loadServers();
 };
 $("serverList").onclick=async e=>{
   const action=e.target.closest("button")?.dataset.action;
   if(!action)return;
   if(action==="add")return $("serverAddBtn").click();
   if(action==="reset"){$("realmSearch").value="";$("realmFilter").value="all";renderRealms();return}
   const s=realms().find(x=>String(x.id)===e.target.closest("article").dataset.id);
   if(!s)return;
   if(action==="edit")return realmEdit(s);
   if(action==="remove"){
     if(await askConfirm("Удалить сервер?", "Убрать «"+s.name+"» из списка NexusMC? Файл Minecraft останется без изменений.")&&await realmSave(storedWith(s,true)))renderRealms();
   }
   if(action==="star"&&await realmSave(storedWith({...s,favorite:!s.favorite})))renderRealms();
   if(action==="copy"){
     try{await navigator.clipboard.writeText(s.address);toast("Адрес скопирован",s.address,"success")}catch{toast("Адрес сервера",s.address,"info")}
   }
   if(action==="play")joinRealm(s.address,s.versionId);
 };
}
async function loadServers(){
 const run=++realmRun,id=activeRealmProfile();
 $("realmFindProfile").value="";
 drawRealmProfiles();
 const sidebar=$("realmChoices"),chosen=sidebar.querySelector('[aria-pressed="true"]');
 if(chosen)sidebar.scrollTop+=chosen.getBoundingClientRect().bottom-sidebar.getBoundingClientRect().bottom;
 gameRealms=[];
 $("realmNotice").hidden=true;
 $("serverList").replaceChildren();
 $("realmStats").textContent="Читаем список версии…";
 if(id){
   const result=await state.api.version_servers(id).catch(e=>({ok:false,error:String(e)}));
   if(run!==realmRun)return;
   if(result.ok)gameRealms=result.servers.map(s=>({...s,versionId:id,id:"game:"+id+":"+realmAddress(s.address)}));
   else {
    $("realmNotice").hidden=false;
    $("realmNotice").textContent=result.error||"Не удалось прочитать список Minecraft";
   }
 }
 const queue=realms().filter(s=>realmValid(s.address));
 realmStatus.clear();
 for(const s of queue)realmStatus.set(s.address,{checking:true});
 renderRealms();
 async function worker(){
  while(queue.length&&run===realmRun){
   const s=queue.shift();
   let timer,r;
   try{r=await Promise.race([state.api.ping_server(s.address),new Promise(resolve=>{timer=setTimeout(()=>resolve({ok:false}),8500)})])}
   catch{r={ok:false}}finally{clearTimeout(timer)}
   if(run!==realmRun)return;
   realmStatus.set(s.address,r||{});renderRealms();
  }
 }
 await Promise.all(Array.from({length:Math.min(4,queue.length)},worker));
}
function renderRealms(){
 const all=realms(),q=$("realmSearch").value.trim().toLowerCase(),mode=$("realmFilter").value;
 $("realmRestore").hidden=!storedRealms().some(r=>r.hidden&&r.versionId===activeRealmProfile());
 const status=s=>realmStatus.get(s.address)||{};
 const checking=all.some(s=>status(s).checking);
 $("serversRefreshBtn").disabled=checking||!all.length;
 $("realmStats").textContent=all.length?"В сети "+all.filter(s=>status(s).ok).length+" из "+all.length+(checking?"   ·   Проверяем…":""):"Сохраните адреса для быстрой игры с друзьями";
 const shown=all.filter(s=>(mode==="all"||(mode==="star"?s.favorite:status(s).ok))&&[s.address,s.name,s.description,status(s).motd].join(" ").toLowerCase().includes(q)).sort(realmCompare);
 const list=$("serverList");
 if(!shown.length){
   list.innerHTML=all.length?'<div class="realm-empty">Нет совпадений.<br><button data-action="reset" class="btn btn-ghost">Сбросить фильтры</button></div>':
    '<div class="realm-empty">'+icon("globe")+'<h2>Здесь появятся ваши серверы</h2><p>Введите адрес Java-сервера, чтобы увидеть его иконку, описание и игроков онлайн.</p><button class="btn btn-ghost" data-action="add">Добавить первый сервер</button></div>';
   return;
 }
 list.replaceChildren(...shown.map(s=>{
   const p=status(s),card=document.createElement("article"),esc=escapeHtml;
   const motd=String(p.motd||"").replace(/§[0-9a-fklmnorx]/gi,"").trim().slice(0,350);
   const desc=s.description||motd||(p.checking?"Получаем описание…":p.ok?"Описание не указано":"Сервер не ответил на запрос");

   card.dataset.id=s.id;
   card.innerHTML=`<div class="realm-top"><div class="realm-logo">${esc((s.name||s.address).slice(0,2).toUpperCase())}</div>
    <div class="realm-name"><h2>${esc(s.name||s.address)}</h2><button data-action="copy" title="Скопировать адрес">${esc(s.address)}</button></div>
    <button class="icon-btn realm-star" data-action="star" aria-pressed="${!!s.favorite}" title="${s.favorite?"Убрать из избранного":"В избранное"}">${s.favorite?"★":"☆"}</button></div>
    <p class="realm-description"></p>
    <div class="realm-info"><b class="${p.ok?"up":""}">${p.checking?"Проверяем…":p.ok?"В сети":"Нет ответа"}</b>
    ${p.ok?`<span>${esc(p.online??"–")} / ${esc(p.max??"–")} игроков</span><span>${esc(p.latency_ms)} мс</span>`:""}
    <span>${esc(p.version_name||"")}</span><span>${!s.versionId?"Общий":String(s.id).startsWith("game:")?"Из Minecraft":""}</span></div>
    <footer><button data-action="edit" title="Изменить сервер" class="icon-btn">${icon("edit")}</button><button data-action="remove" title="Удалить сервер" class="icon-btn">${icon("trash")}</button>
    <button data-action="play" class="btn btn-accent btn-sm">${icon("play")}Войти</button></footer>`;
   const imageUrl=p.icon||s.icon||gameRealms.find(g=>g.address===s.address)?.icon;
   if(/^data:image\/png;base64,[a-z0-9+/=\s]+$/i.test(imageUrl||"")){
     const img=new Image();img.alt="";img.onload=()=>card.querySelector(".realm-logo").replaceChildren(img);img.src=imageUrl;
   }
   const el=card.querySelector(".realm-description");el.textContent=desc;el.title=desc;
   return card;
 }));
}

function drawRealmProfiles(){
 const root=$("realmChoices"),q=$("realmFindProfile").value.trim().toLowerCase();
 const versions=new Map(state.versions.map(v=>[v.id,v]));
 const buttons=[...$("realmProfile").options].filter(o=>o.text.toLowerCase().includes(q)).map(o=>{
   const v=versions.get(o.value),b=document.createElement("button");
   b.setAttribute("aria-pressed",o.selected);
   b.title=o.text;
   b.innerHTML=v?`<span class="row-banner-thumb" data-mc="${escapeHtml(v.mc_version)}"></span><span><b>${escapeHtml(v.name)}</b><small>${escapeHtml(v.mc_version+" · "+(v.loader||"vanilla"))}</small></span>`:
    icon("globe")+"<span><b>Общие серверы</b><small>Для всех версий</small></span>";
   b.onclick=()=>{$("realmProfile").value=o.value;$("realmProfile").onchange()};
   return b;
 });
 root.replaceChildren(...buttons);
 if(!buttons.length)root.textContent="Версия не найдена";
 attachBannerThumbs(root);
}
function joinRealm(address,versionId){
 if(!realmValid(address))return toast("Проверьте адрес","Укажите домен или IPv4 и порт сервера","error");
 const v=state.versions.find(v=>v.id===(versionId||activeRealmProfile()||state.config.selected_version_id)&&v.status==="ready");
 if(!v||!state.accounts.selected)return toast("Для входа нужен профиль","Выберите установленную версию и аккаунт","error");
 beginLaunch(v.id,state.accounts.selected,address);
}
function realmCompare(a,b){
 const aa=realmStatus.get(a.address),bb=realmStatus.get(b.address);
 switch($("realmOrder").value){
   case "players":return (bb?.online??-1)-(aa?.online??-1);
   case "ping":return (aa?.latency_ms??Infinity)-(bb?.latency_ms??Infinity);
   case "name":return (a.name||a.address).localeCompare(b.name||b.address,"ru");
   default:return Number(!!b.favorite)-Number(!!a.favorite);
 }
}

