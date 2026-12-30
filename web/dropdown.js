// Keep native selects as the source of truth for forms and dynamic option lists.
(()=>{
  const menu=document.createElement("div");
  menu.id="choicePopup";
  menu.setAttribute("popover","manual");
  menu.innerHTML='<input type="search" autocomplete="off" spellcheck="false" placeholder="Поиск по списку…" aria-label="Поиск по списку" role="combobox" aria-expanded="true" aria-controls="choiceRows"><div id="choiceRows" role="listbox" tabindex="-1"></div>';
  const search=menu.firstElementChild,rows=menu.lastElementChild;
  let owner=null,active=null,options=[],focusTarget,previous;
  function eligible(el){
    return el instanceof HTMLSelectElement&&!el.multiple&&el.size<=1&&!el.matches(":disabled")&&el.options.length>0;
  }
  const listen=new MutationObserver(()=>{
    if(!eligible(owner))close(false);
    else render();
  });
  function close(restore=true){
    if(!owner)return;
    const field=owner;
    owner=null;
    listen.disconnect();
    if(menu.matches(":popover-open"))menu.hidePopover();
    menu.remove();
    for(const [name,value] of previous)if(value===null)field.removeAttribute(name);else field.setAttribute(name,value);
    options=[];active=null;
    if(restore&&field.isConnected)field.focus({preventScroll:true});
  }
  function position(){
    const r=owner.getBoundingClientRect(),margin=10,gap=6;
    const below=innerHeight-r.bottom-gap-margin,above=r.top-gap-margin;
    const up=below<Math.min(365,menu.scrollHeight+2)&&above>below;
    const room=Math.max(80,up?above:below);
    menu.style.maxHeight=Math.min(395,room)+"px";
    menu.style.left=Math.max(margin,Math.min(r.left,innerWidth-menu.offsetWidth-margin))+"px";
    menu.style.top=(up?r.top-gap-menu.offsetHeight:r.bottom+gap)+"px";
  }
  function highlight(node){
    if(!node)return;
    active?.classList.remove("cursor");
    active=node;node.classList.add("cursor");
    focusTarget.setAttribute("aria-activedescendant",node.id);
    const y=node.offsetTop;
    if(y<rows.scrollTop)rows.scrollTop=y;
    else if(y+node.offsetHeight>rows.scrollTop+rows.clientHeight)rows.scrollTop=y+node.offsetHeight-rows.clientHeight;
  }
  function render(){
    const q=search.value.trim().toLowerCase().split(/\s+/);
    const frag=document.createDocumentFragment();
    let group=null,selected;
    options=[];active=null;
    focusTarget.removeAttribute("aria-activedescendant");
    for(const opt of owner.options){
      if(opt.hidden||opt.parentElement.hidden||!q.every(w=>opt.label.toLowerCase().includes(w)))continue;
      if(opt.parentElement instanceof HTMLOptGroupElement&&group!==opt.parentElement){
        group=opt.parentElement;
        const heading=document.createElement("small");heading.textContent=group.label;frag.append(heading);
      }
      const node=document.createElement("div");
      node.id="choiceRow"+opt.index;node.dataset.index=opt.index;
      node.setAttribute("role","option");node.setAttribute("aria-selected",opt.selected);
      node.textContent=opt.label||"—";
      if(opt.matches(":disabled"))node.setAttribute("aria-disabled","true");
      else {options.push(node);if(opt.selected)selected=node}
      frag.append(node);
    }
    if(!frag.childNodes.length){
      const empty=document.createElement("small");empty.textContent="Ничего не найдено";frag.append(empty);
    }
    rows.replaceChildren(frag);rows.scrollTop=0;position();highlight(selected||options[0]);
  }
  function open(field,initial=""){
    close(false);
    owner=field;
    previous=["aria-expanded","aria-controls"].map(name=>[name,field.getAttribute(name)]);
    owner.setAttribute("aria-expanded","true");owner.setAttribute("aria-controls",rows.id);
    search.hidden=field.options.length<7&&!initial;
    search.value=initial;
    focusTarget=search.hidden?rows:search;
    rows.setAttribute("aria-label",field.getAttribute("aria-label")||field.title||"Варианты");
    menu.style.width=Math.max(field.offsetWidth,search.hidden?212:300)+"px";
    menu.style.maxHeight="395px";
    (field.closest("dialog[open]")||document.body).append(menu);
    menu.showPopover();
    render();
    focusTarget.focus({preventScroll:true});
    listen.observe(field,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:["disabled","hidden","selected","label"]});
  }
  function choose(node){
    if(!owner||!node||node.hasAttribute("aria-disabled"))return;
    const field=owner,index=Number(node.dataset.index);
    close();
    if(field.selectedIndex===index)return;
    field.selectedIndex=index;
    field.dispatchEvent(new Event("input",{bubbles:true}));
    field.dispatchEvent(new Event("change",{bubbles:true}));
  }
  search.oninput=render;
  rows.onclick=e=>choose(e.target.closest('[role="option"]'));
  document.addEventListener("pointerdown",e=>{
    if(owner&&e.target!==owner&&!menu.contains(e.target))close(false);
  },true);
  document.addEventListener("mousedown",e=>{
    if(e.button===0&&eligible(e.target)){e.preventDefault();e.target.focus({preventScroll:true})}
  },true);
  document.addEventListener("click",e=>{
    if(!eligible(e.target))return;
    e.preventDefault();
    if(owner===e.target)close();else open(e.target);
  },true);
  window.addEventListener("keydown",e=>{
    if(e.isComposing)return;
    if(!owner){
      if(!eligible(e.target)||e.ctrlKey||e.metaKey)return;
      const printable=e.key.length===1&&e.key!==" "&&!e.altKey;
      if(!printable&&!["ArrowDown","ArrowUp","Enter"," ","F4"].includes(e.key))return;
      e.preventDefault();e.stopImmediatePropagation();open(e.target,printable?e.key:"");return;
    }
    if(e.key==="Tab"){close();return}
    if(e.key==="Escape"||e.key==="F4"||e.altKey&&e.key==="ArrowUp"){
      e.preventDefault();e.stopImmediatePropagation();close();return;
    }
    if(e.key==="Enter"||search.hidden&&e.key===" "){
      e.preventDefault();e.stopImmediatePropagation();choose(active);return;
    }
    if(!search.hidden&&["Home","End"].includes(e.key)&&search.value)return;
    const n=options.indexOf(active);
    const move={ArrowDown:n+1,ArrowUp:n-1,PageDown:n+7,PageUp:n-7,Home:0,End:options.length-1};
    if(Object.hasOwn(move,e.key)){
      e.preventDefault();e.stopImmediatePropagation();
      highlight(options[Math.max(0,Math.min(options.length-1,move[e.key]))]);
    }
  },true);
  document.addEventListener("focusin",e=>{if(owner&&e.target!==owner&&!menu.contains(e.target))close(false)},true);
  document.addEventListener("scroll",e=>{if(owner&&!menu.contains(e.target))close(false)},true);
  document.addEventListener("close",e=>{if(owner&&e.target.contains(owner))close(false)},true);
  window.addEventListener("resize",()=>close(false));
  window.addEventListener("blur",()=>close(false));
})();
