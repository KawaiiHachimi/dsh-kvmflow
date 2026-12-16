// Script the public agent lifecycle without a model, hardware or persistent session.
export function recordingAgent(script) {
  const trace={inputs:[],screens:[],scopes:[],guarded:[],routes:[],canceled:0,disposed:0,steered:0};
  const agents={
    async createFromData(data,{setup,mode,agentOptions}) {
      trace.routes.push(agentOptions);
      if(mode!=='create'||!data.isEmpty)throw new Error('Expected fresh in-memory session data');
      const events={},abort=new AbortController();
      const idle=Promise.withResolvers();
      let tool,guard,host,started=false;
      const scope={
        tools:{
          restrict(filter){trace.allow=filter.allow;},
          guard(fn){guard=fn;},
          register(def){tool=def;},
          get(name){return name===tool.name?tool:undefined;},
          setHosts(registry){
            host=registry;
            registry.include({
              get:name=>name===tool.name?tool:{name:'cua_run_code'},
              getAll:()=>[tool,{name:'cua_run_code'}],
            });
          },
          getAll:agent=>host.getAll(agent),
        },
        systemPrompt:{section(opts){trace.section=opts;},suppressRuntimeContext(){trace.scoped=true;}},
        on:(event,fn)=>{events[event]=fn;},
      };
      const agent={
        id:data.header.id,
        whenIdle:()=>idle.promise,
        cancel(){trace.canceled++;abort.abort();idle.resolve();},
        followup(value){started=true;void run(value).catch(error=>events['agent/error']({error}));},
        steer(value){trace.steered++;agent.followup(value);},
      };
      const frame=f=>events['agent/assistant-stream']({agent,frame:f});
      async function run(input){
        if(abort.signal.aborted)return;
        trace.scopes.push(scope.tools.getAll(agent).map(x=>x.name));
        const status=await events['agent/pre-step']({agent},async()=>({kind:'enter'}));
        if(status.kind!=='enter')return;
        trace.inputs.push(input.content[0].text);
        if(input.content[1])trace.screens.push(input.content[1].type);
        const plan=await script.shift();
        if(abort.signal.aborted)return;
        const calls=plan===null?[]:Array.isArray(plan)?plan:[plan];
        frame({type:'start'});
        for(const action of calls)frame({type:'chunk',chunk:{type:'block-end',block:{type:'tool-call',name:tool.name,arguments:JSON.stringify(action)}}});
        frame({type:'chunk',chunk:{type:'usage',usage:{inputTokens:3,outputTokens:2,cacheReadTokens:2}}});
        frame({type:'chunk',chunk:{type:'finish',reason:{kind:calls.length?'tool-calls':'stop'}}});
        frame({type:'end',outcome:{kind:'committed'}});
        if(!calls.length){
          const before=trace.steered;
          events['agent/turn-stopping']({agent});
          if(before===trace.steered)idle.resolve();
          return;
        }
        trace.guarded.push(!!guard({agent,name:'cua_run_code'}));
        if(guard({agent,name:tool.name})||abort.signal.aborted)return;
        const result=await tool.execute(plan,{agent,signal:abort.signal});
        if(!abort.signal.aborted)await run({content:tool.output.render(plan,result)});
      }
      await setup(scope,agent);
      return {agent,dispose:async()=>{trace.disposed++;if(started)await idle.promise;}};
    },
  };
  return { trace,services:{agents,sessionData:{},tools:{restrict(){},guard(){},setHosts(){}}} };
}
