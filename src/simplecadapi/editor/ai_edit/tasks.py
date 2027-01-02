"""P1 single-item jobs. The server owns the plan, reports, candidates and transitions."""
from __future__ import annotations
import json
from pathlib import Path
import time
from uuid import uuid4

from . import gateway, pipeline, acceptance, presentation, reconciliation
from .transaction import CommitSignal, RecoveryBlocked
from . import transaction_files as fs
from .contract import digest
from .studio import build, Conflict


def save(path:Path,value):
    tmp=path.with_suffix('.'+uuid4().hex+'.tmp')
    tmp.write_text(json.dumps(value,ensure_ascii=False,allow_nan=False,indent=2),encoding='utf8')
    tmp.replace(path)


class Job:
    def __init__(self,service,owner,request):
        self.id=uuid4().hex
        self.owner=owner
        self.stop=CommitSignal()
        self.head=service.current()
        self.base=service.official
        self.binding=service.binding
        self.live=service.state.publish.current.to_wire()
        self.files=service.history.read()
        self.request=request
        self.batch_digest=digest(request['batch']) if 'batch' in request else None
        self.restore=request.get('restore')
        parent=service.store/'jobs'
        with fs.pin(service.store,fs.check_directory(service.store)):
            parent.mkdir(exist_ok=True)
            with fs.pin(parent,fs.check_directory(parent)):
                self.folder=parent/self.id
                self.folder.mkdir()
                self.folder_identity=fs.check_directory(self.folder)
                with fs.pin(self.folder,self.folder_identity):
                    self.lease=reconciliation.acquire(self.folder)
        self.audit={'protocol':'sca-ai-job-1','taskId':self.id,'taskRevision':1,'base':self.head,
                    'baseRevision':self.base.revision['model_revision'],'live':self.live,
                    'request':request,'attempts':[],'events':[],'externalCalls':0,
                    'billingStatus':'offline_not_billable'}
        self.service=service
        self.preview=None
        self.receipt=None
        self.change=None
        self.review=None
        self.result=None
        self.stage('queued','排队中')

    def stage(self,status,message):
        with self.service.lock:
            if self.stop.is_set() and status not in ('cancelled','recovery_required'): raise gateway.Failure('cancelled')
            self.status=status
            self.message=message
            self.audit['events'].append({'time':time.time(),'phase':status,'detail':message,
                                         'sequence':len(self.audit['events'])+1})
            self._save()
            if status in ('applied','blocked','cancelled','recovery_required') and getattr(self,'lease',None):
                self.lease.close()

    def _save(self):
        with fs.pin(self.folder,self.folder_identity):
            save(self.folder/'task.json',self.audit)

    def summary(self):
        return dict(id=self.id,status=self.status,message=self.message,preview=self.preview,
                    sequence=len(self.audit['events']),version=self.result)

    def check(self):
        gateway.active(self.stop)
        batch=self.request.get('batch')
        service=self.service
        if (service.binding is not self.binding or getattr(service,'frozen',False)
                or (service.head if batch else service.current())!=self.head):
            raise Conflict('基线或历史头已变化，请重新选择')
        one = self.request.get('immediate')
        if one and one.get('queued'):
            from .batch_store import check_single
            with service.history.board_lock(self.head) as state:
                check_single(state, one)
        if batch:
            from .batch_store import check_state
            if digest(batch)!=self.batch_digest or batch['head']!=self.head:
                raise Conflict('冻结批次与受理记录不符')
            with self.service.history.board_lock(self.head) as state:
                check_state(state,batch)

    def require_final(self):
        batch=self.request.get('batch')
        if batch and (batch['graph']['partial'] is not False or batch['graph']['excluded']):
            raise Conflict('部分预览不可确认或写入，请重新生成完整预览')

    def reopen(self):
        """Rebind a live candidate after a reload. Retire all old frame capabilities."""
        if self.status!='ready' or not self.preview:
            raise Conflict('仅能重新查看仍有效的候选')
        self.check()
        self.verify_evidence()
        s=self.service
        pair=s.pair(self.preview)
        model=pair['sides']['B'][0]
        if digest(model.wire)!=self.review['proof']['sceneDigest']:
            raise Conflict('候选呈现摘要不符')
        fresh=s.add_pair(model,self.review)
        s.pairs[fresh].update(owner=self.owner,job=self,nonce=uuid4().hex,expires=pair['expires'])
        self.receipt=None
        s.pairs.pop(self.preview,None)
        self.preview=fresh
        if 'presented' in self.audit:
            self.audit.setdefault('previousFrames',[]).append(self.audit.pop('presented'))
        self._save()
        return self.summary()

    def batch_archive(self):
        batch=self.request['batch']
        results={}
        for op in self.audit['report']['items']:
            for item_id in op['ids']:
                if item_id in results:
                    raise Conflict('组合报告重复登记任务')
                results[item_id]=dict(before=op['before'],after=op['after'],memberKey=op['memberKey'],
                                      operation=op['id'])
        return {**batch,'results':results,'batchDigest':self.batch_digest}

    def prepare_restore(self):
        self.stage('running','隔离复验历史快照')
        with self.service.lock:
            saved=self.service.history.read(self.restore)
        if self.restore==self.head['versionId']:raise Conflict('请选择其他版本')
        missing=sorted(self.files.keys()-saved.keys())
        if missing:
            raise Conflict('历史快照缺少工程依赖，已停止恢复。缺失文件为 '+ '、'.join(missing[:4]))
        if set(saved)!=set(self.files):
            raise Conflict('历史快照包含当前工程未声明的文件，已停止恢复。')
        change={k:v for k,v in saved.items() if v!=self.files[k]}
        from .saved_input import sidecar
        if any(not k.endswith('.py') and k!=sidecar(self.service.entry) for k in change):
            raise Conflict('恢复包含未授权的文件类型')
        # Restores copy the entire recorded version, never an arbitrary patch.
        # A slider and its source can belong to different historical commits.
        if len(change)>1:
            entry=self.service.entry
            # Restore an exact recorded snapshot only. Mixed assembly histories may
            # include the one explicit argument plus one local geometry module.
            from .saved_input import read,argument
            parameter_files=[k for k in saved if k.endswith('.params.json')]
            if len(change)!=2 or len(parameter_files)!=1:raise Conflict('历史快照涉及未支持的多源恢复')
            key=parameter_files[0]
            if key!=sidecar(entry):
                child=key.removesuffix('.params.json')+'.py'
                if entry not in change or child in change:raise Conflict('只可恢复装配实参和几何模块')
                param,=read(saved[key])
                for model in (self.files,saved):argument(model[entry],child,param)
            elif key not in change:raise Conflict('没有可核对的参数快照')
        stats=self.audit['restoreWorker']={}
        model=build(saved,self.service.entry,self.stop,stats)
        with self.service.lock:
            expected=self.service.version_revision(self.restore)
        if expected!=model.revision['model_revision']: raise Conflict('历史版本复验结果不同')
        action=self.request.get('historyAction','restore')
        descriptions={'undo':'撤销当前版本，后续可以重做。','redo':'重做上次撤销的版本。',
                      'restore':'从已核实的完整快照恢复，保留后续版本。'}
        self.audit['report']={'ok':True,'verifiedRevision':expected,'warnings':[descriptions[action]],
                              'historyAction':action,'version':self.restore}
        return model,change

    def verify_evidence(self):
        if self.request.get('batch'):
            from . import batch_geometry
            batch_geometry.verify(self.audit,self.folder)
            batch=self.request['batch']
            if digest(batch)!=self.batch_digest:
                raise Conflict('审阅批次已失效')
            ops=batch['graph']['operations']
            rows=self.audit['report']['items']
            by_id={r['id']:r for r in rows}
            if len(rows)!=len(ops) or len(by_id)!=len(rows):
                raise Conflict('缺少操作验收结果')
            for op in ops:
                row=by_id.get(op['id'])
                if (not row or row['ids']!=op['ids'] or not row['memberKey']
                        or abs(row['after']['diameterMm']-op['intent']['diameterMm'])>0.01
                        or abs(row['after']['depthMm']-op['target']['depthMm'])>0.01):
                    raise Conflict('批次实测报告与要求不符')
            return
        if self.restore:
            expected = self.service.version_revision(self.restore)
            report = self.audit['report']
            if (report.get('verifiedRevision') != expected or report.get('version') != self.restore
                    or report.get('historyAction') != self.request.get('historyAction','restore')):
                raise Conflict('恢复版本证据有误')
            return
        report = self.audit['report']
        if self.audit.get('level') in ('L1','L3'):
            path=self.audit['path']
            source=self.audit['source']
            if (not self.change or set(self.change)!={path}
                    or not digest(self.files[path])==self.audit['baselineSourceDigest']==source['originalSha256']==source['equivalentSha256']
                    or digest(self.change[path])!=source['candidateSha256']):
                raise Conflict('显式参数的来源或修改摘要失效')
        else:
            acceptance.require_complete(self.audit['equivalence'], require_step=False)
        acceptance.require_complete(report, step_dir=self.folder)
        if not digest(report['contract']) == self.audit['contractDigest'] == digest(self.audit['contract']):
            raise Conflict('验收与原始要求不一致')

    def run(self):
        try:
            with fs.pin(self.folder,self.folder_identity):
                self._run_pinned()
        except (fs.HistoryError,OSError):
            with self.service.lock:
                self.service.freeze('任务目录或记录无法安全访问，已停止写入。')
                self.status='recovery_required'
                self.message=self.service.notice
                if self.lease: self.lease.close()

    def _run_pinned(self):
        s=self.service
        try:
            # Do not interleave STEP writers or mutate the live kernel. Cancellation
            # immediately invalidates this job even while a native call finishes.
            with s.queue:
                # Serialize this short history read with capability polling.
                # The kernel and STEP checks below must stay outside the UI lock.
                with s.lock:
                    self.check()
                if self.restore:
                    model,self.change=self.prepare_restore()
                elif self.request.get('batch'):
                    from . import batch_geometry
                    model,self.change=batch_geometry.execute(self.files,s.entry,self.binding,self.live,
                        self.request['batch'],self.stop,self.audit,lambda msg:self.stage('running',msg),
                        self.folder,baseline=self.base.packet)
                else:
                    model,self.change=pipeline.execute(self.files,s.entry,self.binding,self.live,
                        self.request['intent'],self.request['pick'],self.stop,self.audit,
                        lambda msg:self.stage('running',msg),self.folder,baseline=self.base.packet)
                with s.lock:
                    self.check()
                    self.verify_evidence()
                    report=self.audit['report']
                    target=self.audit.get('contract',{}).get('target',{})
                    source=self.audit.get('source',{})
                    proof=dict(taskId=self.id,taskRevision=1,head=self.head,
                               candidateDigest=digest({k:digest(v) for k,v in self.change.items()}),
                               sceneDigest=model.digest,reportDigest=digest(report),
                               revision=model.revision['model_revision'])
                    self.audit['proof']=proof
                    self.review=dict(proof=proof,restore=self.restore,warnings=report['warnings'],
                        historyAction=self.request.get('historyAction'),
                        target=target,after=report.get('targetAfter'),memberKey=source.get('memberKey'),
                        toolLengthMm=source.get('toolLengthMm'),level=self.audit.get('level'),
                        path=next(iter(self.change),None),patch=self.audit.get('patch'),
                        count=len(source.get('members',[])),request=self.request.get('intent'),
                        volume=self.audit.get('contract',{}).get('expectedVolumeMm3'),
                        measured=report.get('checks',{}).get(target.get('occurrenceKey'),{}).get('local',{}).get(
                            'added' if self.audit.get('contract',{}).get('materialDirection')=='added' else 'removed',{}).get('volumeMm3'))
                    if source and self.request.get('intent'):
                        from .feature_summary import source_info
                        self.review['sourceInfo']=source_info(source,self.audit['contract'],self.request['intent'])
                        self.review['materialChange']=self.audit['contract'].get('materialDirection','removed')
                        if self.review['materialChange']=='both':
                            self.review.update(addedVolumeMm3=report['checks'][target['occurrenceKey']]['local']['added']['volumeMm3'],
                                               expectedAddedMm3=self.audit['contract']['expectedAddedMm3'])
                    batch=self.request.get('batch')
                    if batch:
                        graph=batch['graph']
                        proof.update(batchDigest=self.batch_digest,batchRevision=batch['revision'],
                                     partial=graph['partial'])
                        self.review.update(level=self.audit['level'],measured=report['measured'],
                            batch=dict(revision=batch['revision'],partial=graph['partial'],
                                       included=graph['included'],excluded=graph['excluded'],
                                       items=report['items']))
                    one = self.request.get('immediate')
                    if one and one.get('queued'):
                        proof.update(listItem=one['items'][0]['id'],listRevision=one['revision'])
                    self.preview=s.add_pair(model,self.review)
                    s.pairs[self.preview].update(owner=self.owner,job=self,nonce=uuid4().hex)
                    self.stage('ready','部分预览，仅供查看' if batch and graph['partial'] else '完整预览已就绪')
        except Exception as exc:
            with s.lock:
                if not self.stop.is_set():
                    if self.preview: s.pairs.pop(self.preview,None)
                    message=str(exc)[:320] if isinstance(exc,(ValueError,RuntimeError)) else type(exc).__name__
                    self.stage('blocked',message)

    def cancel(self):
        if self.status=='applied': raise Conflict('已建立版本')
        if self.status=='recovery_required': raise Conflict('需要人工核对恢复状态')
        if self.status in ('writing','cancelling'):
            if not self.stop.try_cancel(): raise Conflict('已进入提交，正在核对版本结果')
            if self.status=='cancelling': return self.summary()
            self.status='cancelling'
            self.message='等待写入事务核对取消点'
            self.audit['events'].append({'time':time.time(),'phase':self.status,'detail':self.message,
                                         'sequence':len(self.audit['events'])+1})
            self._save()
            return self.summary()
        if self.status!='cancelled':
            self.stop.set()
            if self.preview: self.service.pairs.pop(self.preview,None)
            self.preview=None
            self.receipt=None
            self.stage('cancelled','已取消，候选作废')
        return self.summary()

    def attest(self,pair,body):
        from .contract import exact
        exact(body,'nonce proof bindingId frameId sceneGeneration viewportGeneration poseRevision')
        self.check()
        self.require_final()
        presentation.require_current(pair,body)
        if (self.status!='ready' or pair.get('loaded')!={'A','B'} or not pair.get('nonce')
                or body['nonce']!=pair['nonce'] or body['bindingId']!=pair['sides']['B'][1].binding_id
                or digest(body['proof'])!=digest(self.review['proof'])):
            raise Conflict('尚未呈现可确认的 B 侧完整画面')
        last=self.audit.get('presented')
        if last and last['frameId']>=body['frameId']:
            raise Conflict('请查看最新画面')
        self.audit['presented']={k:v for k,v in body.items() if k!='nonce'}
        self._save()
        self.receipt=(uuid4().hex,time.monotonic()+90)
        return {'receipt':self.receipt[0]}

    def apply(self,pair,body):
        from .contract import exact
        exact(body,'receipt proof confirm key')
        s=self.service
        with s.lock:
            self.check()
            self.require_final()
            if s.pair(self.preview) is not pair or not self.receipt:
                raise Conflict('需要当前画面的确认凭据')
            presentation.require_current(pair,self.audit['presented'])
            self.verify_evidence()
            proof=self.review['proof']
            if (self.status!='ready' or body['confirm'] is not True or not self.receipt or
                    body['receipt']!=self.receipt[0] or time.monotonic()>=self.receipt[1]
                    or digest(body['proof'])!=digest(proof) or self.audit['report'].get('ok') is not True
                    or digest(self.audit['report'])!=proof['reportDigest']
                    or digest({k:digest(v) for k,v in self.change.items()})!=proof['candidateDigest']
                    or digest(pair['sides']['B'][0].wire)!=proof['sceneDigest']):
                raise Conflict('确认凭据无效或已过期')
            self.receipt=None
            self.stage('writing','写入并重新验证')
        verified=[]
        def verify(files):
            stats=self.audit['recheckWorker']={}
            actual=build(files,s.entry,cancel=self.stop,stats=stats)
            if actual.revision['model_revision']!=proof['revision'] or actual.digest!=proof['sceneDigest']:
                return False
            verified.append(actual)
            return True
        try:
            key=digest([self.owner,body['key']])
            client=dict(id=self.id,signature=digest(['previews/'+self.preview+'/apply',body]),
                        movement=self.request.get('historyAction') in ('undo','redo'),
                        sequence=len(self.audit['events'])+1)
            metadata={'taskId':self.id,'revision':proof['revision'],'reportDigest':proof['reportDigest'],
                      'request':(self.request.get('intent') or {}).get('requestText'),
                      'candidateDigest':proof['candidateDigest']}
            candidate=pair['sides']['B'][0]
            metadata.update(parameters=candidate.parameters,sourceInfo=self.review.get('sourceInfo'),
                            dimensions=candidate.parameters.get('values',{}))
            origin=self.restore or self.head['versionId']
            previous=next(v['metadata'] for v in s.history.versions() if v['versionId']==origin)
            values=dict(previous.get('dimensions',s.initial.get('dimensions',{})))
            values.update(candidate.parameters.get('values',{}))
            if not self.restore and metadata['sourceInfo']:
                si=metadata['sourceInfo']
                values[si['parameter'] if not si['shared'] else self.review['memberKey']]=si.get('parameterValueMm',si['valueMm'])
            if self.request.get('batch'):
                metadata['batch']=self.batch_archive()
                for source,result in zip(self.audit['bindings'],self.audit['report']['items'],strict=True):
                    info=source.get('sourceInfo')
                    if info and not info['shared']:values[info['parameter']]=info['parameterValueMm']
                    else:values[source['memberKey']]=result['diameterMm']/2
            metadata['dimensions']=values
            if self.request.get('immediate'):
                one=self.request['immediate']
                item=one['items'][0]
                if (digest(item['target'])!=digest(self.audit['contract']['target'])
                        or (item['single'] if one.get('queued') else item['intent'])!=self.request['intent']
                        or item['head']!=self.head):
                    raise Conflict('即时任务与验收记录不符')
                result=dict(operation=item['id'],memberKey=self.audit['source']['memberKey'],
                            before=item['target'],after=self.audit['report']['targetAfter'])
                metadata['immediate']={**one, 'results':{item['id']:result}}
                metadata['immediateDigest']=digest(metadata['immediate'])
            action=self.request.get('historyAction')
            if action in ('undo','redo'):
                move=s.history.undo if action=='undo' else s.history.redo
                new=move(self.head,key,verify,cancel=self.stop,metadata=metadata,client=client,
                         expected_target=self.restore)
            else:
                new=s.history.apply(self.head,self.change,key,verify,restored_from=self.restore,cancel=self.stop,
                    metadata=metadata,client=client)
        except Exception as exc:
            with s.lock:
                if isinstance(exc, RecoveryBlocked):
                    s.freeze('事务结果需要人工核查，已停止写入。请保留现场并核对版本记录。')
                    self.stage('recovery_required',s.notice)
                elif self.stop.is_set():
                    self.stage('cancelled','已核实事务取消，未建立版本。')
                else:
                    self.stage('blocked','事务中止，请检查版本和文件状态。'+str(exc)[:180])
                s.pairs.pop(self.preview,None)
            raise
        with s.lock:
            self.audit['committed']=self.result=new
            s.head=new
            # The journal commit is authoritative even if a later view refresh fails.
            s.pairs.clear()
            self.preview=None
            self.status='applied'
            self.message=('已切换到版本 ' if action in ('undo','redo') else '已建立版本 ')+new['versionId']
            try:
                # Retire any sibling ticket on the old generation, including
                # a second page whose confirmed POST is still in transit.
                for other in getattr(s,'jobs',{}).values():
                    if (other is not self and other.head != new
                            and other.status in ('queued','running','ready')):
                        other.cancel()
                s.publish(verified[0])
                self.stage('applied',self.message)
            except Exception:
                s.notice=self.message+'，显示刷新失败，请重新打开样件'
                self.message=s.notice
                s.frozen=True
                if getattr(self,'lease',None): self.lease.close()
            return self.summary()
