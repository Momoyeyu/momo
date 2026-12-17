import concurrent.futures
import io
import json
from types import SimpleNamespace

import pytest
from app.core.plugin_host import HostError,PluginHost
from app.services import computer_tools

DETAIL={'path':'args.steps[0].args.hotbar','rule':'integer','minimum':0,'maximum':8}

def received(error):
 host=PluginHost('validation-test',lambda *_:None,lambda:1)
 future=concurrent.futures.Future();host.pending['x']=future
 host.process=SimpleNamespace(stdout=io.StringIO(json.dumps({'v':1,'id':'x','ok':False,'error':error})+'\n'))
 host._reader()
 return future.exception(timeout=.1)

def test_only_bounded_minecraft_schema_detail_survives_the_actual_pipe_reader():
 error=received({'code':'MINECRAFT_INPUT','validation':DETAIL,'message':'secret transport message'})
 assert str(error)=='MINECRAFT_INPUT'
 assert error.validation==DETAIL
 assert 'secret' not in str(error)

@pytest.mark.parametrize('change',[
 {'rule':[]}, {'path':[]}, {'path':'secret\ntext'}, {'path':'x'*161}, {'rule':'run this command'}, {'minimum':'secret'},
 {'choices':['private\ntext']}, {'privateToken':'never copy this'},
])
def test_arbitrary_diagnostics_are_not_projected_as_schema_detail(change):
 error=received({'code':'MINECRAFT_INPUT','validation':{**DETAIL,**change}})
 assert error.validation is None

def test_unknown_transport_error_never_presents_schema_recovery():
 error=received({'code':'MINECRAFT_UNKNOWN','validation':DETAIL})
 assert error.validation is None

def test_model_tool_receives_exact_field_bounds_with_original_known_rejection(monkeypatch):
 from app.services.minecraft import minecraft
 error=received({'code':'MINECRAFT_INPUT','validation':DETAIL})
 monkeypatch.setattr(computer_tools,'require_local',lambda **_:None)
 def reject(*_):raise error
 monkeypatch.setattr(minecraft,'execute',reject)
 result=json.loads(computer_tools.execute('minecraft_action',{'action':'submit','taskId':'bad-slot','skill':'selectItem','args':{'item':'minecraft:stone','hotbar':36}}))
 assert result['ok'] is False and result['code']=='MINECRAFT_INPUT'
 assert result['validation']==DETAIL
 assert 'nothing ran' in result['error']


@pytest.mark.parametrize('code,expected',[('MINECRAFT_DEAD','respawn'),('MINECRAFT_TASK_REJECTED','capabilities')])
def test_model_receives_body_recovery_without_a_false_envelope_syntax_error(monkeypatch,code,expected):
 from app.services.minecraft import minecraft,MinecraftError
 monkeypatch.setattr(computer_tools,'require_local',lambda **_:None)
 def reject(*_):raise MinecraftError('private native diagnostic',code=code)
 monkeypatch.setattr(minecraft,'execute',reject)
 result=json.loads(computer_tools.execute('minecraft_action',{'action':'submit','taskId':'body-rejected','skill':'navigate','args':{'height':'surface','x':1,'z':2}}))
 assert result['ok'] is False and result['code']==code
 assert expected in result['error']
 assert 'submit requires' not in result['error'] and 'private native diagnostic' not in result['error']
 assert 'validation' not in result


@pytest.mark.parametrize("skill,args,expected", [
    ("lookAt", {"entityId": "7"}, {"entityId": 7}),
    ("follow", {"entityId": "8", "ticks": "100"}, {"entityId": 8, "ticks": 100}),
    ("follow", {"entityId": 8, "ticks": 100}, {"entityId": 8, "ticks": 100}),
])
def test_model_entity_args_normalized_before_intent(monkeypatch, skill, args, expected):
    from app.services.minecraft import minecraft
    from unittest.mock import Mock
    execute = Mock(return_value={"accepted": True})
    monkeypatch.setattr(computer_tools,"require_local",lambda: "turn")
    monkeypatch.setattr(minecraft,"execute",execute)
    original = dict(args)
    command={"action":"submit","taskId":"id1","skill":skill,"args":args}
    computer_tools.execute("minecraft_action",command)
    assert execute.call_args.args[1]=={"taskId":"id1","skill":skill,"args":expected}
    assert args==original


@pytest.mark.parametrize("value", [True, False, 1.5, None, 0, -1, "01", " 1", "1.0", "+7", "-7",
                                   "０１", "1e2", "1\n", "2"*1000, "2147483648"])
def test_model_entity_id_never_guessed(monkeypatch, value):
    from app.services.minecraft import minecraft
    monkeypatch.setattr(computer_tools,"require_local",lambda: "turn")
    monkeypatch.setattr(minecraft,"execute",lambda *_:pytest.fail("Rejected inputs must not be journaled or dispatched"))
    command={"action":"submit","taskId":"id1","skill":"lookAt","args":{"entityId":value}}
    assert json.loads(computer_tools.execute("minecraft_action",command))["code"]=="MINECRAFT_INPUT"
