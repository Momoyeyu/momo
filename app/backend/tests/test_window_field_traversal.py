"""Field-by-field navigation is opt-in and keeps the single-edit fallback."""
import pytest

from app.services import computer_tools
from app.core.plugin_host import HostError
from test_local_computer_attention import local, window, _window_call, _window_turn  # noqa:F401


def properties():
    return next((t["function"]["parameters"]["properties"] for t in computer_tools.declarations()
                 if t["function"]["name"] == "computer_action"),{})


@pytest.fixture
def fields(local, window, monkeypatch):
    host = local[0].host
    request = host.request
    window.writes = []
    window.progress = None
    window.disappear = False
    window.default = None
    window.protocol = 1

    def handle(method,params=None):
        if method == "native.action":
            command=params["command"]
            window.writes.append(command)
            if command["action"]=="select_text":
                window.progress = "replace" if command["mode"]=="all" else None
                return {"verified":True, "executed":True, "selected":command["mode"]=="all"}
            window.progress = ("navigate" if command.get("continueField") else
                               "select" if command["action"]=="key" else None)
            return {"executed":True}
        result=request(method,params)
        if method=="native.start":
            result.update(observationProtocol=1,textSelectionProtocol=1,fieldTraversalProtocol=window.protocol)
        if method=="native.observe":
            if window.disappear and window.progress=="navigate":
                raise HostError("FOCUS_CHANGED")
            result.update(selectable=True,fieldStep=window.progress or window.default,field="LOCAL",editorStamp="PRIVATE")
        return result
    monkeypatch.setattr(host,"request",handle)
    window.native.stop()
    window.native.start(1,12,["observe","interact"],None,None)
    return window


def call(name, prior, action, **kwargs):
    return _window_call(name,"computer_action",action=action,version=prior["version"],**kwargs)


@pytest.mark.parametrize("direction", ["tab","shiftTab"])
def test_edit_three_prefilled_fields_in_one_reply_without_enabling_submit(fields, monkeypatch, direction):
    edits = ["山茶", "June", "モモ"]
    commands=[]
    for index,text in enumerate(edits):
        commands.append(("select_text",{"mode":"all"}))
        more = index != len(edits)-1
        commands.append(("type",dict(text=text,**({"after":"status"} if more else {}))))
        if more:
            commands.append(("key",{"key":direction,"after":"status"}))
    catalogs=[]

    def script(results):
        if not results:
            return [_window_call("first",view="status")]
        step=len(results)-1
        if step==len(commands):
            assert not catalogs[-1]
            return
        old=results[str(step-1)] if step else results["first"]
        assert old["selectable"] and old["view"]=="status"
        assert "PRIVATE" not in str(old) and "LOCAL" not in str(old)
        action,kwargs=commands[step]
        if step:
            props=properties()
            expected={"select_text":"select","key":"navigate","type":"replace"}[action]
            assert old.get("fieldStep")==expected
            assert set(props["action"]["enum"]) <= {"type","select_text","key"}
            assert set(catalogs[-1]) <= {"computer_action","computer_release"}
            if action=="key":
                assert props["key"]["enum"]==["tab","shiftTab"]
            if action=="type":
                assert props["after"]["enum"]==["status"]
        return [call(str(step),old,action,**kwargs)]
    rows=_window_turn(monkeypatch,script,catalogs=catalogs)
    assert len(rows)==10 and all(not images for _,images in rows)
    assert [x["action"] for x in fields.writes]==["select_text","type","key"]*2+["select_text","type"]
    assert [x.get("continueField",False) for x in fields.writes if x["action"]=="type"]==[True,True,False]
    assert not fields.native.target


@pytest.mark.parametrize("protocol", [0,2,True,1.0,None,"1"])
def test_unnegotiated_helper_can_only_do_a_single_edit(fields, protocol):
    fields.protocol=protocol
    fields.native.stop()
    fields.native.start(1,12,["observe","interact"],None,None)
    status=fields.read(view="status")
    fields.native.publish_status(status["version"])
    selected=fields.act(status["version"],action="select_text",mode="all")
    fields.native.publish_status(selected["version"])
    assert "after" not in properties() and "fieldStep" not in selected
    assert fields.act(selected["version"],action="type",text="a",after="status")["code"]=="INVALID_OBSERVATION"
    assert len(fields.writes)==1


@pytest.mark.parametrize("bad", [
    {"action":"type","text":"other"},{"action":"type","text":"a","continueField":True},
    {"action":"select_text","mode":"all"},{"action":"key","key":"enter","after":"status"},
    {"action":"key","key":"delete","after":"status"},{"action":"key","key":"tab"},
    {"action":"key","key":"tab","after":"overview"},{"action":"click","x":1,"y":2},
])
def test_after_a_replacement_only_a_checked_focus_step_is_possible(fields,bad):
    row=fields.read(view="status")
    assert not row.get("fieldStep")
    fields.native.publish_status(row["version"])
    chosen=fields.act(row["version"],action="select_text",mode="all")
    fields.native.publish_status(chosen["version"])
    placed=fields.act(chosen["version"],action="type",text="one",after="status")
    assert placed.get("fieldStep")=="navigate" and placed["executed"] and not placed["verified"]
    fields.native.publish_status(placed["version"])
    assert fields.act(placed["version"],**bad)["ok"] is False
    assert len(fields.writes)==2


def test_unknown_navigation_evidence_does_not_authorize_typing(fields):
    row=fields.read(view="status")
    fields.native.publish_status(row["version"])
    selected=fields.act(row["version"],action="select_text",mode="all")
    fields.native.publish_status(selected["version"])
    fields.disappear=True
    result=fields.act(selected["version"],action="type",text="first",after="status")
    assert result.get("readback")=="unavailable" and not result["verified"]
    assert fields.act(selected["version"],action="type",text="again")["ok"] is False
    assert len(fields.writes)==2
