import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import type { Config } from "./config.js";
import type { NativeDesktopTrigger } from "./persistent-service.js";
import { windowsPortOwner, windowsProcessesByImage, windowsQuitProcess, windowsProcessAlive, windowsCommandExe } from "./windows-process.js";

// The renderer forwards requests into the desktop's existing local daemon.
// No UI controls, account tokens, CLI host or model are created by this code.
export const RENDERER_BRIDGE = String.raw`(async function(){
  if(globalThis.__codexNativeQueueBridgeV2?.revision===3) return true;
  globalThis.__codexNativeQueueBridgeV2?.close?.();
  const mc=new MessageChannel(), pending=new Map(), markers=new Map(), outgoing=new Map();
  let sequence=0, openResolve, closed=false;
  const opened=new Promise(resolve=>openResolve=resolve);
  const marker=(sid,id)=>{if(typeof id==='string'&&/^wake-run-[a-f0-9-]{36}$/.test(id)){if(!markers.has(sid))markers.set(sid,new Set());markers.get(sid).add(id);}};
  mc.port1.onmessage=event=>{
    const frame=event.data;
    if(frame.kind==='open'){openResolve();return;}
    if(frame.kind==='close'){closed=true;for(const q of pending.values()){clearTimeout(q.timer);q.reject(Error('Native desktop transport closed'));}pending.clear();return;}
    if(frame.kind!=='message')return;
    let message=frame.json;try{message??=JSON.parse(frame.text);}catch{return;}
    if(message.type==='event'&&typeof message.channel==='string'&&message.channel.startsWith('session:event:')){
      const data=message.result||{},update=data.update||{},sid=data.sessionId||message.channel.slice(14);
      if(update.sessionUpdate==='user_message_chunk'){
        const meta=(data._meta||{})['codebuddy.ai']||{};
        for(const key of ['requestId','userMessageId','messageRequestId'])marker(sid,meta[key]);
        const content=Array.isArray(update.content)?update.content:[update.content];
        for(const item of content){if(item?.type==='text'&&typeof item.text==='string'){const match=item.text.match(/\[CODEX_QUEUE_WAKE (wake-run-[a-f0-9-]{36})\]/);if(match)marker(sid,match[1]);}}
      }
      return;
    }
    const q=pending.get(message.id);if(!q)return;pending.delete(message.id);clearTimeout(q.timer);
    if(message.type==='error')q.reject(Error(typeof message.error?.message==='string'?message.error.message:'Native RPC failed'));
    else q.resolve(message.result);
  };
  mc.port1.start();
  window.postMessage({type:'workbuddy:open-local-daemon-transport-port',target:{transportType:'local'}},'*',[mc.port2]);
  let openTimer;try{await Promise.race([opened,new Promise((_,reject)=>openTimer=setTimeout(()=>reject(Error('Native port open timed out')),10000))]);}finally{clearTimeout(openTimer);}
  const rpc=(channel,args,timeout=15000)=>new Promise((resolve,reject)=>{
    if(closed){reject(Error('Native desktop transport closed'));return;}
    const id='codex-native-'+(++sequence);
    const timer=timeout?setTimeout(()=>{pending.delete(id);reject(Error('Native RPC timed out: '+channel));},timeout):undefined;
    pending.set(id,{resolve,reject,timer});mc.port1.postMessage({kind:'message',json:{id,type:'request',channel,args}});
  });
  const inspect=async sid=>{
    const active=await rpc('daemon:getActiveSessions',[]);
    if(!Array.isArray(active))throw Error('Incompatible native activity response');
    const session=await rpc('session:get',[sid]);
    if(!session||!session.cwd)throw Error('Native worker session was not found');
    const waiting=session.pendingInputKind||(session.pendingPermissions?.length)||(session.pendingQuestions?.length)||(session.pendingElicitations?.length);
    if(waiting)return {state:'waiting_input',workspace:session.cwd,reason:'WorkBuddy requires native permission or input'};
    if(outgoing.has(sid)||active.some(s=>(s.sessionId||s.id)===sid||s.cwd===session.cwd)||session.isProcessing||session.stopRequested||session.hasActiveTeamMembers||session.hasActiveToolCalls)return {state:'busy',workspace:session.cwd,reason:'Native WorkBuddy session is active'};
    if(!['completed','failed','cancelled','idle','stopped','pending'].includes(String(session.status).toLowerCase()))return {state:'busy',workspace:session.cwd,reason:'Native state is not confirmed idle: '+String(session.status)};
    return {state:'idle',workspace:session.cwd};
  };
  const findWake=async(sid,wakeId)=>{
    if(markers.get(sid)?.has(wakeId))return true;
    const session=await rpc('session:get',[sid]);
    await rpc('session:load',[sid,{cwd:session?.cwd,forceRendererHistoryReplay:true}]);
    return markers.get(sid)?.has(wakeId)===true;
  };
  const listModels=async sid=>{
    const product=await rpc('config:getProductConfiguration',[true],30000);
    if(product?.remoteProductConfigurationStatus==='pending')throw Error('WorkBuddy model configuration is still loading; retry the query');
    if(!Array.isArray(product?.models))throw Error('Incompatible native model list');
    const allowed=Array.isArray(product.availableModels)?new Set(product.availableModels):null;
    const models=product.models.filter(m=>m&&typeof m.id==='string'&&m.id.trim()&&(!allowed?.size||allowed.has(m.id)||allowed.has(m.id.replace(/^custom-local:/,'')))).map(m=>({id:m.id,name:m.name||m.id}));
    const session=sid?await rpc('session:get',[sid]):undefined;
    return {models,currentModel:session?.model||session?.config?.model,...sid?{sessionId:sid}:{}};
  };
  const applyModel=async(sid,model)=>{
    const available=await listModels(sid);
    if(!available.models.some(m=>m.id===model))throw Error('Model is not available in WorkBuddy: '+model);
    if(available.currentModel!==model){
      const result=await rpc('session:updateConfig',[sid,{model}],45000);
      if(result?.error||result?.errorCode||result?.success===false)throw Error('Native model configuration was rejected');
    }
    const session=await rpc('session:get',[sid]);
    const actual=session?.model||session?.config?.model;
    if(actual!==model)throw Error('Native model change was not confirmed; inspect the session before retrying');
    return {sessionId:sid,model:actual};
  };
  const setModel=async(sid,model)=>{
    const state=await inspect(sid);
    if(state.state!=='idle'||outgoing.has(sid))throw Error('Wait for the native WorkBuddy session to finish before changing its model');
    outgoing.set(sid,{configuration:true});
    try{return await applyModel(sid,model);}finally{outgoing.delete(sid);}
  };
  const wakeIdle=async(sid,wakeId,prompt,model)=>{
    if(markers.get(sid)?.has(wakeId))return {accepted:true,receipt:wakeId};
    const state=await inspect(sid);
    if(state.state!=='idle'||outgoing.has(sid))return {accepted:false};
    // Lock before sending. Native sendMessage has no independent busy rejection.
    const operation={wakeId,error:undefined};outgoing.set(sid,operation);
    try{if(model)await applyModel(sid,model);}catch(error){outgoing.delete(sid);return {accepted:false,error:error.message};}
    const meta={'codebuddy.ai':{requestId:wakeId,userMessageId:wakeId,messageRequestId:wakeId,emitSyntheticUserPromptLive:true}};
    rpc('session:sendMessage',[sid,[{type:'text',text:prompt}],meta],0).then(()=>outgoing.delete(sid),error=>{operation.error=error.message;outgoing.delete(sid);});
    const deadline=Date.now()+8000;
    while(Date.now()<deadline){
      if(markers.get(sid)?.has(wakeId))return {accepted:true,receipt:wakeId};
      if(operation.error)throw Error(operation.error);
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    throw Error('Native submission receipt is uncertain; do not automatically replay');
  };
  const createWorker=async(workspace,sessionId,title)=>{
    const initialized=await rpc('workspace:initialize',[{cwd:workspace}]);
    if(!initialized?.success)throw Error(initialized?.error||'Native workspace initialization failed');
    const created=await rpc('session:create',[{cwd:workspace,sessionId,isPlayground:false}],45000);
    if(created?.sessionId!==sessionId||created?.cwd!==workspace)throw Error('Native session creation returned a different identity or workspace; do not replay');
    if(title)await rpc('session:rename',[sessionId,title]);
    return {sessionId:created.sessionId,workspace:created.cwd};
  };
  globalThis.__codexNativeQueueBridgeV2={revision:3,inspect,findWake,wakeIdle,createWorker,listModels,setModel,close:()=>mc.port1.close()};
  return true;
})()`;

interface CdpResponse { id?: number; error?: {message?: string}; result?: { result?: {value?: unknown}; exceptionDetails?: {text?: string;exception?: {description?: string}} } }

export interface NativeDesktopProcessControl {
  run(file: string, args: string[], timeoutMs: number): string;
  launch(executable: string, cdpPort: number): void;
  pause(milliseconds: number): Promise<void>;
}

const DEFAULT_PROCESS_CONTROL: NativeDesktopProcessControl = {
  run: (file,args,timeoutMs) => execFileSync(file,args,{encoding:"utf8",timeout:timeoutMs}),
  launch(executable,cdpPort) {
    // WorkBuddyCN on Windows only opens the DevTools port from the
    // --remote-debugging-port launch flag; the WORKBUDDY_REMOTE_DEBUGGING_PORT
    // environment variable alone does not enable it. Pass the flag explicitly
    // (and keep the env var for versions that read it).
    // A direct spawn lands on the caller's (hidden) desktop: the Electron app
    // starts but exits within ~10-80s with no visible window. Launching
    // through explorer.exe puts it on the interactive desktop (visible window,
    // stays alive). explorer.exe takes no arguments for the target, so build a
    // shortcut (.lnk) carrying the flag and open it via explorer. Fall back to
    // a direct spawn if the shortcut path fails.
    if (process.platform === "win32") {
      try {
        const dir = path.dirname(executable);
        const link = path.join(os.tmpdir(), "WorkBuddy-CDP.lnk");
        const q = (s: string) => "'" + String(s).replaceAll("'", "''") + "'";
        const ps = "$ws = New-Object -ComObject WScript.Shell; $lnk = $ws.CreateShortcut(" + q(link) + "); $lnk.TargetPath = " + q(executable) + "; $lnk.Arguments = " + q("--remote-debugging-port=" + cdpPort) + "; $lnk.WorkingDirectory = " + q(dir) + "; $lnk.Save(); Start-Process explorer.exe -ArgumentList " + q(link);
        execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", timeout: 15000, stdio: "ignore" });
        return;
      } catch { /* fall through to direct spawn */ }
    }
    const child=spawn(executable,["--remote-debugging-port=" + cdpPort],{detached:true,stdio:"ignore",env:{...process.env,WORKBUDDY_REMOTE_DEBUGGING_PORT:String(cdpPort)}});
    child.on("error",()=>undefined);child.unref();
  },
  pause: milliseconds => new Promise(resolve=>setTimeout(resolve,milliseconds)),
};

function noProcessMatch(error: unknown): boolean {
  const failure=error as {status?:number;stdout?:unknown};
  return failure?.status===1&&String(failure.stdout??"").trim()==="";
}

export class NativeDesktopRpcTrigger implements NativeDesktopTrigger {
  private socket?: WebSocket;
  private sequence = 0;
  private pending = new Map<number, {resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>}>();
  private connection?: Promise<void>;
  constructor(private readonly config: Config, readonly cdpPort: number, private readonly autoLaunch = true, private readonly processControl: NativeDesktopProcessControl = DEFAULT_PROCESS_CONTROL) {
    if (!Number.isInteger(cdpPort) || cdpPort < 1 || cdpPort > 65535) throw new Error("Invalid native desktop CDP port");
  }

  private portState(): "absent" | "native" | "foreign" | "unavailable" {
    if (process.platform === "win32") {
      let owner;
      try { owner = windowsPortOwner(this.cdpPort); } catch { return "unavailable"; }
      if (!owner) return "absent";
      const expected = path.basename(this.config.cliElectronPath).toLowerCase();
      return owner.image.toLowerCase() === expected ? "native" : "foreign";
    }
    let output:string;
    try {
      output = this.processControl.run("/usr/sbin/lsof", ["-nP", `-iTCP:${this.cdpPort}`, "-sTCP:LISTEN", "-Fp"], 3000);
    } catch(error) { return noProcessMatch(error)?"absent":"unavailable"; }
    const pids = [...output.matchAll(/^p(\d+)$/gm)].map(match => Number(match[1]));
    if(pids.length===0)return output.trim()===""?"absent":"unavailable";
    try {
      return pids.length === 1 && this.processControl.run("/bin/ps", ["-p", String(pids[0]), "-o", "comm="], 3000).trim() === path.resolve(this.config.cliElectronPath) ? "native" : "foreign";
    } catch {return "unavailable";}
  }

  private ownerIsNative(): boolean {
    return this.portState()==="native";
  }

  private nativePids(): number[] {
    const executable=path.resolve(this.config.cliElectronPath);
    if (process.platform === "win32") {
      const image = path.basename(this.config.cliElectronPath);
      return windowsProcessesByImage(image).flatMap((proc) => {
        const command = (proc.commandLine ?? "").trim();
        const exe = windowsCommandExe(command);
        const isApp = !!exe && path.resolve(exe).toLowerCase() === executable.toLowerCase();
        return isApp && !/--type=|--stdio|cli\/bin|sidecar-entry|daemon-app-server/.test(command) ? [proc.pid] : [];
      });
    }
    const output = this.processControl.run("/bin/ps", ["-axo", "pid=,command="], 3000);
    return output.split("\n").flatMap(line => {const match=line.trim().match(/^(\d+)\s+(.+)$/);const command=match?.[2]??"";return match && (command===executable||command.startsWith(executable+" --"))&&!/--type=|--stdio|cli\/bin|sidecar-entry|daemon-app-server/.test(command) ? [Number(match[1])] : [];});
  }

  private rootPidExists(pid:number): boolean {
    if (process.platform === "win32") return windowsProcessAlive(pid);
    try {return this.processControl.run("/bin/ps",["-p",String(pid),"-o","pid="],3000).trim()===String(pid);}
    catch(error){if(noProcessMatch(error))return false;throw error;}
  }

  private canEnablePortWithoutInterruptingWork(): boolean {
    let db:DatabaseSync|undefined;
    try {
      // Initial setup can be sent from a desktop without debugging enabled.
      // Wait for its configuration turn (and every other native task) to finish
      // before the one-time graceful restart needed for the startup setting.
      db=new DatabaseSync(path.join(this.config.workbuddyConfigDir,"workbuddy.db"),{readOnly:true});
      const rows=db.prepare("SELECT status FROM sessions WHERE deleted_at IS NULL").all();
      return rows.every(row=>['completed','failed','cancelled','idle','stopped','archived','terminated','error'].includes(String(row.status).trim().toLowerCase()));
    } catch {return false;} finally {db?.close();}
  }

  private async discover(): Promise<string> {
    const portState=this.portState();
    if(portState==="foreign"||portState==="unavailable")throw new Error("Registered local port is occupied by another process or its owner cannot be verified; WorkBuddy was left running");
    if (portState!=="native") {
      if (!this.autoLaunch) throw new Error("Native desktop is offline");
      const running=this.nativePids();
      if (running.length) {
        if(running.length!==1||!this.canEnablePortWithoutInterruptingWork())throw new Error("Waiting for native WorkBuddy tasks to finish before enabling its persistent local port");
        const rootPid=running[0]!;
        const current=this.nativePids();
        if(current.length!==1||current[0]!==rootPid||this.portState()!=="absent")throw new Error("Native WorkBuddy changed during setup; no restart was requested");
        // WorkBuddy's SIGTERM handler calls process.exit directly. The native
        // application quit event runs its ordinary before-quit teardown instead.
        if (process.platform === "win32") windowsQuitProcess(rootPid);
        else this.processControl.run("/usr/bin/osascript",["-e",'tell application id "com.tencent.workbuddy.mac" to quit'],15000);
        for(let retry=0;retry<40&&this.rootPidExists(rootPid);retry++)await this.processControl.pause(250);
        if(this.rootPidExists(rootPid))throw new Error("Native WorkBuddy did not finish its graceful setup restart");
        if(this.nativePids().length)throw new Error("Another WorkBuddy root appeared during setup; no replacement was launched");
      }
      if(this.portState()!=="absent")throw new Error("Registered local port changed during setup; no replacement was launched");
      if (!fs.statSync(this.config.cliElectronPath).isFile()) throw new Error("WorkBuddy desktop executable is missing");
      this.processControl.launch(this.config.cliElectronPath,this.cdpPort);
      for (let retry=0;retry<60&&!this.ownerIsNative();retry++) await this.processControl.pause(250);
      if (!this.ownerIsNative()) throw new Error("Native WorkBuddy local RPC port did not become available");
    }
    const response = await fetch(`http://127.0.0.1:${this.cdpPort}/json/list`, {signal:AbortSignal.timeout(4000)});
    const targets = await response.json() as Array<{type?:string;url?:string;webSocketDebuggerUrl?:string}>;
    // macOS: <App>.app/Contents/MacOS/Electron -> ../../Resources/app.asar.
    // Windows (WorkBuddyCN): versions\<semver>\WorkBuddy-app.exe -> resources\app.asar.
    const executableRoot = process.platform === "win32"
      ? path.join(path.dirname(this.config.cliElectronPath), "resources", "app.asar")
      : path.resolve(this.config.cliElectronPath,"../../Resources/app.asar");
    const asarUrlPrefix = process.platform === "win32"
      ? "file:///" + executableRoot.split(path.sep).join("/") + "/"
      : "file://" + executableRoot + "/";
    const target = targets.find(item => item.type === "page" && item.url?.startsWith(asarUrlPrefix) && !item.url.includes("splash") && item.webSocketDebuggerUrl);
    if (!target?.webSocketDebuggerUrl) throw new Error("WorkBuddy main renderer is not ready");
    const url = new URL(target.webSocketDebuggerUrl);
    if (!['127.0.0.1','localhost'].includes(url.hostname) || Number(url.port) !== this.cdpPort || url.protocol !== 'ws:') throw new Error("Native debugger target is not the registered loopback endpoint");
    return target.webSocketDebuggerUrl;
  }

  private async connect(): Promise<void> {
    if (this.socket?.readyState === WebSocket.OPEN) return;
    if (this.connection) return this.connection;
    const connecting = (async () => {
      const socket = new WebSocket(await this.discover()); this.socket = socket;
      socket.addEventListener("message", event => {
        let frame:CdpResponse;try{frame=JSON.parse(String(event.data)) as CdpResponse;}catch{return;}
        if (!frame.id) return;
        const request=this.pending.get(frame.id);if(!request)return;this.pending.delete(frame.id);clearTimeout(request.timer);
        const exception=frame.result?.exceptionDetails;
        if(frame.error||exception)request.reject(new Error(frame.error?.message??exception?.exception?.description??exception?.text??"Native RPC evaluation failed"));
        else request.resolve(frame.result?.result?.value);
      });
      socket.addEventListener("close", () => {if(this.socket===socket)this.socket=undefined;for(const request of this.pending.values()){clearTimeout(request.timer);request.reject(new Error("Native desktop disconnected; submission outcome may be uncertain"));}this.pending.clear();});
      await new Promise<void>((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error("Native CDP connection timed out")),5000);socket.addEventListener("open",()=>{clearTimeout(timer);resolve();},{once:true});socket.addEventListener("error",()=>{clearTimeout(timer);reject(new Error("Native CDP connection failed"));},{once:true});});
      await this.evaluateConnected(RENDERER_BRIDGE);
    })();
    this.connection=connecting;
    try { await connecting; } finally { if(this.connection===connecting)this.connection=undefined; }
  }

  private evaluateConnected(expression: string, timeoutMs = 22000): Promise<unknown> {
    const socket=this.socket;if(socket?.readyState!==WebSocket.OPEN)return Promise.reject(new Error("Native desktop socket is closed"));
    const id=++this.sequence;
    return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error("Native evaluation timed out; never replay an uncertain submission"));},timeoutMs);this.pending.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method:"Runtime.evaluate",params:{expression,awaitPromise:true,returnByValue:true}}));});
  }

  private async call(method: "inspect"|"findWake"|"wakeIdle"|"listModels"|"setModel", args: Array<string|undefined>): Promise<unknown> {
    await this.connect();
    return this.evaluateConnected(`globalThis.__codexNativeQueueBridgeV2.${method}(...${JSON.stringify(args)})`,90000);
  }
  async listModels(sessionId?: string): Promise<{models:Array<{id:string;name:string}>;currentModel?:string;sessionId?:string}> {
    return await this.call("listModels",[sessionId]) as Awaited<ReturnType<NativeDesktopRpcTrigger["listModels"]>>;
  }
  async setModel(sessionId: string, model: string): Promise<{sessionId:string;model:string}> {
    return await this.call("setModel",[sessionId,model]) as {sessionId:string;model:string};
  }
  async createWorker(workspace: string, sessionId: string, title?: string): Promise<{sessionId: string; workspace: string}> {
    if(!path.isAbsolute(workspace)||!fs.statSync(workspace).isDirectory())throw new Error("workspace must be an existing absolute directory");
    if(!/^[a-f0-9-]{36}$/.test(sessionId))throw new Error("A reserved native session UUID is required");
    await this.connect();
    return await this.evaluateConnected(`globalThis.__codexNativeQueueBridgeV2.createWorker(...${JSON.stringify([workspace,sessionId,title])})`,55000) as {sessionId:string;workspace:string};
  }
  async inspect(sessionId: string): ReturnType<NativeDesktopTrigger["inspect"]> {
    try { return await this.call("inspect",[sessionId]) as Awaited<ReturnType<NativeDesktopTrigger["inspect"]>>; }
    catch(error){return {state:"offline",reason:error instanceof Error?error.message:String(error)};}
  }
  async findWake(sessionId: string, wakeId: string): Promise<boolean> {return await this.call("findWake",[sessionId,wakeId])===true;}
  async wakeIdle(sessionId: string, wakeId: string, prompt: string, model?: string): ReturnType<NativeDesktopTrigger["wakeIdle"]> {
    if(!/^wake-run-[a-f0-9-]{36}$/.test(wakeId)||!prompt.startsWith(`[CODEX_QUEUE_WAKE ${wakeId}]`))throw new Error("Wake identity must match its queue marker");
    return await this.call("wakeIdle",[sessionId,wakeId,prompt,model]) as Awaited<ReturnType<NativeDesktopTrigger["wakeIdle"]>>;
  }
  close(): void { this.socket?.close();this.socket=undefined; }
}

export function createNativeDesktopTrigger(config: Config, options: {cdpPort:number}): NativeDesktopRpcTrigger {
  return new NativeDesktopRpcTrigger(config,options.cdpPort);
}
