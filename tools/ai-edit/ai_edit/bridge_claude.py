"""Claude Code's non-interactive, structured-output CLI. Credentials stay with the client."""
from .bridge_io import opened,wire
from .bridge_policy import require
from .contract import exact


def arguments(schema,rules):
    return ['-p','--output-format','json','--tools','','--no-session-persistence',
            '--json-schema',wire(schema).decode(),'--system-prompt',rules,
            '--strict-mcp-config','--mcp-config','{"mcpServers":{}}',
            '--disable-slash-commands','--setting-sources','','--max-turns','1']


def check_login(status):
    require(status.get('loggedIn') is True and status.get('authMethod')=='claude.ai'
            and status.get('apiProvider')=='firstParty'
            and str(status.get('subscriptionType','')).lower() in ('pro','max'),
            '未确认 Claude Code 订阅登录。请在客户端中登录，未发送修改要求。')


def normalize(result):
    # The CLI also returns diagnostics and usage. None of them is a proposal.
    require(result.get('type')=='result' and result.get('subtype')=='success'
            and result.get('is_error') is False and not result.get('permission_denials')
            and not result.get('tool_calls') and not result.get('errors')
            and not result.get('tool_use') and not result.get('function_call')
            and result.get('stop_reason') in (None,'end_turn')
            and type(result.get('num_turns',1)) is int and result.get('num_turns',1)==1,
            'Claude Code 未返回完整的单轮建议。')
    proposal=exact(result['structured_output'],'status operation value unit scope text')
    return wire(dict(type='result',subtype='success',is_error=False,structured_output=proposal))


def exchange(route,prefix,env,work,cancel,until,payload,schema,rules,authorize):
    with opened(prefix+['auth','status','--json'],env,work,cancel,until) as auth:
        check_login(auth.once(b''))
    with opened(prefix+arguments(schema,rules),env,work,cancel,until) as pipe:
        authorize()
        return normalize(pipe.once(payload))
