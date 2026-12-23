import assert from 'node:assert/strict';
import test from 'node:test';
import { suite, type SuiteEnv } from '../worker/suite';

const origin = 'https://jeopardy.ailab-452.workers.dev';
const request = (model: string, cookie?: string) => new Request(`${origin}/api/ai/chat`, {
  method:'POST', headers:{origin,'content-type':'application/json',...(cookie ? {cookie} : {})},
  body:JSON.stringify({model,messages:[{role:'user',content:'Test prompt'}]}),
});

test('anonymous users cannot use included inference for any provider', async () => {
  let calls = 0;
  const env = { PUBLIC_ORIGIN:origin, APP_ID:'jeopardy', GATEWAY:{fetch:async()=>{calls++;return Response.json({});}} } as unknown as SuiteEnv;
  for (const model of ['@cf/moonshotai/kimi-k2.6','deepseek/deepseek-v4-flash']) {
    const response = await suite(request(model), env, async()=>Response.json({}));
    assert.equal(response.status,401);
  }
  assert.equal(calls,0);
});

test('signed-in requests keep their selected model and use verified CUNY gateway identity', async () => {
  let calls = 0;
  const model = '@cf/zai-org/glm-5.3-flash';
  const env = {
    PUBLIC_ORIGIN:origin, APP_ID:'jeopardy',
    IDENTITY:{identities:async()=>({ok:true,appJwt:'app-test',gatewayJwt:'gateway-test',workspaceJwt:null})},
    REQUEST_LIMIT:{limit:async()=>({success:true})},
    GATEWAY:{fetch:async(r:Request)=>{
      if(new URL(r.url).pathname==='/v1/catalog')return Response.json({data:[{id:'glm-5.3-flash',provider:'workers-ai',status:'active',capabilities:['text-generation']}]});
      calls++;
      assert.equal(r.headers.get('authorization'),'Bearer gateway-test');
      assert.equal((await r.json() as {model:string}).model,'glm-5.3-flash');
      return Response.json({model,choices:[]});
    }},
  } as unknown as SuiteEnv;
  const response = await suite(request(model,'__Host-jeopardy-session=test-session'),env,async()=>Response.json({}));
  assert.equal(response.status,200);
  assert.equal(calls,1);
});

test('expired sign-in never falls back to guest inference', async () => {
  const env = {PUBLIC_ORIGIN:origin,APP_ID:'jeopardy',IDENTITY:{identities:async()=>({ok:false,status:401})}} as unknown as SuiteEnv;
  const response = await suite(request('deepseek/deepseek-v4-flash','__Host-jeopardy-session=expired'),env,async()=>Response.json({}));
  assert.equal(response.status,401);
});

test('signed-in generation uses the player\'s own allowance even when a server key is set', async () => {
  const env = {
    PUBLIC_ORIGIN:origin, APP_ID:'jeopardy', CAIL_GATEWAY_KEY:'server-only-fixture',
    IDENTITY:{identities:async()=>({ok:true,appJwt:'owner-app',gatewayJwt:'user-inference',workspaceJwt:null})},
    REQUEST_LIMIT:{limit:async()=>({success:true})},
    GATEWAY:{fetch:async(r:Request)=>{
      if(new URL(r.url).pathname==='/v1/catalog')return Response.json({data:[{id:'glm-5.3-flash',provider:'workers-ai',capabilities:['text-generation']}]});
      assert.equal(r.headers.get('authorization'),'Bearer user-inference');
      return Response.json({choices:[{message:{content:'generated'}}]});
    }},
    WORK_ACCOUNTS:{fetch:async(r:Request)=>{
      assert.equal(r.headers.get('x-cail-identity-jwt'),'owner-app');
      assert.equal(r.headers.get('authorization'),null);
      return Response.json({saved:true});
    }},
  } as unknown as SuiteEnv;
  const generated=await suite(request('glm-5.3-flash','__Host-jeopardy-session=valid'),env,async()=>Response.json({}));
  assert.equal(generated.status,200);
  assert.ok(!(await generated.text()).includes(env.CAIL_GATEWAY_KEY!));
  const saved=await suite(new Request(origin+'/api/work/entries',{headers:{cookie:'__Host-jeopardy-session=valid'}}),env,async()=>Response.json({}));
  assert.equal(saved.status,200);
  const unsigned=await suite(request('glm-5.3-flash'),env,async()=>Response.json({}));
  assert.equal(unsigned.status,401);
});

test('a model timeout is reported as 504, so the page never treats it as a retryable 503', async () => {
  let calls = 0;
  const env = {
    PUBLIC_ORIGIN:origin, APP_ID:'jeopardy',
    IDENTITY:{identities:async()=>({ok:true,appJwt:'app-test',gatewayJwt:'gateway-test',workspaceJwt:null})},
    REQUEST_LIMIT:{limit:async()=>({success:true})},
    GATEWAY:{fetch:async(r:Request)=>{
      if(new URL(r.url).pathname==='/v1/catalog')return Response.json({data:[{id:'glm-5.3-flash',provider:'workers-ai',status:'active',capabilities:['text-generation']}]});
      calls++;
      throw Object.assign(new Error('The operation timed out'),{name:'TimeoutError'});
    }},
  } as unknown as SuiteEnv;
  const response = await suite(request('@cf/zai-org/glm-5.3-flash','__Host-jeopardy-session=test-session'),env,async()=>Response.json({}));
  assert.equal(response.status,504);
  assert.equal(calls,1,'the Worker itself makes one attempt');
});

test('a refused player route retries once with the fallback key, but a spent allowance does not', async () => {
  const seen:string[] = [];
  let reply = 401;
  const env = {
    PUBLIC_ORIGIN:origin, APP_ID:'jeopardy', CAIL_FALLBACK_KEY:'fallback-fixture',
    IDENTITY:{identities:async()=>({ok:true,appJwt:'app-test',gatewayJwt:'gateway-test',workspaceJwt:null})},
    REQUEST_LIMIT:{limit:async()=>({success:true})},
    GATEWAY:{fetch:async(r:Request)=>{
      if(new URL(r.url).pathname==='/v1/catalog')return Response.json({data:[{id:'glm-5.3-flash',provider:'workers-ai',status:'active',capabilities:['text-generation']}]});
      const auth = r.headers.get('authorization')!;
      seen.push(auth);
      if(auth==='Bearer gateway-test')return Response.json({error:{code:'refused'}},{status:reply});
      return Response.json({choices:[{message:{content:'generated'}}]});
    }},
  } as unknown as SuiteEnv;
  const rescued = await suite(request('glm-5.3-flash','__Host-jeopardy-session=valid'),env,async()=>Response.json({}));
  assert.equal(rescued.status,200);
  assert.deepEqual(seen,['Bearer gateway-test','Bearer fallback-fixture']);
  assert.ok(!(await rescued.text()).includes('fallback-fixture'));
  seen.length = 0; reply = 429;
  const spent = await suite(request('glm-5.3-flash','__Host-jeopardy-session=valid'),env,async()=>Response.json({}));
  assert.equal(spent.status,429);
  assert.equal((await spent.json() as {error:{code:string}}).error.code,'model_busy');
  assert.deepEqual(seen,['Bearer gateway-test']);
});
