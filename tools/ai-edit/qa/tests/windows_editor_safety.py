"""Regression probes for the audited UI/service boundary. No candidate or file write."""
import unittest
from unittest.mock import patch
from tools.audit_guard import scene, USER, OTHER, KEY, PREVIEW
from simplecadapi.editor.ai_edit import studio, tasks, service
from simplecadapi.editor.ai_edit.contract import intent, digest


class Boundary(unittest.TestCase):
    def setUp(self):
        self.s, self.j, self.p = scene()
        self.addCleanup(self.j._scratch.cleanup)
        self.page = studio.PAGE.set(USER)
        self.addCleanup(studio.PAGE.reset, self.page)
        self.enterContext(patch.object(tasks,'save'))
        self.prefix = 'previews/'+PREVIEW+'/'
        self.frame = dict(bindingId='test-b', frameId=6, sceneGeneration=4,
                          viewportGeneration=1, poseRevision=3)

    def receipt(self, **kw):
        return self.s.command(self.prefix+'review-receipt',dict(
            nonce=self.p['nonce'],proof=self.j.review['proof'],**{**self.frame, **kw}))

    def begin(self,n=1,side='B'):
        return self.s.command(self.prefix+'begin-view',dict(side=side,sequence=n))['challenge']

    def landed(self,key,**kw):
        return self.s.command(self.prefix+'presented',dict(challenge=key,
            sceneDigest=self.p['sides']['B'][0].digest,**{**self.frame, **kw}))

    def test_text(self):
        for number in ['8,5','8 5','8。5','8，5','8 . 5','8；5']:
            with self.subTest(number=number), self.assertRaises(ValueError):
                intent('直径改为 '+number+' mm，孔深不变，只改这个孔。')
        self.assertEqual(intent('孔径 8.5 mm，孔深不变，只改这个孔')['diameterMm'],8.5)

    def test_download_is_insufficient(self):
        with self.assertRaises(studio.Conflict): self.receipt()

    def test_frame(self):
        key=self.begin()
        with self.assertRaises(studio.Conflict): self.receipt()
        with self.assertRaises(studio.Conflict): self.landed('wrong')
        self.landed(key)
        with self.assertRaises(studio.Conflict): self.receipt(frameId=7)
        self.assertTrue(self.receipt()['receipt'])
        with self.assertRaises(studio.Conflict): self.receipt()
        with self.assertRaises(studio.Conflict): self.landed(key,frameId=8,poseRevision=2)
        self.begin(2,'A')
        self.assertIsNone(self.j.receipt)
        with self.assertRaises(studio.Conflict): self.landed(key,frameId=9)
        with self.assertRaises(studio.Conflict): self.begin(1)

    def test_lost_submit_reply(self):
        body={'key':KEY,'pick':{},'head':self.s.head,'text':'example'}
        self.s.actions[USER,KEY]=(digest(['submit',body]),self.j.summary())
        self.assertEqual(self.s.command('requests/status',{'key':KEY})['id'],self.j.id)
        studio.PAGE.set(OTHER)
        self.s.command('requests/cancel',{'key':KEY})
        self.assertFalse(self.j.stop.is_set())
        studio.PAGE.set(USER)
        for _ in range(2):
            self.assertEqual(self.s.command('requests/cancel',{'key':KEY})['status'],'cancelled')
        self.assertTrue(self.j.stop.is_set())
        self.assertNotIn(PREVIEW,self.s.pairs)
        self.assertEqual(self.s.command('submit',body)['status'],'cancelled')

    def test_cancel_arrives_before_submit(self):
        self.assertEqual(self.s.command('requests/cancel',{'key':KEY})['status'],'cancelled')
        with patch.object(self.s,'_submit',side_effect=AssertionError('late job created')):
            with self.assertRaises(studio.Conflict):
                self.s.command('submit',{'key':KEY,'pick':{},'head':self.s.head,'text':'late'})

    def ready_to_write(self):
        j=self.j
        j.change={'example.py':b'new'}
        report=j.audit['report']={'ok':True}
        model=self.p['sides']['B'][0]
        model.wire=b'synthetic display'
        model.digest=digest(model.wire)
        j.review['proof'].update(revision='version', sceneDigest=model.digest, reportDigest=digest(report),
                                 candidateDigest=digest({n:digest(v) for n,v in j.change.items()}))
        self.landed(self.begin())
        return dict(**self.receipt(),key=KEY,confirm=True,proof=j.review['proof'])

    def test_apply_refuses_incomplete(self):
        b=self.ready_to_write()
        self.j.audit['equivalence']={'ok':True}
        with self.assertRaises(ValueError):self.j.apply(self.p,b)
        self.assertEqual(self.j.status,'ready')

    def test_switch_retires_confirm(self):
        b=self.ready_to_write()
        self.begin(2,'A')
        with self.assertRaises(studio.Conflict):self.j.apply(self.p,b)

    def test_recovery_overrides_requested_cancel(self):
        b=self.ready_to_write()
        def failure(*a,**kw):
            self.assertEqual(self.j.cancel()['status'],'cancelling')
            raise tasks.RecoveryBlocked('controlled interruption')
        self.s.history.apply=failure
        with patch.object(self.j,'verify_evidence'),self.assertRaises(tasks.RecoveryBlocked):
            self.j.apply(self.p,b)
        self.assertTrue(self.s.frozen)
        self.assertFalse(self.s.pairs)
        self.assertEqual(self.s.command('jobs/'+self.j.id,{})['status'],'recovery_required')
        self.assertTrue(self.s.command('capabilities',{})['readOnly'])
        with self.assertRaises(studio.Conflict):self.j.cancel()

    def test_native_gate_fails_closed(self):
        from simplecadapi.editor.ai_edit import native_gate
        with patch.object(native_gate,'unpack',side_effect=AssertionError('host materialized bad input')):
            for bad in ({'failure':'unverified'},{'inputDigest':'bad'}):
                with patch.object(native_gate.isolation,'run',return_value=bad),self.assertRaises(ValueError):
                    native_gate.inspect({},None,{})
            with patch.object(native_gate.isolation,'run',side_effect=native_gate.isolation.IsolationError('wall_limit')):
                with self.assertRaises(native_gate.isolation.IsolationError):
                    native_gate.inspect({},None,{})

    def test_after_commit_gate(self):
        self.j.stop=tasks.CommitSignal()
        self.j.status='writing'
        self.j.stop.begin_commit()
        with self.assertRaises(studio.Conflict): self.j.cancel()
        self.assertFalse(self.j.stop.is_set())

if __name__=='__main__': unittest.main()
