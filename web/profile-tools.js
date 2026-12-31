"use strict";
const elyActive=new Set();
const elyLabel=a=>elyActive.has(a.id)?"Ely.by · выполнен вход":"Ely.by · требуется вход";
let pcMemory;
function openEly(user=""){
  $("elyForm").reset();
  $("elyError").textContent="";
  $("elyUser").value=user;
  $("elyDialog").showModal();
  $(user?"elyPassword":"elyUser").focus();
}
function setRam(id,value){
  const slider=$(id);
  const detected=pcMemory?.installed||16384;
  slider.max=Math.max(1024,Math.floor(detected/512)*512,Math.ceil(value/512)*512);
  slider.value=value;
  drawMemory();
}
function drawMemory(){
  const gb=mb=>(mb/1024).toLocaleString("ru-RU",{maximumFractionDigits:1})+" ГБ";
  $("ramMiddle").textContent=gb(Number($("vmRam").max)/2);
  $("ramEnd").textContent=gb(Number($("vmRam").max));
  if(!pcMemory?.total)return;
  for(const el of document.querySelectorAll("[data-ram-note]")){
    const selected=Number($(el.dataset.ramNote).value);
    const warning=selected>=pcMemory.total?" Лимит слишком велик для этого ПК.":selected>pcMemory.available?" Сейчас доступно меньше выбранного лимита.":"";
    el.textContent="ОЗУ компьютера · "+gb(pcMemory.installed)+"  ·  Доступно сейчас "+gb(pcMemory.available)+warning;
  }
}
async function refreshMemory(){
  try{
    const next=await state.api.system_memory();
    if(next?.total)pcMemory=next;
    drawMemory();
  }catch{}
}
function setupProfileTools(memory){
  pcMemory=memory;
  for(const id of ["vmRam","defaultRamSlider"])$(id).addEventListener("input",drawMemory);
  const dialog=$("elyDialog"),form=$("elyForm"),submit=$("elySubmit");
  $("elySignIn").onclick=()=>openEly();
  $("elyClose").onclick=()=>dialog.close();
  dialog.oncancel=e=>{if(submit.disabled)e.preventDefault()};
  dialog.onclose=()=>form.reset();
  form.onsubmit=async e=>{
    e.preventDefault();
    if(submit.disabled)return;
    submit.disabled=$("elyClose").disabled=true;
    submit.textContent="Входим…";
    $("elyError").textContent="";
    try{
      const r=await state.api.ely_login($("elyUser").value,$("elyPassword").value,$("elyOTP").value);
      if(!r.ok){
        $("elyError").textContent=r.error;
        $("elyOTP").value="";
        if(r.error?.includes("двухфакторной"))$("elyOTP").focus();
        return;
      }
      state.accounts=r.accounts;
      elyActive.add(state.accounts.selected);
      dialog.close();
      $("accountSearch").value="";
      renderAccountsList();renderHome();
      toast("Ely.by","Аккаунт выбран для игры","success");
    }catch{
      $("elyError").textContent="Не удалось завершить вход. Повторите попытку.";
    }finally{
      submit.disabled=$("elyClose").disabled=false;
      submit.textContent="Войти";
    }
  };
}
