const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('attendedPrompt',Object.freeze({
  ready:()=>ipcRenderer.invoke('reel-attended-prompt:action','ready'),
  act:kind=>{
    if(!['record','record-microphone','skip'].includes(kind)) return Promise.resolve(false);
    return ipcRenderer.invoke('reel-attended-prompt:action',kind);
  },
  onInitialize(callback) {
    if(typeof callback!=='function') throw TypeError('Prompt callback required');
    const listener=(_event,value)=>{
      if(value&&['Google Meet','Zoom','Microsoft Teams'].includes(value.platform)
        &&Number.isFinite(value.seconds)&&value.seconds>=0&&value.seconds<=3600
        &&(value.microphone===undefined||typeof value.microphone==='boolean')
        &&typeof value.deliverToAttendees==='boolean') callback(value);
    };
    ipcRenderer.on('reel-attended-prompt:initialize',listener);
    return ()=>ipcRenderer.removeListener('reel-attended-prompt:initialize',listener);
  },
  onMicrophoneUnavailable(callback) {
    if(typeof callback!=='function') throw TypeError('Prompt callback required');
    const listener=()=>callback();
    ipcRenderer.on('reel-attended-prompt:microphone-unavailable',listener);
    return ()=>ipcRenderer.removeListener('reel-attended-prompt:microphone-unavailable',listener);
  },
  onUpdate(callback) {
    if(typeof callback!=='function') throw TypeError('Prompt callback required');
    const listener=(_event,value)=>{if(Number.isFinite(value)&&value>=0&&value<=3600) callback(value);};
    ipcRenderer.on('reel-attended-prompt:update',listener);
    return ()=>ipcRenderer.removeListener('reel-attended-prompt:update',listener);
  }
}));
