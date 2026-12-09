import {fileURLToPath} from 'node:url';

const PROMPT_PATH='/attended-prompt/';
const CHANNEL='reel-attended-prompt:action';
const PRELOAD=fileURLToPath(new URL('../ui/attended-prompt-preload.cjs',import.meta.url));
const PLATFORMS=new Set(['Google Meet','Zoom','Microsoft Teams']);

/** Show a small attended capture prompt without exposing meeting titles or URLs. */
export function createAttendedPrompt({BrowserWindow,ipcMain,origin}) {
  if(typeof BrowserWindow!=='function'||typeof ipcMain?.handle!=='function'||typeof ipcMain?.removeHandler!=='function'
    ||typeof origin!=='string'||!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw TypeError('Attended prompt requires the local desktop runtime.');

  let prompt=null, confirmReady=null, seconds=0, disposed=false;
  const promptURL=origin+PROMPT_PATH, actions=new WeakMap(), quietClose=new WeakSet();
  function isVisible() { return Boolean(prompt&&!prompt.isDestroyed()&&prompt.isVisible()); }
  function update(value) {
    if(!Number.isFinite(value)) return;
    seconds=Math.max(0,Math.min(3600,Math.ceil(value)));
    if(prompt&&!prompt.isDestroyed()&&prompt.webContents.getURL()===promptURL)
      prompt.webContents.send('reel-attended-prompt:update',seconds);
  }
  function close() {
    const current=prompt;prompt=null;
    if(current&&!current.isDestroyed()) { quietClose.add(current);current.destroy(); }
  }
  function dispose() {
    if(disposed) return;
    disposed=true;close();ipcMain.removeHandler(CHANNEL);
  }

  ipcMain.handle(CHANNEL,(event,kind)=>{
    const current=prompt,frame=event.senderFrame;
    if(disposed||!current||current.isDestroyed()||event.sender!==current.webContents
      ||frame!==current.webContents.mainFrame||frame.url!==promptURL||current.webContents.getURL()!==promptURL
      ||!['ready','record','record-microphone','skip'].includes(kind)) return false;
    if(kind==='ready') { confirmReady?.(); return true; }
    return actions.get(current)?.act(kind) ?? false;
  });

  async function show({platform,seconds:initialSeconds,microphone,deliverToAttendees,onSkip,onRecord}={}) {
    if(disposed) throw Error('Attended prompt is disposed.');
    if(prompt&&!prompt.isDestroyed()) throw Error('Attended prompt is already visible.');
    if(!PLATFORMS.has(platform)||!Number.isInteger(initialSeconds)||initialSeconds<=0
      ||typeof onSkip!=='function'||typeof onRecord!=='function') throw TypeError('Attended prompt details are invalid.');
    seconds=initialSeconds;
    const current=new BrowserWindow({width:448,height:220,show:false,frame:false,resizable:false,minimizable:false,maximizable:false,
      skipTaskbar:true,alwaysOnTop:true,hasShadow:true,backgroundColor:'#101720',title:'Meeting recording prompt',
      webPreferences:{preload:PRELOAD,partition:'reel-attended-prompt',sandbox:true,contextIsolation:true,nodeIntegration:false,
        backgroundThrottling:false}});
    prompt=current;
    let acted=false;
    const act=kind=>{
      if(acted||current.isDestroyed()||(kind==='record-microphone' && microphone!==undefined)) return false;
      acted=true;
      // The meeting coordinator uses isVisible() as an explicit consent check.
      // Keep the prompt visible while Start now begins capture; its owner closes
      // the prompt after the start flow completes.
      if(kind==='skip') close();
      void Promise.resolve().then(kind==='skip' ? onSkip : ()=>onRecord(kind==='record-microphone'||microphone===true)).catch(()=>{});
      return true;
    };
    actions.set(current,{act,microphoneUnavailable(){
      if (!isVisible() || current.webContents.getURL()!==promptURL) return false;
      acted=false;
      current.webContents.send('reel-attended-prompt:microphone-unavailable');
      return true;
    }});
    current.once('closed',()=>{
      if(prompt===current) prompt=null;
      if(!quietClose.has(current)&&!acted) { acted=true;void Promise.resolve().then(onSkip).catch(()=>{}); }
    });
    current.on('unresponsive',()=>act('skip'));
    current.webContents.on('render-process-gone',()=>act('skip'));
    current.webContents.on('did-finish-load',()=>{
      if(prompt===current&&!current.isDestroyed()&&current.webContents.getURL()===promptURL)
        current.webContents.send('reel-attended-prompt:initialize',{platform,seconds,microphone,deliverToAttendees:deliverToAttendees===true});
    });
    current.webContents.session.setPermissionCheckHandler(()=>false);
    current.webContents.session.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false));
    current.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    current.webContents.on('will-navigate',(event,url)=>{if(url!==promptURL) event.preventDefault();});
    current.webContents.on('will-redirect',event=>event.preventDefault());
    let readyTimer;
    try {
      const initialized=new Promise((resolve,reject)=>{
        confirmReady=resolve;
        readyTimer=setTimeout(()=>reject(Error('Attended recording controls did not load.')),6000);
      });
      const painted=new Promise((resolve,reject)=>{
        const closed=()=>{current.removeListener('ready-to-show',ready);reject(Error('Attended prompt closed before it was shown.'));};
        const ready=()=>{current.removeListener('closed',closed);resolve();};
        current.once('ready-to-show',ready);current.once('closed',closed);
      });
      await Promise.all([current.loadURL(promptURL),painted,initialized]);
      if(prompt===current&&!current.isDestroyed()) current.showInactive();
    } catch(error) {
      if(prompt===current) close();
      throw error;
    } finally { clearTimeout(readyTimer); if(prompt===current || !prompt) confirmReady=null; }
  }

  return {show,isVisible,update,close,dispose,microphoneUnavailable:()=>actions.get(prompt)?.microphoneUnavailable() ?? false};
}
