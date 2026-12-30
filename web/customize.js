let gui,guiDefaults,guiHistory=[];
const guiInputs=new Map(),guiButtons=new Map(),guiNav=new Map();
const guiThemes=[
  ["Классика","#7668e8",{}],
  ["Океан","#00a5ae",{nav:"left",tint:16,corner:18,shelf:"left",font:"system"}],
  ["Закат","#f08548",{nav:"bottom",tint:14,shade:65,play:"left",font:"soft"}],
  ["Минимал","#8896ae",{nav:"right",shelf:"off",meta:false,lead:false,tag:false,corner:4,compact:true,columns:2}],
  ["Акрил","#7ee7d9",{acrylic:true,opacity:48,frost:26,corner:18,shade:32,glass:60,tint:6}],
  ["Бумага","#3269c8",{theme:"light",font:"system",corner:8,shade:60,compact:true}]
];
function readGui(value){
  const g={...guiDefaults,...value};
  for(const [key,input] of guiInputs){
    if(input.tagName==="SELECT"&&![...input.options].some(o=>o.value===g[key]))g[key]=guiDefaults[key];
    if(input.type==="range")g[key]=Math.max(+input.min,Math.min(+input.max,Number(g[key])||0));
    if(input.type==="color"&&!/^#[a-f0-9]{6}$/i.test(g[key]))g[key]=guiDefaults[key];
  }
  for(const key of ["tabs","actions"]){
    g[key]=[...new Set([...(Array.isArray(g[key])?g[key]:[]),...guiDefaults[key]])].filter(id=>guiDefaults[key].includes(id));
  }
  g.hidden=Array.isArray(g.hidden)?g.hidden.filter(id=>guiButtons.has(id)):[];
  return g;
}
function currentGui(){
  return {...gui,theme:state.config.theme||"dark",accent:state.config.accent_color||"#7668e8",corner:state.config.radius??12};
}
function paintGui(g){
  const root=document.documentElement;
  for(const k of ["acrylic","nav","play","shelf","font","compact","labels","meta","lead","tag","note","thumbs","brand","shadow","clock"])root.dataset["ui"+k]=g[k];
  for(const [key,val] of Object.entries({opacity:g.opacity+"%",frost:g.frost+"px",shade:g.shade+"%",blur:g.blur+"px",tint:g.tint+"%",title:g.title+"px",columns:g.columns,body:g.body+"px",glass:g.glass+"%"}))root.style.setProperty("--ui-"+key,val);
  const reorder=g.actions.some((id,i)=>$("homeActions").children[i]!==guiButtons.get(id));
  for(const id of g.actions){
    const btn=guiButtons.get(id);btn.hidden=g.hidden.includes(id);
    if(reorder)$("homeActions").append(btn);
  }
  if(g.tabs.some((key,i)=>$("sectionNav").children[i]!==guiNav.get(key)))for(const key of g.tabs)$("sectionNav").append(guiNav.get(key));
  setRadius(g.corner);setAccentColor(g.accent);
  document.querySelectorAll("#settingsTab-gui output").forEach(o=>o.value=g[o.dataset.key]+o.dataset.unit);
}
function changeGui(next,remember=true){
  if(remember){guiHistory.push(currentGui());if(guiHistory.length>30)guiHistory.shift()}
  gui=readGui(next);
  persistPreferences({interface_layout:gui,theme:gui.theme,radius:gui.corner,accent_color:gui.accent});
  applyTheme();syncGui();
}
function guiOrder(group,map,ids){
  const box=$(group==="actions"?"guiActions":"guiTabs");
  function move(from,to){
    if(from===to||from<0||to<0||to>=ids.length)return;
    const order=ids.slice();order.splice(to,0,order.splice(from,1)[0]);
    changeGui({...currentGui(),[group]:order});
  }
  box.replaceChildren(...ids.map((id,i)=>{
    const row=document.createElement("div"),name=map.get(id).textContent.trim();
    row.className="gui-order";row.draggable=true;
    row.ondragstart=e=>e.dataTransfer.setData("text/plain",group+":"+i);
    row.ondragover=e=>{e.preventDefault();row.classList.add("over")};
    row.ondragleave=()=>row.classList.remove("over");
    row.ondrop=e=>{
      e.preventDefault();row.classList.remove("over");
      const [source,index]=e.dataTransfer.getData("text/plain").split(":");
      if(source===group&&Number.isInteger(+index))move(+index,i)
    };
    const label=document.createElement("label");
    if(group==="actions"){
      const c=document.createElement("input");c.type="checkbox";c.checked=!gui.hidden.includes(id);
      c.onchange=()=>changeGui({...currentGui(),hidden:c.checked?gui.hidden.filter(x=>x!==id):gui.hidden.concat(id)});
      label.append(c);
    }
    label.append(name);row.append(label);
    for(const dir of [-1,1]){
      const b=document.createElement("button");b.textContent=dir<0?"↑":"↓";
      b.title=name+(dir<0?" выше":" ниже");b.disabled=!ids[i+dir];
      b.onclick=()=>move(i,i+dir);row.append(b);
    }
    return row;
  }));
}
function syncGui(){
  gui=readGui(currentGui());
  for(const [key,input] of guiInputs){
    if(input.type==="checkbox")input.checked=gui[key];else input.value=gui[key];
  }
  $("themeSelect").value=gui.theme;$("accentColorInput").value=gui.accent;
  $("radiusValue").textContent=$("radiusSlider").value=gui.corner;
  $("guiUndo").disabled=!guiHistory.length;
  guiOrder("actions",guiButtons,gui.actions);guiOrder("tabs",guiNav,gui.tabs);
  paintGui(gui);syncAllRanges();
}
function guiProfiles(){
  const profiles=state.config.gui_profiles||[];
  $("guiSaved").replaceChildren(...profiles.map((p,i)=>{
    const row=document.createElement("div");row.className="gui-order";
    const name=document.createElement("strong");name.textContent=p.name;
    const apply=document.createElement("button");apply.textContent="Применить";apply.onclick=()=>changeGui(p.layout);
    const remove=document.createElement("button");remove.textContent="Удалить";
    remove.onclick=async()=>{
      if(await askConfirm("Удалить оформление?",p.name)){
        persistPreferences({gui_profiles:profiles.filter((_,idx)=>idx!==i)});guiProfiles();
      }
    };
    row.append(name,apply,remove);return row;
  }));
}
function openGui(){
  $("guiBack").classList.add("hidden");switchView("settings");
  document.querySelector('[data-tab="gui"]').click();$("view-settings").scrollTop=0;
}
function setupGui(){
  for(const btn of $("sectionNav").children){
    btn.title=btn.textContent.trim();btn.setAttribute("aria-label",btn.title);
    guiNav.set(btn.dataset.view||"content",btn);
  }
  for(const b of document.querySelectorAll(".appbar-tools [data-view]"))b.setAttribute("aria-label",b.textContent.trim());
  for(const b of $("homeActions").children)guiButtons.set(b.id,b);
  const added=[
    ["homeCatalog","Каталог",()=>openStore("mods",state.config.selected_version_id)],
    ["homeShaders","Шейдеры",()=>openPackSection("shaders")],
    ["homeResources","Ресурс-паки",()=>openPackSection("resourcepacks")],
    ["homePhotos","Скриншоты",()=>{$("screenshotsVersionSelect").value=state.config.selected_version_id;switchView("screenshots")}],
    ["homeCopy","Копия миров",()=>backupWorlds(state.config.selected_version_id)],
    ["homeLog","Логи",()=>switchView("logs")]
  ];
  for(const [id,title,fn] of added){
    const b=document.createElement("button");b.className="btn btn-glass";b.id=id;b.textContent=title;b.onclick=fn;
    guiButtons.set(id,b);
  }
  guiDefaults={acrylic:true,opacity:50,frost:23,nav:"top",play:"right",shelf:"right",font:"default",theme:"dark",accent:"#7668e8",tint:0,shade:50,blur:0,glass:82,corner:12,title:54,columns:3,body:14,labels:true,compact:false,lead:true,meta:true,tag:true,note:true,thumbs:true,brand:true,shadow:false,clock:false,actions:[...guiButtons.keys()],tabs:[...guiNav.keys()],hidden:added.map(x=>x[0])};
  gui=guiDefaults;
  const control=(parent,key,label,options)=>{
    const line=document.createElement("label"),title=document.createElement("span");
    line.className="gui-control";title.textContent=label;line.append(title);
    let input=document.createElement("input");
    if(Array.isArray(options)){
      const [min,max,unit,step=1]=options;
      input.type="range";input.min=min;input.max=max;input.step=step;input.className="slider";
      const out=document.createElement("output");out.dataset.key=key;out.dataset.unit=unit;title.append(out);
      line.classList.add("gui-range");
    }else if(typeof options==="object"){
      input=document.createElement("select");input.className="select";
      for(const [v,t] of Object.entries(options))input.add(new Option(t,v));
    }else input.type=options||"checkbox";
    const value=()=>input.type==="checkbox"?input.checked:input.type==="range"?Number(input.value):input.value;
    if(input.type==="range"||input.type==="color")input.oninput=()=>paintGui({...currentGui(),[key]:value()});
    input.onchange=()=>changeGui({...currentGui(),[key]:value()});
    guiInputs.set(key,input);line.append(input);$(parent).append(line);
  };
  const layout=(...args)=>control("guiLayout",...args),style=(...args)=>control("guiStyle",...args),home=(...args)=>control("guiHome",...args);
  layout("nav","Главное меню",{top:"Сверху",left:"Слева",right:"Справа",bottom:"Снизу"});
  layout("play","Кнопка «Играть»",{left:"Слева",right:"Справа"});
  layout("labels","Подписи в горизонтальном меню");layout("brand","Название NexusMC");
  layout("compact","Узкая панель запуска");layout("thumbs","Картинки версии и аккаунта");
  style("acrylic","Акриловые панели");
  style("opacity","Плотность акрила",[25,95,"%"]);
  style("frost","Размытие панелей",[0,40," px"]);
  style("theme","Тема",{dark:"Тёмная",light:"Светлая",system:"Как в Windows"});
  style("font","Шрифт",{default:"NexusMC",system:"Segoe UI",soft:"Golos Text",mono:"Моноширинный"});
  style("accent","Акцент кнопок","color");style("tint","Оттенок панелей",[0,25,"%"]);
  style("corner","Скругление",[0,24," px",2]);style("body","Текст списков и настроек",[12,17," px"]);
  style("shadow","Тени карточек");
  home("shelf","Мои сборки",{right:"Справа",left:"Слева",off:"Скрыть"});
  home("columns","Кнопок в ряду",[1,3,""]);home("title","Размер названия",[28,72," px",2]);
  home("shade","Затемнение фона",[20,95,"%"]);home("blur","Размытие фона",[0,20," px"]);
  home("glass","Плотность фона карточек",[40,100,"%"]);
  home("tag","Подпись Minecraft Java Edition");home("lead","Статус готовности");home("meta","Параметры версии");home("note","Заметка сборки");home("clock","Часы на главной");
  const clock=document.createElement("time");clock.id="guiClock";document.querySelector(".home-hero-main").prepend(clock);
  function time(){clock.textContent=new Date().toLocaleTimeString("ru-RU",{hour:"2-digit",minute:"2-digit"})}
  time();setInterval(time,30000);
  for(const [name,accent,patch] of guiThemes){
    const b=document.createElement("button");b.textContent=name;b.style.setProperty("--sample",accent);
    b.onclick=()=>changeGui({...guiDefaults,...patch,accent});$("guiPresets").append(b);
  }
  $("guiSave").onsubmit=e=>{
    e.preventDefault();const name=$("guiName").value.trim();
    if(!name)return;
    const profiles=state.config.gui_profiles||[];
    if(profiles.some(p=>p.name.toLowerCase()===name.toLowerCase()))return toast("Название занято","Введите другое название","info");
    persistPreferences({gui_profiles:[...profiles,{name,layout:currentGui()}]});
    $("guiName").value="";guiProfiles();
  };
  $("guiPreview").onclick=()=>{switchView("home");document.querySelector(".home-hero").scrollTop=0;$("guiBack").classList.remove("hidden")};
  $("guiBack").onclick=openGui;
  $("guiUndo").onclick=()=>{if(guiHistory.length)changeGui(guiHistory.pop(),false)};
  $("guiReset").onclick=()=>changeGui(guiDefaults);
  document.addEventListener("keydown",e=>{
    if(document.querySelector("dialog[open],.modal-backdrop:not(.hidden)"))return;
    if((e.ctrlKey&&e.altKey&&e.code==="KeyU")||(e.key==="Escape"&&!$("guiBack").classList.contains("hidden"))){e.preventDefault();openGui()}
  });
  gui=readGui(state.config.interface_layout||{});syncGui();guiProfiles();
}
