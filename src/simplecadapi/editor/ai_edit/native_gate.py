"""Run native admission and comparison in clean jobs without model Python or workspace paths."""
from base64 import b64decode
from pathlib import Path
from uuid import uuid4

from . import acceptance, isolation
from .contract import digest
from .native import unpack

WORKER = Path(__file__).with_name('native_worker.py')


def inspect(packet, cancel, stats, *, comparison=None, folder=None):
    # Only records, no source, no input paths, no user-selected destinations.
    request = {'packet': packet, 'comparison': comparison}
    response = isolation.run(WORKER,request,cancel=cancel,stats=stats)
    if 'failure' in response:
        raise ValueError('原生复核未完成 ' + str(response['failure'])[:180])
    if response['inputDigest'] != digest(request):
        raise ValueError('隔离复核返回了不同的输入')
    if comparison:
        if 'timings' in response:stats['measurement']=response['timings']
        report = response['report']
        batch = comparison['kind'] == 'batch'
        full = batch or comparison['kind'] == 'candidate'
        if not report.get('ok'):
            raise ValueError('几何验收未通过 ' + str(report.get('errors'))[:160])
        if batch:
            from . import batch_native
            check = batch_native.require_complete
            check(report)
        else:
            check = acceptance.require_complete
            check(report, require_step=full)
        if full:
            if digest(report['contracts' if batch else 'contract']) != comparison['contractDigest']:
                raise ValueError('验收合同与冻结条件不一致')
            if report.get('candidateBindingId') != 'candidate-'+response['sceneDigest']:
                raise ValueError('报告与候选实体不一致')
            _save_steps(response,folder,check=check)
        else:
            return None,report
    # The editor still requires native bodies for interactive measurements.
    # Materialize only canonical records already validated by the clean process.
    from .host_budget import install
    install()  # Direct use of this internal broker also requires a bounded host.
    model = unpack(packet)
    if model.digest != response['sceneDigest']:
        raise ValueError('本地显示与受限原生复核不一致')
    return model,response.get('report')


def _save_steps(response,folder,*,check=acceptance.require_complete):
    report = response['report']
    files = report['step']['files']
    blobs = response['steps']
    if set(files) != set(blobs):
        raise ValueError('STEP 返回集不完整')
    path = Path(folder)/('step-'+uuid4().hex)
    path.mkdir(exist_ok=False)
    for name, row in files.items():
        data = b64decode(blobs[name],validate=True)
        if (Path(name).name != name or not name.endswith('.step')
                or len(data)!=row['bytes'] or digest(data)!=row['sha256']):
            raise ValueError('STEP 文件名、字节数或内容不匹配')
        with (path/name).open('xb') as output:
            output.write(data)
    report['step']['directory'] = str(path)
    check(report,step_dir=folder)
