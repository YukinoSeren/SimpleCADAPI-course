"""Use synthetic picks only for the journal boundary. Browser tests cover native targets."""
import unittest
from copy import deepcopy
from contextlib import contextmanager
from types import SimpleNamespace

from simplecadapi.editor.ai_edit import board, batch_store as store, service
from simplecadapi.editor.ai_edit.contract import digest
from simplecadapi.editor.ai_edit.studio import Conflict, BOARD


TEXT = '直径改到 7 mm，孔深不变，只改这个孔'
HEAD = {'versionId':'V0','headGeneration':0,'manifestDigest':'d'}
KEY = digest('user')


class Stub:
    def __init__(self):
        self.binding=SimpleNamespace(binding_id='original')
        self.state={'versions':{}}
        self.history=self
        self.jobs={}

    def current(self):return HEAD

    @contextmanager
    def board_lock(self,head,save=False):
        candidate=deepcopy(self.state)
        yield candidate
        if save:self.state=candidate

    def _pick(self,body):
        p=body['pick']
        n=int(p['topologyToken'].split('_')[1])
        return dict(**p,definitionId='part',wallToken='face_'+str(n),entryMm=[n*20,0,12],
                    bottomMm=[n*20,0,0],blind=True,diameterMm=5,depthMm=12)


def at(n):
    return dict(bindingId='original',occurrenceKey='o',definitionBindingKey='def',kind='edge',
                topologyToken='edge_'+str(n),sceneGeneration=1,poseRevision=0,localPointMm=[n*20,2.5,12])


class Storage(unittest.TestCase):
    def setUp(self):
        self.s=Stub()
        self.initial=dict(head=HEAD,revision=0,action=dict(op='addMany',picks=[at(1),at(2)],text=TEXT))
        self.first=store.edit(self.s,KEY,self.initial)
        self.submit=dict(head=HEAD,revision=1,key='3'*32)
        self.batch=store.freeze(self.s,KEY,self.submit)

    def test_missing_header_or_wrong_board(self):
        token=BOARD.set('1'*32)
        self.addCleanup(BOARD.reset,token)
        sig=service.signature_for('batches/submit',self.submit)
        BOARD.set('2'*32)
        self.assertNotEqual(sig,service.signature_for('batches/submit',self.submit))
        self.assertFalse(store.view(self.s,digest('other'))['items'])
        BOARD.set('')
        with self.assertRaises(Conflict):service.signature_for('batches/submit',self.submit)

    def test_stale_state_and_strict_head(self):
        for item in (self.initial, {**self.initial,'revision':True},
                     {**self.initial,'revision':1,'head':{**HEAD,'headGeneration':False}}):
            with self.assertRaises((ValueError,Conflict)):store.edit(self.s,KEY,item)
        self.s.binding.binding_id='changed'
        self.assertFalse(store.view(self.s,KEY)['graph']['included'])
        with self.assertRaises(Conflict):store.freeze(self.s,KEY,self.submit)

    def test_all_or_none(self):
        for bad in ([at(1),at(1)], [at(2),at(3),at(4),at(5)]):
            with self.assertRaises(ValueError):
                store.edit(self.s,KEY,dict(head=HEAD,revision=1,action=dict(op='addMany',picks=bad,text=TEXT)))
        self.assertEqual(store.view(self.s,KEY),self.first)

    def test_reorder_rejects_same_content(self):
        ids=[v['id'] for v in self.batch['items']]
        for index in [1,0]:
            store.edit(self.s,KEY,dict(head=HEAD,revision=2-index,
                                     action=dict(op='move',id=ids[0],index=index)))
        self.assertEqual(store.view(self.s,KEY)['items'],self.first['items'])
        with self.assertRaises(Conflict):store.check_state(self.s.state,self.batch)

    def test_unit_and_multirecord_archive(self):
        b=self.batch
        results={i['id']:dict(operation=i['id'],memberKey=i['id'],before=i['target'],
                 after={**i['target'],'diameterMm':7}) for i in b['items']}
        frozen={**b,'results':results,'batchDigest':digest(b)}
        store.archive(self.s.state,frozen,'V1')
        self.s.state['versions']['V1']=dict(versionId='V1',metadata=dict(batch=frozen))
        row=store.view(self.s,KEY)
        self.assertEqual(len(row['archives'][0]['items']),2)
        self.assertEqual(store.view(self.s,digest('other'))['archives'],[])
        self.assertFalse(row['items'])
        frozen['items'][0]['messages'][0]['text']='changed'
        with self.assertRaises(Conflict):store.view(self.s,KEY)

    def test_malformed_event_or_summary(self):
        data=self.s.state['boards'][KEY]
        data.update(revision=0,events=[])
        with self.assertRaises(Conflict):store.view(self.s,KEY)

    def test_no_browser_claim_of_approval(self):
        for field in ('ok','accepted','report','graph','target','included','approved'):
            with self.assertRaises(ValueError):store.freeze(self.s,KEY,{**self.submit,field:True})

    def test_original_remains_text(self):
        user='<img src=invalid> 改全部孔'
        ident=self.first['items'][0]['id']
        b=store.edit(self.s,KEY,dict(head=HEAD,revision=1,action=dict(op='message',id=ident,text=user)))
        self.assertIn(ident,b['graph']['excluded'])
        self.assertEqual(b['items'][0]['messages'][-2]['text'],user)
        self.assertEqual(b['items'][1],self.first['items'][1])


    def test_parallel_preview_reads_are_serialized(self):
        from concurrent.futures import ThreadPoolExecutor
        import threading
        import time
        from simplecadapi.editor.ai_edit.studio import Studio
        from unittest.mock import patch
        service_instance=object.__new__(service.OfflineEditor)
        service_instance.lock=threading.RLock()
        busy=threading.Lock()
        start=threading.Barrier(3)
        def read(route, body):
            if not busy.acquire(blocking=False):
                raise RuntimeError("simultaneous short reads")
            try:
                time.sleep(.13)
                return route
            finally:
                busy.release()
        def work(path):
            start.wait(timeout=5)
            return service_instance.handle(path,{})
        paths=["previews/view/"+v for v in ("A","B","review")]
        with patch.object(Studio,"handle",side_effect=read),ThreadPoolExecutor(3) as pool:
            self.assertEqual(list(pool.map(work,paths)),paths)

    def test_immediate_version_cannot_lend_its_thread_to_another_board(self):
        single=dict(board=KEY,items=[self.first['items'][0]],revision=1,results={})
        self.s.state['versions']['V1']=dict(versionId='V1',metadata=dict(immediate=single,immediateDigest=digest(single)))
        self.assertEqual(len(store.view(self.s,KEY)['archives']),1)
        self.assertFalse(store.view(self.s,digest('other'))['archives'])
        single['items'][0]['original']='unconfirmed'
        with self.assertRaises(Conflict):store.view(self.s,KEY)
