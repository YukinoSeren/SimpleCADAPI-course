"""Negative checks. No project code, CLI clients or internet. Requires a disposable test deployment."""
import sys,os,json,subprocess,threading,time,unittest
from pathlib import Path
from unittest.mock import patch
from types import SimpleNamespace
from uuid import uuid4
T=Path(__file__).resolve().parents[1]
assert __debug__ and Path.cwd()==T==T.resolve()
from simplecadapi.editor.ai_edit import bridge_agent,agent_cli as cli,agent_intent as intent,provider,gateway
from simplecadapi.editor.ai_edit.agent_session import Suggestions,Conflict
import simplecadapi.scene.render_mesh as mesh
TARGET=dict(definitionId='piece',occurrenceKey='one',entryMm=[0,0,14],axis=[0,0,-1],diameterMm=6.,depthMm=7.)
BOUNDS=([-20.,-12.,0.],[20.,12.,14.])
TEXT='把这个孔直径改成 8 毫米，深度和其他孔都不变'
GOOD=dict(status='proposed',operation='setDiameter',value=8,unit='mm',scope='selected',text='')
PAGE=('a'*32,'b'*32)
def packet(text=TEXT,engine='codex'):
    return dict(engine=engine,head={'versionId':'V0'},pick={'bindingId':'a'},text=text,requestId=uuid4().hex,conversation=None)
def token(s):
    if not isinstance(s,str) or len(s)!=32: raise Conflict('bad id')
    return s
def run_fake(program):
    return subprocess.Popen([sys.executable,'-BSI','-c',program],
                env={'SystemRoot':os.environ['SystemRoot']},creationflags=subprocess.CREATE_NO_WINDOW,
                stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL)
class TestAssist(unittest.TestCase):
    def setUp(self):
        self.stop=threading.Event()
        self.engine=cli.OfflineAgent('codex')
        self.data=provider.payload([(TEXT,TARGET,False)],[])
        self.s=Suggestions()
        ns=SimpleNamespace
        self.service=ns(lock=threading.RLock(),native_lock=threading.Lock(),writes={},
            official=ns(scene=ns(nodes=[ns(definition_id='piece')])),
            binding=ns(occurrences={'one':ns(body=None)}),_hole_index=[TARGET],
            history=ns(read=lambda:{}),_pick=lambda body:dict(TARGET))
    def call(self,body,page=PAGE,route='assist'):
        with patch.object(mesh,'solid_asset_bounds',return_value=BOUNDS):
            return self.s.request(self.service,route,body,page,token)
    def test_offline_argv(self):
        for engine in cli.LABELS:
            raw=GOOD if engine=='codex' else dict(type='result',subtype='success',is_error=False,structured_output=GOOD)
            with patch.object(cli.subprocess,'Popen') as start, patch.object(cli,'bounded',return_value=json.dumps(raw).encode()) as wire:
                a=cli.OfflineAgent(engine).suggest([(TEXT,TARGET,False)],[],self.stop,[])
                args,kwargs=start.call_args
                argv=args[0]
                self.assertEqual(argv[:6],[sys.executable,'-BSI','-X','utf8',str(cli.SIM),engine])
                self.assertNotIn(TEXT,' '.join(argv));self.assertFalse(kwargs['shell'])
                self.assertEqual(list(kwargs['env']),['SystemRoot'])
                payload=json.loads(wire.call_args.args[1])
                self.assertEqual(payload['input'],self.data)
                self.assertEqual(set(self.data['selected'][0]),{'target','diameterMm','depthMm','shared','text'})
                self.assertIs(a['executable'],False)
    def test_real_gate_absent(self):
        with patch.object(cli.subprocess,'Popen') as call:
            for engine in ('auto','real','codex.exe','claude -p','../cli',''):
                with self.assertRaises(gateway.Failure):
                    cli.exchange(engine,b'{}',self.stop)
            with self.assertRaises(gateway.Failure):
                gateway.interpret([],[],self.stop,[])
            call.assert_not_called()
    def test_digest_changed_stops(self):
        with patch.object(cli.json,'loads',return_value={}),patch.object(cli.subprocess,'Popen') as start:
            with self.assertRaises(gateway.Failure):cli.exchange('codex',b'{}',self.stop)
            start.assert_not_called()
    def test_wrong_cli_envelope(self):
        for body in (b'{}',b'{',b'{"a":1,"a":2}',b'{"a":NaN}',b'{}'*34000,b'{"status":"proposed"}',
            json.dumps(dict(GOOD,apply=True)).encode(),json.dumps(dict(GOOD,scope='all')).encode(),
            json.dumps(dict(GOOD,operation='delete')).encode(),json.dumps(dict(GOOD,value=True)).encode(),
            json.dumps(dict(GOOD,text='send')).encode(),json.dumps(dict(GOOD,status='advice')).encode()):
            for engine in cli.LABELS:
                with self.subTest(length=len(body),engine=engine):
                    with self.assertRaises(ValueError):cli.unpack(engine,body,self.data)
        for extra in ({'is_error':True},{'subtype':'error'},{'tools':['x']},{'type':'system'}):
            obj=dict(type='result',subtype='success',is_error=False,structured_output=GOOD)
            obj.update(extra)
            with self.assertRaises(ValueError):cli.unpack('claude',json.dumps(obj).encode(),self.data)
    def test_misleading_proposals(self):
        for fake in (dict(value=9),dict(operation='setDepth'),dict(operation='setThickness',scope='plate')):
            answer=cli.unpack('codex',json.dumps(dict(GOOD,**fake)).encode(),self.data)
            result=intent.render(answer,self.data,TARGET,BOUNDS)
            self.assertEqual(result['status'],'clarify')
            self.assertIsNone(result['draft'])
    def test_fails_physical_bound(self):
        for engine in cli.LABELS:
            for text in ['孔深改成900毫米','孔深改成14毫米','孔径改成35毫米','板厚改成6毫米，底面不变']:
                result=cli.OfflineAgent(engine).suggest([(text,TARGET,False)],[],self.stop,[],
                          validate=lambda a,d:intent.render(a,d,TARGET,BOUNDS))
                self.assertNotEqual(result['status'],'proposed')
                self.assertIsNone(result['draft'])
    def test_no_duplicate_retry(self):
        with patch.object(cli,'exchange',side_effect=gateway.Failure('unknown')) as sent:
            events=[]
            for i in range(2):
                with self.assertRaises(gateway.Failure):self.engine.suggest([(TEXT,TARGET,False)],[],self.stop,events)
            self.assertEqual(sent.call_count,1)
    def test_timeout_no_output_crash_flood(self):
        for mode in ['import time; time.sleep(5)','pass','raise SystemExit(2)','import sys; sys.stdout.write("x"*1000000)']:
            with run_fake(mode) as proc:
                with self.assertRaises(gateway.Failure):cli.bounded(proc,b'{}',self.stop,.7 if 'sleep' in mode else 3)
                self.assertIsNotNone(proc.poll())
    def test_cancel_stalled(self):
        with run_fake('import time; time.sleep(8)') as proc:
            t=threading.Timer(.15,self.stop.set)
            t.start()
            with self.assertRaisesRegex(gateway.Failure,'cancelled'):cli.bounded(proc,b'x'*10000,self.stop,2)
            t.join()
            self.assertIsNotNone(proc.poll())
    def test_retract_owner(self):
        body=packet()
        self.call({'requestId':body['requestId']},route='assist/cancel')
        with self.assertRaises(Conflict):self.call(body)
        with patch.object(bridge_agent,'exchange',return_value=json.dumps(GOOD).encode()):
            self.assertEqual(self.call(body,('c'*32,PAGE[1]))['status'],'proposed')
    def test_stale_during_dispatch(self):
        def delayed(*args):
            self.service._pick=lambda b:dict(TARGET,depthMm=9)
            return json.dumps(GOOD).encode()
        with patch.object(bridge_agent,'exchange',side_effect=delayed):
            with self.assertRaises(Conflict):self.call(packet())
        self.assertFalse(self.s.active or self.s.threads)
    def test_abort_after_read(self):
        body=packet()
        def late(*args):
            self.s.cancel(body['requestId'],PAGE)
            return json.dumps(GOOD).encode()
        with patch.object(bridge_agent,'exchange',side_effect=late):
            with self.assertRaises(Conflict):self.call(body)
        self.assertFalse(self.s.threads or self.s.active)
    def test_early_invalid_inputs(self):
        with patch.object(bridge_agent,'exchange') as send:
            for value in ['C:/scratch/part.py','../part','%2Ffoo','a\u0000','\\server','a'*301]:
                with self.assertRaises(ValueError):self.call(packet(value))
            send.assert_not_called()
    def test_no_resend_expired_conversation(self):
        with patch.object(bridge_agent,'exchange',return_value=json.dumps(GOOD).encode()) as send:
            first=self.call(packet())
            with patch('simplecadapi.editor.ai_edit.agent_session.time.monotonic',return_value=time.monotonic()+910):
                with self.assertRaises(Conflict):self.call(dict(packet(),conversation=first['conversation']))
            self.assertEqual(send.call_count,1)

if __name__=='__main__':unittest.main(verbosity=2)
