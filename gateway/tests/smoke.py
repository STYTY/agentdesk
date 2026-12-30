"""Offline contract test. Runs a temporary gateway and optional AgentDesk headless process."""
import contextlib, http.server, json, os, pathlib, secrets, shutil, socket, subprocess, sys, tempfile, threading, time
from urllib.request import Request, build_opener, ProxyHandler
from urllib.error import HTTPError, URLError

ROOT = pathlib.Path(__file__).resolve().parents[1]
if sys.argv[1:] == ['--agent']:
    assert 'GATEWAY_CLIENT_TOKEN' not in os.environ
    for line in sys.stdin:
        m = json.loads(line)
        if 'method' not in m:
            assert m['result']['outcome']['outcome'] == 'cancelled'
            print(json.dumps(dict(jsonrpc='2.0', id=3, result={'stopReason':'end_turn'})), flush=True)
            continue
        if m['method']=='session/prompt':
            print(json.dumps(dict(jsonrpc='2.0',method='session/request_permission',id=99,params={})),flush=True)
            print(json.dumps(dict(jsonrpc='2.0',method='session/update',params={'sessionId':'s','update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'ACP OK'}}})),flush=True)
            continue
        print(json.dumps(dict(jsonrpc='2.0',id=m['id'],result={'protocolVersion':1,'sessionId':'s'})),flush=True)
    sys.exit()

def port():
    with socket.socket() as s:
        s.bind(('127.0.0.1',0))
        return s.getsockname()[1]

answer = '{"hypothesis":"Gateway 测试：核查超时","evidence":[1]}'
class Mock(http.server.BaseHTTPRequestHandler):
    def log_message(self,*args): pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        assert not self.headers.get('Authorization')
        path = self.path
        if path.startswith('/bad/'):
            self.send_error(503)
            return
        self.send_response(200)
        self.end_headers()
        def send(s):
            data=s.encode()
            for i in range(0,len(data),7):
                self.wfile.write(data[i:i+7])
        def event(v):
            send('data: '+json.dumps(v,ensure_ascii=False)+'\r\n\r\n')
        if path=='/api/chat':
            send(json.dumps({'message':{'content':answer},'done':True}))
        elif path=='/v1/messages':
            assert self.headers['anthropic-version']
            event(dict(type='content_block_delta',delta={'text':answer}))
            event(dict(type='message_stop'))
        elif path=='/responses':
            event(dict(type='response.output_text.delta',delta=answer))
            event(dict(type='response.completed'))
        elif path=='/private':
            assert body['input']['question']=='你好'
            send(json.dumps({'ok':True,'data':{'text':answer}}))
        elif path in ['/v1/chat/completions','/broken/chat/completions']:
            assert body['model']=='deployed'
            if body['stream']:
                event({'choices':[{'delta':{'content':answer}}]})
                if not path.startswith('/broken'):
                    send('data: [DONE]\n\n')
            else:
                send(json.dumps({'choices':[{'message':{'content':answer}}]}))
        else:
            raise AssertionError(path)

@contextlib.contextmanager
def child(cmd,env,cwd):
    proc=subprocess.Popen(cmd,env=env,cwd=cwd,stdout=subprocess.DEVNULL)
    try: yield proc
    finally:
        proc.terminate()
        proc.wait(timeout=8)

def wait(proc,func):
    for _ in range(150):
        assert proc.poll() is None,proc.returncode
        try:
            x=func()
            if x:return x
        except URLError:pass
        time.sleep(.1)
    raise AssertionError('timeout')

opener=build_opener(ProxyHandler({}))
def request(url,data=None,auth=None):
    h={'Authorization':'Bearer '+auth} if auth else {}
    if data is not None and not isinstance(data,bytes):
        h['Content-Type']='application/json'
        data=json.dumps(data).encode()
    return opener.open(Request(url,data,headers=h),timeout=8)

def fail(url,status,data=None):
    try:request(url,data,token if data else None)
    except HTTPError as err:
        assert err.code==status,err.read()
        return
    raise AssertionError('expected failure')

def desk(binary,baseenv,directory):
    ws=directory/'workspace'
    ws.mkdir()
    shutil.copytree(ROOT.parent/'skills',directory/'skills')
    shutil.copyfile(ROOT.parent/'profiles/default/profile.json',ws/'profile.json')
    exe=directory/binary.name
    shutil.copyfile(binary,exe)
    n=port()
    env=dict(baseenv,AGENTDESK_TEST_PORT=str(n),AGENTDESK_WORKSPACE=str(ws),AGENTDESK_SKILLS_DIR=str(directory/'skills'),AGENTDESK_GATEWAY_MODEL='chat',AGENTDESK_GATEWAY_EXE=str(gw))
    url=f'http://127.0.0.1:{n}/api/'
    def api(route,data=None):return json.load(request(url+route,data))
    with child([exe,'--headless'],env,directory) as proc:
        assert pathlib.Path(wait(proc,lambda:api('config'))['workspace'])==ws
        api('config',dict(agentMode='gateway',historyMode='off',triageMode='off',fastPath=False))
        assert api('agent')['mode']=='gateway'
        name=api('manual/file?name=debug.log',b'2026-01-01 12:00:00 DEBUG device=A17 req=77 ERROR timeout\n')['name']
        job=api('manual',dict(text='device=A17',files=[name]))['id']
        def completed():
            d=api('jobs/'+job)
            return d if d['job']['state'] in ['done','failed','blocked'] else None
        d=wait(proc,completed)
        assert 'Gateway 测试' in str(d['job']['report'].get('agent')),str(d['events'])[-1800:]
        print('PASS AgentDesk -> ACP -> Gateway -> mock HTTP -> cited report')

gw=pathlib.Path(sys.argv[1]).resolve()
token=secrets.token_hex(24)
server=http.server.ThreadingHTTPServer(('127.0.0.1',0),Mock)
threading.Thread(target=server.serve_forever,daemon=True).start()
with tempfile.TemporaryDirectory() as tmp:
    wd=pathlib.Path(tmp)
    n=port()
    env=dict(os.environ,GATEWAY_CLIENT_TOKEN=token,AGENTDESK_GATEWAY_PORT=str(n),AGENTDESK_GATEWAY_STREAM='1',AGENTDESK_GATEWAY_POLICY='local')
    upstream='http://127.0.0.1:'+str(server.server_port)
    cfg=(ROOT/'gateway.toml').read_text().replace('8317',str(n))
    for name,proto,path in [('chat','openai-chat','/v1'),('resp','openai-responses',''),('claude','anthropic-messages',''),('local','ollama-native',''),('private','custom-http',''),('bad','openai-chat','/bad'),('broken','openai-chat','/broken')]:
        cfg+=f'''
[[channels]]
id="{name}"
provider_id="test"
trust="local"
enabled=true
protocol="{proto}"
[channels.auth]
type="none"
[channels.connection]
base_url="{upstream}{path}"
'''
        if name=='private':
            cfg+='''
path="/private"
[channels.request.fields]
"input.question"="$.input.last_user_text"
[channels.response]
format="json"
success_path="$.ok"
success_value=true
text_path="$.data.text"
'''
        cfg+=f'''
[[channels.deployments]]
id="model"
upstream_model="deployed"
[[routes]]
alias="{name}"
strategy="priority"
mode="inference"
targets=["{name}/model"]
'''
    cfg+=f'''
[[routes]]
alias="fallback"
strategy="priority"
mode="inference"
targets=["bad/model","chat/model"]
[[channels]]
id="agent"
provider_id="test"
protocol="acp-stdio"
trust="local"
enabled=true
[channels.process]
command={json.dumps(sys.executable)}
args=[{json.dumps(str(pathlib.Path(__file__).resolve()))},"--agent"]
environment_mode="allowlist"
[[channels.deployments]]
id="main"
agent_default=true
[[routes]]
alias="external"
strategy="priority"
mode="external-agent"
targets=["agent/main"]
'''
    (wd/'gateway.toml').write_text(cfg)
    base=f'http://127.0.0.1:{n}'
    url=base+'/v1/chat/completions'
    subprocess.run([gw,'doctor'],cwd=wd,env=env,check=True)
    with child([gw,'serve'],env,wd) as proc:
        wait(proc,lambda:json.load(request(base+'/v1/models',auth=token)))
        fail(base+'/v1/models',401)
        assert json.load(request(base+'/admin/health',auth=token))['active']==0
        body=dict(messages=[dict(role='user',content='你好')],model='chat')
        dry=json.load(request(base+'/admin/routes/explain',dict(body,model='fallback'),token))
        assert dry['eligible']==['bad/model','chat/model']
        assert all(c['calls']==0 for c in json.load(request(base+'/admin/health',auth=token))['channels'])
        fail(url,422,dict(body,tools=[{}]))
        fail(url,422,dict(body,model='private',stream=True))
        fail(url,400,dict(body,data_policy='invalid'))
        fail(url,403,dict(body,data_policy='external'))
        for name in ('chat','resp','claude','local','fallback','broken','external'):
            data=request(url,dict(body,model=name,stream=True),token).read().decode()
            if name=='broken':
                assert 'stream_incomplete' in data and '[DONE]' not in data,data
            else:
                assert '[DONE]' in data and ('ACP OK' if name=='external' else 'Gateway 测试') in data,data
            print('PASS',name)
        for _ in range(3):
            assert json.load(request(url,dict(body,model='fallback'),token))['choices'][0]['message']['content']==answer
        bad=next(c for c in json.load(request(base+'/admin/health',auth=token))['channels'] if c['channel']=='bad')
        assert bad['open'] and bad['calls']==3
        print('PASS dry run and circuit breaker')
        for name in ('chat','private'):
            assert json.load(request(url,dict(body,model=name),token))['choices'][0]['message']['content']==answer
        stream=request(url,dict(body,model='diagnosis-fast',stream=True),token)
        rid=stream.headers['x-run-id']
        assert json.load(request(base+'/api/runs/'+rid+'/cancel',{},token))['active']
        assert b'cancelled' in stream.read()
        print('PASS auth, capability rejection, nonstream, custom mapping, cancel')
        # Exercise the non-streaming enterprise adapter through the ACP bridge.
        acp_env=dict(env, AGENTDESK_GATEWAY_MODEL="private",AGENTDESK_GATEWAY_STREAM="0")
        frames=[dict(jsonrpc="2.0",id=1,method="initialize",params={"protocolVersion":1}),
                dict(jsonrpc="2.0",id=2,method="session/new",params={"mcpServers":[]})]
        with subprocess.Popen([gw,"acp"],cwd=wd,env=acp_env,stdin=subprocess.PIPE,stdout=subprocess.PIPE) as bridge:
            timer=threading.Timer(10,bridge.kill)
            timer.start()
            try:
                for frame in frames:
                    bridge.stdin.write((json.dumps(frame)+chr(10)).encode())
                    bridge.stdin.flush()
                    result=json.loads(bridge.stdout.readline())["result"]
                prompt=dict(sessionId=result["sessionId"],prompt=[dict(type="text",text="你好")])
                frame=dict(jsonrpc="2.0",id=3,method="session/prompt",params=prompt)
                bridge.stdin.write((json.dumps(frame)+chr(10)).encode())
                bridge.stdin.flush()
                assert json.loads(bridge.stdout.readline())["params"]["update"]["content"]["text"]==answer
                assert json.loads(bridge.stdout.readline())["result"]["stopReason"]=="end_turn"
                print("PASS ACP -> custom nonstream")
            finally:
                timer.cancel()
                bridge.terminate()
        if len(sys.argv)>2:desk(pathlib.Path(sys.argv[2]).resolve(),env,wd)
server.shutdown()
